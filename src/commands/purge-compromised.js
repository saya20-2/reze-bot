const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, Routes } = require('discord.js');

const SCAN_PAGE_SIZE = 100;
const SEARCH_PAGE_SIZE = 25;
const MAX_SEARCH_PAGES = 200;
const getScanConcurrency = () => {
    const raw = Number.parseInt(process.env.PURGE_SCAN_CONCURRENCY, 10);
    return Number.isFinite(raw) && raw > 0 ? raw : 200;
};
const BULK_DELETE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BREAKDOWN_LINES = 30;

const getAllowedChannelIds = () =>
    [process.env.AUTOMOD_LOG_CHANNEL_ID, process.env.MOD_CHAT_CHANNEL_ID]
        .map(value => value && value.trim())
        .filter(Boolean);

async function resolveTarget(guild, client, query) {
    if (/^\d{17,20}$/.test(query)) {
        const user = await client.users.fetch(query).catch(() => null);
        return {
            id: query,
            tag: user ? user.tag : `unknown user (${query})`
        };
    }

    const normalized = query.replace(/^@/, '').toLowerCase();

    const matchesIn = (members) => [...members]
        .filter(member => {
            const user = member.user || {};
            return String(user.username || '').toLowerCase() === normalized ||
                String(user.tag || '').toLowerCase() === normalized ||
                String(member.displayName || '').toLowerCase() === normalized;
        })
        .map(member => ({
            id: member.id,
            tag: member.user?.tag || member.displayName || member.id
        }));

    let matches = matchesIn(guild.members.cache.values());

    if (matches.length === 0) {
        const fetched = await guild.members
            .fetch({ query, limit: 5 })
            .catch(() => null);

        if (fetched) matches = matchesIn(fetched.values());
    }

    if (matches.length === 0) return null;
    if (matches.length > 1) return { ambiguous: true, matches };

    return { id: matches[0].id, tag: matches[0].tag };
}

function isPubliclyVisible(channel, guild) {
    const everyoneRole = guild.roles?.everyone;
    if (!everyoneRole) return true;

    let permissions;
    try {
        permissions = channel.permissionsFor(everyoneRole);
    } catch {
        return true;
    }
    if (!permissions) return true;

    return permissions.has(PermissionFlagsBits.ViewChannel);
}

async function searchUserMessages(guild, client, targetId) {
    const channelIds = new Set();
    let truncated = false;

    try {
        for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
            const offset = page * SEARCH_PAGE_SIZE;
            const query = {
                author_id: targetId,
                limit: String(SEARCH_PAGE_SIZE)
            };
            if (offset > 0) query.offset = String(offset);

            const result = await client.rest.get(Routes.guildMessagesSearch(guild.id), {
                query: new URLSearchParams(query)
            });

            const messages = Array.isArray(result?.messages) ? result.messages : [];
            for (const message of messages) {
                if (!message?.channel_id) continue;
                if (message.author && message.author.id !== targetId) continue;
                channelIds.add(message.channel_id);
            }

            if (messages.length < SEARCH_PAGE_SIZE) {
                return { ok: true, channelIds: [...channelIds], truncated };
            }

            if (page === MAX_SEARCH_PAGES - 1) truncated = true;
        }
    } catch (error) {
        return { ok: false, error };
    }

    return { ok: true, channelIds: [...channelIds], truncated };
}

async function collectUserMessages(guild, targetId, onProgress, candidateIds = null) {
    const found = [];

    let targets;
    if (candidateIds) {
        const resolved = await Promise.all(
            candidateIds.map(async (channelId) => {
                try {
                    const channel = await guild.channels.fetch(channelId);
                    return channel && channel.isTextBased() ? channel : null;
                } catch {
                    return null;
                }
            })
        );
        targets = resolved.filter(Boolean);
    } else {
        let channels;
        try {
            channels = await guild.channels.fetch();
        } catch {
            channels = guild.channels.cache;
        }

        targets = [
            ...[...channels.values()].filter(
                channel => channel.isTextBased() && isPubliclyVisible(channel, guild)
            ),
            ...(guild.threads?.cache
                ? [...guild.threads.cache.values()].filter(channel => isPubliclyVisible(channel, guild))
                : [])
        ];
    }

    const totalChannels = targets.length;
    let channelsScanned = 0;
    let messagesScanned = 0;
    let editing = false;

    const timer = setInterval(async () => {
        if (editing || !onProgress) return;
        editing = true;
        try {
            const ok = await onProgress(
                `Scanning... ${channelsScanned}/${totalChannels} channels, ` +
                `${messagesScanned} message(s) checked, ${found.length} match(es) so far.`
            );
            if (ok === false) clearInterval(timer);
        } finally {
            editing = false;
        }
    }, 5000);

    const queue = [...targets];

    const scanChannel = async (channel) => {
        let before;

        try {
            for (;;) {
                const batch = await channel.messages.fetch({
                    limit: SCAN_PAGE_SIZE,
                    ...(before ? { before } : {})
                });

                if (batch.size === 0) break;

                messagesScanned += batch.size;

                for (const message of batch.values()) {
                    if (message.author?.id === targetId) {
                        found.push({ channel, message });
                    }
                }

                if (batch.size < SCAN_PAGE_SIZE) break;
                before = batch.last().id;
            }
        } catch {}

        channelsScanned += 1;
    };

    try {
        const worker = async () => {
            while (queue.length > 0) {
                const channel = queue.shift();
                if (!channel) break;
                await scanChannel(channel);
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(getScanConcurrency(), queue.length) }, worker)
        );
    } finally {
        clearInterval(timer);
    }

    return found;
}

function groupByChannel(found) {
    const byChannel = new Map();

    for (const { channel, message } of found) {
        const list = byChannel.get(channel.id) || [];
        list.push(message);
        byChannel.set(channel.id, list);
    }

    return byChannel;
}

async function deleteFoundMessages(byChannel, report, guild) {
    let deleted = 0;
    let failed = 0;
    let channelIndex = 0;

    for (const [channelId, messages] of byChannel) {
        channelIndex += 1;

        const channel = guild.channels.cache.get(channelId);
        if (!channel) {
            failed += messages.length;
            continue;
        }

        await report(
            `Deleting ${messages.length} message(s) in <#${channelId}> (${channelIndex}/${byChannel.size} channels)...`
        );

        const now = Date.now();
        const recent = messages.filter(message => now - message.createdTimestamp < BULK_DELETE_AGE_MS);
        const older = messages.filter(message => now - message.createdTimestamp >= BULK_DELETE_AGE_MS);

        for (let i = 0; i < recent.length; i += SCAN_PAGE_SIZE) {
            const chunk = recent.slice(i, i + SCAN_PAGE_SIZE);

            try {
                await channel.bulkDelete(chunk, true);
                deleted += chunk.length;
            } catch {
                for (const message of chunk) {
                    try {
                        await message.delete();
                        deleted += 1;
                    } catch {
                        failed += 1;
                    }
                }
            }
        }

        for (const message of older) {
            try {
                await message.delete();
                deleted += 1;
            } catch {
                failed += 1;
            }
        }
    }

    return { deleted, failed, channelsTouched: byChannel.size };
}

function buildBreakdown(byChannel) {
    const entries = [...byChannel.entries()];
    const lines = entries
        .slice(0, MAX_BREAKDOWN_LINES)
        .map(([channelId, messages]) => `- <#${channelId}>: ${messages.length}`);

    if (entries.length > MAX_BREAKDOWN_LINES) {
        lines.push(`...and ${entries.length - MAX_BREAKDOWN_LINES} more channel(s)`);
    }

    return lines.join('\n');
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('purge-compromised')
        .setDescription('Delete every message sent by a compromised user (works for users who left)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(option =>
            option.setName('user')
                .setDescription('User ID or username of the compromised account')
                .setRequired(true))
        .addBooleanOption(option =>
            option.setName('confirm')
                .setDescription('Actually delete the messages (omit for a dry run)'))
        .addBooleanOption(option =>
            option.setName('full_scan')
                .setDescription('Ignore Discord search and the rolling index; scan every publicly visible channel (slow)')),

    async execute(interaction) {
        const allowedChannelIds = getAllowedChannelIds();

        if (!allowedChannelIds.includes(interaction.channel.id)) {
            return interaction.reply({
                content: 'This command can only be used in the AutoMod log or mod chat channels.',
                flags: MessageFlags.Ephemeral
            });
        }

        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({
                content: 'You need the Administrator permission to use this command.',
                flags: MessageFlags.Ephemeral
            });
        }

        await interaction.deferReply();

        const guild = interaction.guild;
        const query = interaction.options.getString('user', true).trim();
        const confirm = interaction.options.getBoolean('confirm') === true;

        const safeEdit = async (payload) => {
            try {
                await interaction.editReply(payload);
            } catch (error) {
                console.error('[purge-compromised] Failed to update reply:', error);
            }
        };

        await safeEdit({ content: `Resolving user \`${query}\`...` });

        const target = await resolveTarget(guild, interaction.client, query);

        if (!target) {
            return safeEdit({
                content: [
                    `Could not find a member matching \`${query}\`.`,
                    'If the user has already left the server, re-run this command with their **user ID** instead.'
                ].join('\n')
            });
        }

        if (target.ambiguous) {
            const lines = target.matches
                .map(match => `- ${match.tag} (\`${match.id}\`)`)
                .join('\n');

            return safeEdit({
                content: `Multiple members match \`${query}\`. Re-run with the exact user ID:\n${lines}`
            });
        }

        const fullScan = interaction.options.getBoolean('full_scan') === true;
        const messageIndex = interaction.client.messageIndex ?? null;

        let candidateIds = null;
        let truncationNote = '';

        if (fullScan) {
            console.log(`[purge-compromised] Full scan requested for ${target.tag} (${target.id})`);
        } else {
            await safeEdit({
                content: `Searching Discord for channels with messages by ${target.tag} (\`${target.id}\`)...`
            });

            const search = await searchUserMessages(guild, interaction.client, target.id);
            const indexedChannelIds = messageIndex ? messageIndex.getChannelIds(target.id) : [];

            if (!search.ok) {
                console.error(
                    '[purge-compromised] Guild message search failed, falling back to a full scan:',
                    search.error?.message || search.error
                );
            } else {
                const candidates = new Set(indexedChannelIds);
                for (const channelId of search.channelIds) candidates.add(channelId);

                if (candidates.size === 0) {
                    return safeEdit({
                        content: [
                            `No messages from ${target.tag} (\`${target.id}\`) were found in Discord's message search or the rolling message index.`,
                            'If very recent activity is expected, re-run with `full_scan: true`.'
                        ].join('\n')
                    });
                }

                if (search.truncated) {
                    truncationNote = `Note: Discord search was capped at ${MAX_SEARCH_PAGES * SEARCH_PAGE_SIZE} message(s), so some channels may be missing. Consider a full_scan if results look incomplete.`;
                }

                candidateIds = [...candidates];
            }
        }

        await safeEdit({
            content: candidateIds
                ? `Scanning ${candidateIds.length} candidate channel(s) identified via Discord search and the rolling message index for messages by ${target.tag} (\`${target.id}\`)...`
                : fullScan
                    ? `Scanning all publicly visible text channels and cached threads for messages by ${target.tag} (\`${target.id}\`)... this can take a while.`
                    : `Discord search failed; scanning all publicly visible text channels and cached threads for messages by ${target.tag} (\`${target.id}\`)... this can take a while.`
        });

        let reportMessage = null;
        try {
            reportMessage = await interaction.fetchReply();
        } catch (error) {
            console.error('[purge-compromised] Failed to fetch deferred reply:', error);
        }

        const report = async (content) => {
            if (reportMessage) {
                try {
                    await reportMessage.edit({ content });
                    return true;
                } catch (error) {
                    console.error('[purge-compromised] Failed to edit report message, falling back to interaction reply:', error);
                    reportMessage = null;
                }
            }

            try {
                await interaction.editReply({ content });
                return true;
            } catch (error) {
                console.error('[purge-compromised] Failed to update reply:', error);
                return false;
            }
        };

        const found = await collectUserMessages(guild, target.id, report, candidateIds);
        const byChannel = groupByChannel(found);
        const targetLabel = `${target.tag} (\`${target.id}\`)`;

        if (found.length === 0) {
            return report([
                `No messages from ${targetLabel} were found.`,
                ...(truncationNote ? ['', truncationNote] : [])
            ].join('\n'));
        }

        if (!confirm) {
            return report([
                `Found **${found.length}** message(s) by ${targetLabel} across ${byChannel.size} channel(s):`,
                buildBreakdown(byChannel),
                '',
                'Re-run with `confirm: true` to delete them.',
                ...(truncationNote ? ['', truncationNote] : [])
            ].join('\n'));
        }

        const result = await deleteFoundMessages(byChannel, report, guild);

        return report([
            `Purge complete for ${targetLabel}.`,
            `- Deleted: **${result.deleted}**`,
            `- Failed: **${result.failed}**`,
            `- Channels: **${result.channelsTouched}**`,
            ...(truncationNote ? ['', truncationNote] : [])
        ].join('\n'));
    },

    internals: {
        getAllowedChannelIds,
        resolveTarget,
        collectUserMessages,
        searchUserMessages,
        isPubliclyVisible,
        groupByChannel,
        deleteFoundMessages
    }
};

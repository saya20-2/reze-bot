const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, Routes } = require('discord.js');

const SCAN_PAGE_SIZE = 100;
const SCAN_RETRIES = 3;
const SEARCH_PAGE_SIZE = 25;
const SEARCH_MAX_OFFSET = 9975;
const MAX_SEARCH_WINDOWS = 40;
const SEARCH_INDEX_RETRIES = 8;
const SEARCH_RETRY_MIN_MS = 500;
const SEARCH_RETRY_MAX_MS = 30_000;
const PROGRESS_INTERVAL_MS = 5000;
const MAX_PROGRESS_FAILURES = 5;
const MAX_REPORT_LENGTH = 2000;
const MAX_FAILURE_LINES = 10;
const getScanConcurrency = () => {
    const raw = Number.parseInt(process.env.PURGE_SCAN_CONCURRENCY, 10);
    return Number.isFinite(raw) && raw > 0 ? raw : 200;
};
const BULK_DELETE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BREAKDOWN_LINES = 30;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const fmt = (value) => Number(value).toLocaleString('en-US');
const snowflakeLess = (a, b) => BigInt(a) < BigInt(b);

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

// A guild whose search index is still being built answers 202 with a body that
// looks like an error: { message, code: 110000, documents_indexed, retry_after }
function isIndexNotReady(result) {
    if (!result || typeof result !== 'object') return false;
    return result.code === 110000 ||
        (!Array.isArray(result.messages) && result.retry_after !== undefined);
}

// `messages` is an array of arrays (each inner array is one hit), not a flat list.
function extractSearchHits(result, targetId) {
    const hits = [];
    const entries = Array.isArray(result?.messages) ? result.messages : [];

    for (const entry of entries) {
        for (const message of Array.isArray(entry) ? entry : [entry]) {
            if (!message?.channel_id || !message.id) continue;
            if (message.author && message.author.id !== targetId) continue;
            hits.push(message);
        }
    }

    return hits;
}

async function fetchSearchPage(client, guildId, query, sleepFn = sleep) {
    for (let attempt = 0; ; attempt += 1) {
        const result = await client.rest.get(Routes.guildMessagesSearch(guildId), {
            query: new URLSearchParams(query)
        });

        if (!isIndexNotReady(result)) return result || {};

        if (attempt >= SEARCH_INDEX_RETRIES) {
            const error = new Error(
                `Discord is still building the search index for this server (${fmt(result.documents_indexed ?? 0)} documents indexed so far)`
            );
            error.code = 'SEARCH_INDEX_NOT_READY';
            throw error;
        }

        const waitMs = Math.min(
            SEARCH_RETRY_MAX_MS,
            Math.max(SEARCH_RETRY_MIN_MS, (Number(result.retry_after) || 0) * 1000)
        );
        await sleepFn(waitMs);
    }
}

async function searchUserMessages(guild, client, targetId, { sleepFn = sleep } = {}) {
    const channelIds = new Set();
    let truncated = false;
    let incomplete = false;
    let totalResults = null;
    let maxId = null;

    try {
        for (let windowIndex = 0; windowIndex < MAX_SEARCH_WINDOWS; windowIndex += 1) {
            let offset = 0;
            let oldestId = null;
            let emptyPages = 0;
            let exhausted = false;

            for (;;) {
                const query = {
                    author_id: targetId,
                    limit: String(SEARCH_PAGE_SIZE),
                    // newest first, so max_id can continue where a capped window stopped
                    sort_by: 'timestamp',
                    sort_order: 'desc',
                    // age-restricted channels are left out unless asked for
                    include_nsfw: 'true'
                };
                if (offset > 0) query.offset = String(offset);
                if (maxId) query.max_id = maxId;

                const result = await fetchSearchPage(client, guild.id, query, sleepFn);

                if (result.doing_deep_historical_index) incomplete = true;

                const windowTotal = Number.isFinite(result.total_results)
                    ? result.total_results
                    : 0;
                if (totalResults === null) totalResults = windowTotal;

                const hits = extractSearchHits(result, targetId);
                for (const hit of hits) {
                    channelIds.add(hit.channel_id);
                    if (!oldestId || snowflakeLess(hit.id, oldestId)) oldestId = hit.id;
                }

                // Discord can return fewer than `limit` on any page, so the page
                // length says nothing about whether we reached the end.
                emptyPages = hits.length === 0 ? emptyPages + 1 : 0;
                offset += SEARCH_PAGE_SIZE;

                if (offset >= windowTotal || emptyPages >= 2) {
                    exhausted = true;
                    break;
                }

                if (offset > SEARCH_MAX_OFFSET) break;
            }

            if (exhausted) {
                return { ok: true, channelIds: [...channelIds], truncated, incomplete, totalResults };
            }

            if (!oldestId || oldestId === maxId) break;
            maxId = oldestId;
        }

        truncated = true;
    } catch (error) {
        return {
            ok: false,
            error,
            reason: error.code === 'SEARCH_INDEX_NOT_READY' ? 'index-not-ready' : 'error'
        };
    }

    return { ok: true, channelIds: [...channelIds], truncated, incomplete, totalResults };
}

// Active + archived public threads (forum posts included). guild.threads.cache only
// ever holds the active threads the bot happened to see.
async function discoverThreads(guild, parents) {
    const threads = new Map();

    try {
        const active = await guild.channels.fetchActiveThreads();
        for (const thread of active.threads.values()) threads.set(thread.id, thread);
    } catch (error) {
        console.error('[purge-compromised] Could not fetch active threads:', error.message);
    }

    for (const thread of guild.threads?.cache?.values() ?? []) threads.set(thread.id, thread);

    for (const parent of parents) {
        if (!parent?.threads?.fetchArchived || !isPubliclyVisible(parent, guild)) continue;

        let before;
        for (;;) {
            let page;
            try {
                page = await parent.threads.fetchArchived({ type: 'public', before, limit: 100 });
            } catch (error) {
                console.error(
                    `[purge-compromised] Could not fetch archived threads of ${parent.name || parent.id}:`,
                    error.message
                );
                break;
            }

            for (const thread of page.threads.values()) threads.set(thread.id, thread);

            const oldest = page.threads.last();
            if (!page.hasMore || !oldest?.archivedAt) break;
            before = oldest.archivedAt.toISOString();
        }
    }

    return [...threads.values()].filter(thread => isPubliclyVisible(thread, guild));
}

const isPermanentScanError = (error) =>
    [50001, 50013, 10003].includes(error?.code) ||
    error?.status === 403 ||
    error?.status === 404;

async function collectUserMessages(guild, targetId, onProgress, candidateIds = null, stats = {}) {
    const found = [];
    stats.failures = [];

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

        const parents = [...channels.values()].filter(Boolean);

        if (onProgress) await onProgress('Discovering threads and forum posts...');
        const threads = await discoverThreads(guild, parents);
        stats.threads = threads.length;

        const unique = new Map();
        for (const channel of [
            ...parents.filter(channel => channel.isTextBased() && isPubliclyVisible(channel, guild)),
            ...threads
        ]) {
            unique.set(channel.id, channel);
        }
        targets = [...unique.values()];
    }

    const totalChannels = targets.length;
    let channelsScanned = 0;
    let messagesScanned = 0;
    let editing = false;
    let progressFailures = 0;
    const active = new Map();

    const timer = setInterval(async () => {
        if (editing || !onProgress) return;
        editing = true;
        try {
            const busiest = [...active.values()]
                .sort((a, b) => b.scanned - a.scanned)
                .slice(0, 3)
                .map(entry => `${entry.label} (${fmt(entry.scanned)})`);

            const ok = await onProgress([
                `Scanning... ${channelsScanned}/${totalChannels} channels, ` +
                `${fmt(messagesScanned)} message(s) checked, ${found.length} match(es) so far.`,
                ...(busiest.length > 0 ? [`Still scanning: ${busiest.join(', ')}`] : [])
            ].join('\n'));

            progressFailures = ok === false ? progressFailures + 1 : 0;
            if (progressFailures >= MAX_PROGRESS_FAILURES) clearInterval(timer);
        } finally {
            editing = false;
        }
    }, PROGRESS_INTERVAL_MS);

    const queue = [...targets];

    const fetchBatch = async (channel, before) => {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await channel.messages.fetch({
                    limit: SCAN_PAGE_SIZE,
                    ...(before ? { before } : {})
                });
            } catch (error) {
                if (isPermanentScanError(error) || attempt >= SCAN_RETRIES) throw error;
                await sleep(2000 * attempt);
            }
        }
    };

    const scanChannel = async (channel) => {
        const progress = { label: channel.name ? `#${channel.name}` : channel.id, scanned: 0 };
        active.set(channel.id, progress);
        let before;

        try {
            for (;;) {
                const batch = await fetchBatch(channel, before);

                if (batch.size === 0) break;

                messagesScanned += batch.size;
                progress.scanned += batch.size;

                for (const message of batch.values()) {
                    if (message.author?.id === targetId) {
                        found.push({ channel, message });
                    }
                }

                if (batch.size < SCAN_PAGE_SIZE) break;
                before = batch.last().id;
            }
        } catch (error) {
            // Never swallow this: a channel that stops early means missing matches.
            console.error(
                `[purge-compromised] Scan of ${progress.label} (${channel.id}) stopped after ${progress.scanned} message(s):`,
                error.message
            );
            stats.failures.push({
                channelId: channel.id,
                label: progress.label,
                scanned: progress.scanned,
                error: error.message
            });
        } finally {
            active.delete(channel.id);
        }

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

    stats.channelsScanned = channelsScanned;
    stats.messagesScanned = messagesScanned;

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
    let lastReportAt = 0;

    const total = [...byChannel.values()].reduce((sum, messages) => sum + messages.length, 0);

    const reportProgress = async (channelId) => {
        if (Date.now() - lastReportAt < PROGRESS_INTERVAL_MS) return;
        lastReportAt = Date.now();
        await report(
            `Deleting... ${fmt(deleted + failed)}/${fmt(total)} processed (${fmt(deleted)} deleted, ${fmt(failed)} failed), currently in <#${channelId}> (${channelIndex}/${byChannel.size} channels)`
        );
    };

    for (const [channelId, messages] of byChannel) {
        channelIndex += 1;

        // Threads are not in guild.channels.cache, so use the channel the message came from.
        const channel = messages[0]?.channel ?? guild.channels.cache.get(channelId);
        if (!channel) {
            failed += messages.length;
            continue;
        }

        lastReportAt = Date.now();
        await report(
            `Deleting ${messages.length} message(s) in <#${channelId}> (${channelIndex}/${byChannel.size} channels)...`
        );

        // Archived threads reject message deletes until they are un-archived.
        let rearchive = false;
        if (channel.isThread?.() && channel.archived) {
            try {
                await channel.setArchived(false);
                rearchive = true;
            } catch (error) {
                console.error(`[purge-compromised] Could not un-archive thread ${channelId}:`, error.message);
            }
        }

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

            await reportProgress(channelId);
        }

        for (const message of older) {
            try {
                await message.delete();
                deleted += 1;
            } catch {
                failed += 1;
            }

            await reportProgress(channelId);
        }

        if (rearchive) await channel.setArchived(true).catch(() => {});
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
        const notes = [];
        let fallbackReason = null;

        if (fullScan) {
            console.log(`[purge-compromised] Full scan requested for ${target.tag} (${target.id})`);
        } else {
            await safeEdit({
                content: `Searching Discord for channels with messages by ${target.tag} (\`${target.id}\`)...`
            });

            const search = await searchUserMessages(guild, interaction.client, target.id);
            const indexedChannelIds = messageIndex ? messageIndex.getChannelIds(target.id) : [];

            if (!search.ok && search.reason === 'index-not-ready') {
                // Usually clears up within minutes, so don't start an hours-long full scan over it.
                console.error('[purge-compromised] Guild message search index not ready:', search.error.message);
                return safeEdit({
                    content: [
                        `${search.error.message}.`,
                        'Wait a few minutes and re-run the command, or use `full_scan: true` to scan every channel directly (slow).'
                    ].join('\n')
                });
            }

            if (!search.ok) {
                fallbackReason = search.error?.message || String(search.error);
                console.error(
                    '[purge-compromised] Guild message search failed, falling back to a full scan:',
                    fallbackReason
                );
            } else {
                const candidates = new Set(indexedChannelIds);
                for (const channelId of search.channelIds) candidates.add(channelId);

                if (search.incomplete) {
                    notes.push('Note: Discord is still doing a deep historical index of this server, so search results may be incomplete. Consider a full_scan if results look short.');
                }

                if (candidates.size === 0) {
                    const trackingSince = messageIndex?.data?.since
                        ? ` (tracking since ${messageIndex.data.since.slice(0, 10)})`
                        : '';

                    return safeEdit({
                        content: [
                            `No messages from ${target.tag} (\`${target.id}\`) were found in Discord's message search (${fmt(search.totalResults ?? 0)} result(s)) or the rolling message index${trackingSince}.`,
                            'If very recent activity is expected, re-run with `full_scan: true`.',
                            ...notes
                        ].join('\n')
                    });
                }

                if (search.truncated) {
                    notes.push(`Note: Discord search was capped after ${MAX_SEARCH_WINDOWS} window(s) of ${fmt(SEARCH_MAX_OFFSET + SEARCH_PAGE_SIZE)} results, so some channels may be missing. Consider a full_scan if results look incomplete.`);
                }

                candidateIds = [...candidates];
            }
        }

        await safeEdit({
            content: candidateIds
                ? `Scanning ${candidateIds.length} candidate channel(s) identified via Discord search and the rolling message index for messages by ${target.tag} (\`${target.id}\`)...`
                : fullScan
                    ? `Scanning all publicly visible text channels, active and archived threads and forum posts for messages by ${target.tag} (\`${target.id}\`)... this can take a while.`
                    : `Discord search failed (${fallbackReason}); scanning all publicly visible text channels, threads and forum posts for messages by ${target.tag} (\`${target.id}\`)... this can take a while.`
        });

        let reportMessage = null;
        try {
            reportMessage = await interaction.fetchReply();
        } catch (error) {
            console.error('[purge-compromised] Failed to fetch deferred reply:', error);
        }

        // Scans can run for hours, long past the 15 minute interaction token. Edits go
        // through the message itself (bot token); a final result that cannot be edited in
        // is posted as a new message so it is never lost.
        let editFailures = 0;
        const report = async (content, { final = false } = {}) => {
            const text = content.length > MAX_REPORT_LENGTH
                ? `${content.slice(0, MAX_REPORT_LENGTH - 15)}\n...[truncated]`
                : content;

            if (reportMessage) {
                try {
                    await reportMessage.edit({ content: text });
                    editFailures = 0;
                    return true;
                } catch (error) {
                    editFailures += 1;
                    console.error('[purge-compromised] Failed to edit report message:', error.message);
                    if (editFailures >= 3) reportMessage = null;
                }
            }

            try {
                await interaction.editReply({ content: text });
                return true;
            } catch (error) {
                console.error('[purge-compromised] Failed to update reply:', error.message);
            }

            if (final) {
                try {
                    await interaction.channel.send({ content: text, allowedMentions: { parse: [] } });
                    return true;
                } catch (error) {
                    console.error('[purge-compromised] Failed to post the final result:', error.message);
                }
            }

            return false;
        };

        const scanStats = {};
        const found = await collectUserMessages(guild, target.id, report, candidateIds, scanStats);
        const byChannel = groupByChannel(found);
        const targetLabel = `${target.tag} (\`${target.id}\`)`;

        if (scanStats.failures.length > 0) {
            const lines = scanStats.failures
                .slice(0, MAX_FAILURE_LINES)
                .map(failure => `- ${failure.label} (\`${failure.channelId}\`): stopped after ${fmt(failure.scanned)} message(s), ${failure.error}`);
            if (scanStats.failures.length > MAX_FAILURE_LINES) {
                lines.push(`...and ${scanStats.failures.length - MAX_FAILURE_LINES} more`);
            }
            notes.push(`Warning: ${scanStats.failures.length} channel(s) could not be fully scanned, so matches there may be missing:\n${lines.join('\n')}`);
        }

        const tail = notes.length > 0 ? ['', ...notes] : [];

        if (found.length === 0) {
            return report([
                `No messages from ${targetLabel} were found.`,
                ...tail
            ].join('\n'), { final: true });
        }

        if (!confirm) {
            return report([
                `Found **${found.length}** message(s) by ${targetLabel} across ${byChannel.size} channel(s):`,
                buildBreakdown(byChannel),
                '',
                'Re-run with `confirm: true` to delete them.',
                ...tail
            ].join('\n'), { final: true });
        }

        const result = await deleteFoundMessages(byChannel, report, guild);

        return report([
            `Purge complete for ${targetLabel}.`,
            `- Deleted: **${result.deleted}**`,
            `- Failed: **${result.failed}**`,
            `- Channels: **${result.channelsTouched}**`,
            ...tail
        ].join('\n'), { final: true });
    },

    internals: {
        getAllowedChannelIds,
        resolveTarget,
        collectUserMessages,
        searchUserMessages,
        fetchSearchPage,
        extractSearchHits,
        discoverThreads,
        isPubliclyVisible,
        groupByChannel,
        deleteFoundMessages
    }
};
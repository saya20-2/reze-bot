const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');

const ARCHIVE_CHANNEL_ID =
    process.env.MODMAIL_ARCHIVE_CHANNEL_ID || '1580143232279519232';
const MAX_LOG_MESSAGES = 5000;
const ARCHIVE_STORE_PATH = path.join(__dirname, '..', '..', 'data', 'modmail-archives.json');

const hasTicketAccess = (member) =>
    member.roles.cache.has(process.env.INCUBATOR_ROLE_ID) ||
    member.roles.cache.has(process.env.SMALL_INC_ROLE_ID);

const formatTimestamp = (ms) =>
    `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;

async function getActiveTickets(client, modmail) {
    const tickets = [];

    for (const [userId, channelId] of modmail.activeTickets) {
        const channel = client.channels.cache.get(channelId) ||
            await client.channels.fetch(channelId).catch(() => null);

        if (channel) tickets.push({ channel, userId });
    }

    return tickets;
}

function resolveTicket(tickets, query) {
    const normalized = query.trim().replace(/^#/, '').toLowerCase();

    return tickets.find(({ channel, userId }) =>
        channel.id === query.trim() ||
        channel.name.toLowerCase() === normalized ||
        userId === query.trim()
    );
}

async function fetchAllMessages(channel) {
    const messages = [];
    let before;

    while (messages.length < MAX_LOG_MESSAGES) {
        const batch = await channel.messages.fetch({
            limit: 100,
            ...(before ? { before } : {})
        });

        if (batch.size === 0) break;
        messages.push(...batch.values());
        if (batch.size < 100) break;
        before = batch.last().id;
    }

    return messages.reverse();
}

function buildLogEntries(messages, userId) {
    const lines = [];
    let logged = 0;

    for (const message of messages) {
        if (!message.author.bot) continue;

        const content = message.content || '';

        if (content.startsWith('**Attachments:**')) {
            const urls = [...message.attachments.values()].map(a => a.url);

            if (urls.length > 0 && lines.length > 0) {
                lines[lines.length - 1] +=
                    `\n    [attachments] ${urls.join(' ')}`;
            }
            continue;
        }

        if (content.startsWith('**Ticket Initiated by Staff**')) {
            lines.push(
                `[${formatTimestamp(message.createdTimestamp)}] ticket initiated by staff:\n${content}`
            );
            logged++;
            continue;
        }

        if (content.startsWith('Replied to ')) {
            const text = content
                .replace(/^Replied to [^:]+:\s?/, '');

            lines.push(
                `[${formatTimestamp(message.createdTimestamp)}] staff reply: ${text}`
            );
            logged++;
            continue;
        }

        if (content.startsWith('**Warning:**')) continue;

        const forwarded = content.match(/^\*\*([^*]+):\*\*([\s\S]*)$/);
        if (forwarded) {
            const [, username, text] = forwarded;

            lines.push(
                `[${formatTimestamp(message.createdTimestamp)}] ${username} (${userId}):${text}`
            );
            logged++;
        }
    }

    return { lines, logged };
}

function buildLog(channel, userId, messages, archivedBy) {
    const { lines, logged } = buildLogEntries(messages, userId);

    const header = [
        `ModMail archive: #${channel.name} (${channel.id})`,
        `User: ${userId}`,
        `Archived: ${formatTimestamp(Date.now())} by ${archivedBy}`,
        `Exchanged messages: ${logged}`,
        ''
    ].join('\n');

    const body = lines.length > 0
        ? lines.join('\n\n')
        : '(no exchanged messages found)';

    return { content: `${header}\n${body}`, count: logged };
}

function loadArchiveStore() {
    try {
        return JSON.parse(fs.readFileSync(ARCHIVE_STORE_PATH, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') {
            const backup = `${ARCHIVE_STORE_PATH}.corrupt-${Date.now()}`;
            try {
                fs.renameSync(ARCHIVE_STORE_PATH, backup);
                console.warn(`[Archive] Could not read the archive store, moved it to ${backup} and started fresh.`);
            } catch {}
        }
        return {};
    }
}

function saveArchiveStore(store) {
    fs.mkdirSync(path.dirname(ARCHIVE_STORE_PATH), { recursive: true });
    const tmpPath = `${ARCHIVE_STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2));
    fs.renameSync(tmpPath, ARCHIVE_STORE_PATH);
}

async function fetchMessagesAfter(channel, afterId) {
    const messages = [];
    let after = afterId;

    while (messages.length < MAX_LOG_MESSAGES) {
        const batch = await channel.messages.fetch({ limit: 100, after });
        if (batch.size === 0) break;
        const sorted = [...batch.values()].sort(
            (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)
        );
        messages.push(...sorted);
        if (batch.size < 100) break;
        after = sorted[sorted.length - 1].id;
    }

    return messages;
}

async function archiveTicket(interaction, channel, userId) {
    const store = loadArchiveStore();
    const existing = store[channel.name];

    const messages = existing?.lastMessageId
        ? await fetchMessagesAfter(channel, existing.lastMessageId)
        : await fetchAllMessages(channel);

    const { lines, logged } = buildLogEntries(messages, userId);
    const appended = Boolean(existing?.log);

    let content = null;

    if (appended) {
        if (lines.length > 0) {
            content = [
                existing.log,
                '',
                '---',
                `Re-archived: ${formatTimestamp(Date.now())} by ${interaction.user.tag}`,
                '',
                lines.join('\n\n')
            ].join('\n');
        }
    } else {
        content = buildLog(channel, userId, messages, interaction.user.tag).content;
    }

    if (content) {
        const archiveChannel =
            interaction.client.channels.cache.get(ARCHIVE_CHANNEL_ID) ||
            await interaction.client.channels.fetch(ARCHIVE_CHANNEL_ID);

        await archiveChannel.send({
            content: `Modmail archive for ${channel.name} (user: ${userId})`,
            files: [{
                attachment: Buffer.from(content, 'utf8'),
                name: `${channel.name}.log`
            }],
            allowedMentions: { parse: [] }
        });
    }

    const lastMessageId = messages.length > 0
        ? messages[messages.length - 1].id
        : existing?.lastMessageId;

    store[channel.name] = {
        lastMessageId,
        log: content || existing?.log,
        userId
    };
    saveArchiveStore(store);

    interaction.client.modmail
        .closeTicket(channel, userId, interaction.user.tag)
        .catch(error =>
            console.error(`[Archive] Failed to close ${channel.name}:`, error)
        );

    return { count: logged, appended, skipped: content === null };
}

module.exports = { buildLog, buildLogEntries,
    data: new SlashCommandBuilder()
        .setName('archive')
        .setDescription('Archive modmail ticket conversations as log files')
        .addBooleanOption(option =>
            option.setName('all')
                .setDescription('Archive all active tickets'))
        .addStringOption(option =>
            option.setName('ticket')
                .setDescription('Ticket to archive (channel name, ID, or user ID)')
                .setAutocomplete(true))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        if (focused.name !== 'ticket') return;

        const tickets = await getActiveTickets(
            interaction.client,
            interaction.client.modmail
        );
        const query = String(focused.value || '').toLowerCase();

        const choices = tickets
            .filter(({ channel, userId }) =>
                !query ||
                channel.name.toLowerCase().includes(query) ||
                channel.id.includes(query) ||
                userId.includes(query)
            )
            .slice(0, 25)
            .map(({ channel, userId }) => ({
                name: `${channel.name} (user: ${userId})`.slice(0, 100),
                value: channel.id
            }));

        await interaction.respond(choices);
    },

    async execute(interaction) {
        if (!hasTicketAccess(interaction.member)) {
            return interaction.reply({
                content: 'You do not have the required role.',
                flags: MessageFlags.Ephemeral
            });
        }

        const modmail = interaction.client.modmail;
        const tickets = await getActiveTickets(interaction.client, modmail);

        const all = interaction.options.getBoolean('all');
        const ticketQuery = interaction.options.getString('ticket');

        if (all && ticketQuery) {
            return interaction.reply({
                content: 'Use either `all` or `ticket`, not both.',
                flags: MessageFlags.Ephemeral
            });
        }

        if (!all && !ticketQuery) {
            if (tickets.length === 0) {
                return interaction.reply({
                    content: 'There are no active modmail tickets to archive.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const list = tickets
                .map(({ channel, userId }) =>
                    `- \`${channel.name}\` (user: ${userId})`)
                .join('\n');

            const text = [
                `Active modmail tickets (${tickets.length}):`,
                list,
                '',
                'Run `/archive` with `ticket` set to one of these (autocomplete works), or `all:true` to archive every one.'
            ].join('\n');

            return interaction.reply({
                content: text.slice(0, 2000),
                flags: MessageFlags.Ephemeral
            });
        }

        if (all) {
            if (tickets.length === 0) {
                return interaction.reply({
                    content: 'There are no active modmail tickets to archive.',
                    flags: MessageFlags.Ephemeral
                });
            }

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const results = [];

            for (const { channel, userId } of tickets) {
                try {
                    const { count, appended, skipped } = await archiveTicket(
                        interaction,
                        channel,
                        userId
                    );
                    const detail = skipped
                        ? 'no new messages'
                        : `${count} message(s)${appended ? ' (appended)' : ''}`;
                    results.push(`- ${channel.name}: ${detail}`);
                } catch (error) {
                    console.error(
                        `[Archive] Failed to archive ${channel.name}:`,
                        error
                    );
                    results.push(`- ${channel.name}: failed (${error.message})`);
                }
            }

            return interaction.editReply(
                `Archived ${results.length} ticket(s):\n${results.join('\n')}`
            );
        }

        const target = resolveTicket(tickets, ticketQuery);

        if (!target) {
            return interaction.reply({
                content: `No active ticket matches \`${ticketQuery}\`. Run \`/archive\` with no arguments to see the list.`,
                flags: MessageFlags.Ephemeral
            });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            const { count, appended, skipped } = await archiveTicket(
                interaction,
                target.channel,
                target.userId
            );
            await interaction.editReply(
                skipped
                    ? `No new messages for ${target.channel.name}; ticket closed without a new upload.`
                    : `Archived ${target.channel.name}: ${count} exchanged message(s)${appended ? ' (appended to the existing log)' : ''}. The ticket is being closed.`
            );
        } catch (error) {
            console.error(
                `[Archive] Failed to archive ${target.channel.name}:`,
                error
            );
            await interaction.editReply(
                `Failed to archive ${target.channel.name}: ${error.message}`
            );
        }
    }
};

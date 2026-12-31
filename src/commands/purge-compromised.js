const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    MessageFlags,
    Routes,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType
} = require('discord.js');

const DISCORD_EPOCH = 1420070400000n;
const SCAN_PAGE_SIZE = 100;
const SCAN_RETRIES = 3;
const SEARCH_PAGE_SIZE = 25;
const SEARCH_MAX_OFFSET = 9975;
const MAX_SEARCH_WINDOWS = 40;
const SEARCH_INDEX_RETRIES = 8;
const SEARCH_RETRY_MIN_MS = 500;
const SEARCH_RETRY_MAX_MS = 30_000;
const SEARCH_TAIL_LAG_MS = 24 * 60 * 60 * 1000; // recent history scanned directly, in case search lags
const THREAD_DISCOVERY_CONCURRENCY = 10;
const PROGRESS_INTERVAL_MS = 5000;
const MAX_PROGRESS_FAILURES = 5;
const MAX_REPORT_LENGTH = 2000;
const MAX_FAILURE_LINES = 10;
const DRY_RUN_CACHE_TTL_MS = 30 * 60 * 1000;
const DRY_RUN_CACHE_MAX_ENTRIES = 25;
const BULK_DELETE_AGE_MS = 14 * 24 * 60 * 60 * 1000 - 60_000; // 1m safety margin at 14d boundary
const MAX_BREAKDOWN_LINES = 30;

const getScanConcurrency = () => {
    const raw = Number.parseInt(process.env.PURGE_SCAN_CONCURRENCY, 10);
    return Number.isFinite(raw) && raw > 0 ? raw : 20;
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const fmt = (value) => Number(value).toLocaleString('en-US');
const snowflakeLess = (a, b) => BigInt(a) < BigInt(b);
const snowflakeMax = (a, b) => (BigInt(a) >= BigInt(b) ? String(a) : String(b));

const snowflakeToTimestamp = (snowflake) =>
    Number((BigInt(snowflake) >> 22n) + DISCORD_EPOCH);

const timestampToMinSnowflake = (ms) => {
    const offset = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
    return offset > 0n ? (offset << 22n).toString() : '0';
};

const timestampToMaxSnowflake = (ms) => {
    const offset = BigInt(Math.floor(ms) + 1) - DISCORD_EPOCH;
    return offset > 0n ? (offset << 22n).toString() : '0';
};

// Short-lived cache so dry-run -> Confirm button or `confirm: true` re-run avoids rescanning.
const dryRunCache = new Map();

function pruneDryRunCache(now = Date.now()) {
    for (const [key, entry] of dryRunCache) {
        if (now - entry.createdAt > DRY_RUN_CACHE_TTL_MS) {
            dryRunCache.delete(key);
        }
    }
    while (dryRunCache.size > DRY_RUN_CACHE_MAX_ENTRIES) {
        const oldestKey = dryRunCache.keys().next().value;
        dryRunCache.delete(oldestKey);
    }
}

function buildDryRunSignature({ guildId, targetId, fullScan, minSnowflake, maxSnowflake }) {
    return [
        guildId,
        targetId,
        fullScan ? '1' : '0',
        minSnowflake || '0',
        maxSnowflake || 'inf'
    ].join(':');
}

function parseTimeBound(raw, boundary = 'after') {
    if (!raw) return null;
    const input = raw.trim();

    const fromMs = (ms) => ({
        ms,
        snowflake: boundary === 'before'
            ? timestampToMaxSnowflake(ms)
            : timestampToMinSnowflake(ms)
    });
    const fromId = (id) => ({
        ms: snowflakeToTimestamp(id),
        snowflake: boundary === 'before' ? (BigInt(id) + 1n).toString() : id
    });

    // Discord message link
    const linkMatch = input.match(
        /^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/\d+\/\d+\/(\d{17,20})(?:[/?#].*)?$/i
    );
    if (linkMatch) return fromId(linkMatch[1]);

    // Raw Snowflake ID
    if (/^\d{17,20}$/.test(input)) return fromId(input);

    // Relative duration shorthand (e.g. 30m, 12h, 7d, 2w)
    const relMatch = input.match(/^(\d+)\s*([smhdw])$/i);
    if (relMatch) {
        const amount = Number.parseInt(relMatch[1], 10);
        const unitMs = {
            s: 1000,
            m: 60_000,
            h: 3_600_000,
            d: 86_400_000,
            w: 604_800_000
        }[relMatch[2].toLowerCase()];
        return fromMs(Date.now() - amount * unitMs);
    }

    // Unix seconds or milliseconds
    if (/^\d{9,10}$/.test(input)) return fromMs(Number(input) * 1000);
    if (/^\d{12,13}$/.test(input)) return fromMs(Number(input));

    // Date-only YYYY-MM-DD (inclusive UTC day)
    const dateOnlyMatch = input.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnlyMatch) {
        const year = Number(dateOnlyMatch[1]);
        const month = Number(dateOnlyMatch[2]);
        const day = Number(dateOnlyMatch[3]);
        const d = new Date(Date.UTC(year, month - 1, day));
        if (
            d.getUTCFullYear() !== year ||
            d.getUTCMonth() !== month - 1 ||
            d.getUTCDate() !== day
        ) {
            throw new Error(`Invalid calendar date \`${input}\`.`);
        }
        return fromMs(boundary === 'before' ? d.getTime() + 86_400_000 - 1 : d.getTime());
    }

    // General ISO-8601 / Date.parse string
    const parsedMs = Date.parse(input);
    if (!Number.isNaN(parsedMs)) return fromMs(parsedMs);

    throw new Error(
        `Could not parse \`${input}\`. Use an ISO date (\`2026-12-30\`), timestamp, relative duration (\`7d\`, \`12h\`), message ID, or message link.`
    );
}

function resolveBounds({ targetId, afterRaw, beforeRaw, joinedTimestamp = null }) {
    const afterParsed = afterRaw ? parseTimeBound(afterRaw, 'after') : null;
    const beforeParsed = beforeRaw ? parseTimeBound(beforeRaw, 'before') : null;

    if (afterParsed && beforeParsed && afterParsed.ms > beforeParsed.ms) {
        throw new Error('The `after` bound must be earlier than the `before` bound.');
    }

    // A user cannot have sent messages before their Discord account existed (60s clock-skew margin).
    const accountCreatedMs = snowflakeToTimestamp(targetId) - 60_000;
    let afterMs = accountCreatedMs;
    let minSnowflake = timestampToMinSnowflake(accountCreatedMs);

    if (joinedTimestamp) {
        const joinMs = joinedTimestamp - 60_000;
        if (joinMs > afterMs) {
            afterMs = joinMs;
            minSnowflake = timestampToMinSnowflake(joinMs);
        }
    }

    if (afterParsed && snowflakeLess(minSnowflake, afterParsed.snowflake)) {
        afterMs = afterParsed.ms;
        minSnowflake = afterParsed.snowflake;
    }

    const beforeMs = beforeParsed ? beforeParsed.ms : null;
    const maxSnowflake = beforeParsed ? beforeParsed.snowflake : null;

    if (maxSnowflake && !snowflakeLess(minSnowflake, maxSnowflake)) {
        throw new Error('The requested timeframe ends before the target account could have posted.');
    }

    return {
        afterMs,
        beforeMs,
        minSnowflake,
        maxSnowflake,
        hasUserBounds: Boolean(afterParsed || beforeParsed || joinedTimestamp)
    };
}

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

function isChannelInBounds(channel, bounds) {
    if (!bounds) return true;
    if (bounds.maxSnowflake && channel.id && snowflakeLess(bounds.maxSnowflake, channel.id)) {
        return false;
    }
    if (
        bounds.minSnowflake &&
        channel.lastMessageId &&
        snowflakeLess(channel.lastMessageId, bounds.minSnowflake)
    ) {
        return false;
    }
    return true;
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

async function searchUserMessages(guild, client, targetId, { sleepFn = sleep, bounds = null } = {}) {
    const channelIds = new Set();
    const hitsByChannel = new Map();
    let truncated = false;
    let incomplete = false;
    let totalResults = null;
    let maxId = bounds?.maxSnowflake ?? null;
    const minIdParam = bounds?.minSnowflake && BigInt(bounds.minSnowflake) > 0n
        ? (BigInt(bounds.minSnowflake) - 1n).toString()
        : null;

    const success = () => ({
        ok: true,
        channelIds: [...channelIds],
        hitsByChannel,
        truncated,
        incomplete,
        totalResults
    });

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
                if (minIdParam) query.min_id = minIdParam;
                if (maxId) query.max_id = maxId;

                const result = await fetchSearchPage(client, guild.id, query, sleepFn);

                if (result.doing_deep_historical_index) incomplete = true;

                const windowTotal = Number.isFinite(result.total_results)
                    ? result.total_results
                    : 0;
                if (totalResults === null) totalResults = windowTotal;

                const hits = extractSearchHits(result, targetId);
                for (const hit of hits) {
                    if (bounds?.minSnowflake && snowflakeLess(hit.id, bounds.minSnowflake)) {
                        continue;
                    }
                    if (bounds?.maxSnowflake && !snowflakeLess(hit.id, bounds.maxSnowflake)) {
                        continue;
                    }

                    channelIds.add(hit.channel_id);
                    let set = hitsByChannel.get(hit.channel_id);
                    if (!set) {
                        set = new Set();
                        hitsByChannel.set(hit.channel_id, set);
                    }
                    set.add(hit.id);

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

            if (exhausted) return success();

            if (
                !oldestId ||
                oldestId === maxId ||
                (bounds?.minSnowflake && snowflakeLess(oldestId, bounds.minSnowflake))
            ) {
                break;
            }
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

    return success();
}

// Active + archived public threads (forum posts included). Concurrent across parents,
// with optional callback so newly discovered threads can be queued immediately.
async function discoverThreads(guild, parents, { bounds = null, onThread = null } = {}) {
    const threads = new Map();

    const register = (thread) => {
        if (!thread || threads.has(thread.id)) return;
        if (!isPubliclyVisible(thread, guild) || !isChannelInBounds(thread, bounds)) return;
        threads.set(thread.id, thread);
        if (onThread) onThread(thread);
    };

    try {
        const active = await guild.channels.fetchActiveThreads();
        for (const thread of active.threads.values()) register(thread);
    } catch (error) {
        console.error('[purge-compromised] Could not fetch active threads:', error.message);
    }

    for (const thread of guild.threads?.cache?.values() ?? []) register(thread);

    const eligibleParents = parents.filter(
        parent =>
            parent?.threads?.fetchArchived &&
            isPubliclyVisible(parent, guild) &&
            (!bounds?.maxSnowflake || !snowflakeLess(bounds.maxSnowflake, parent.id))
    );

    const parentQueue = [...eligibleParents];

    const fetchParentArchived = async (parent) => {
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

            for (const thread of page.threads.values()) register(thread);

            const oldest = page.threads.last();
            if (!page.hasMore || !oldest?.archivedAt) break;
            if (bounds?.afterMs && oldest.archivedAt.getTime() < bounds.afterMs) break;
            before = oldest.archivedAt.toISOString();
        }
    };

    const worker = async () => {
        while (parentQueue.length > 0) {
            const parent = parentQueue.shift();
            if (!parent) break;
            await fetchParentArchived(parent);
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(THREAD_DISCOVERY_CONCURRENCY, parentQueue.length) }, worker)
    );

    return [...threads.values()];
}

const isPermanentScanError = (error) =>
    [50001, 50013, 10003].includes(error?.code) ||
    error?.status === 403 ||
    error?.status === 404;

function getEntryId(entry) {
    return entry?.message?.id ?? entry?.messageId ?? entry?.id;
}

function getEntryTimestamp(entry) {
    if (entry?.message?.createdTimestamp) return entry.message.createdTimestamp;
    if (Number.isFinite(entry?.createdTimestamp)) return entry.createdTimestamp;
    const id = getEntryId(entry);
    return id ? snowflakeToTimestamp(id) : 0;
}

async function resolveChannelById(guild, channelId) {
    const cached = guild?.channels?.cache?.get?.(channelId);
    if (cached) return cached;
    try {
        return await guild.channels.fetch(channelId);
    } catch {
        return null;
    }
}

async function deleteMessageBatch(channelId, channel, entries, guild) {
    let deleted = 0;
    let failed = 0;
    const rest = guild?.client?.rest ?? null;
    const now = Date.now();

    const recent = [];
    const older = [];
    for (const entry of entries) {
        const id = getEntryId(entry);
        if (!id) {
            failed += 1;
            continue;
        }
        if (now - getEntryTimestamp(entry) < BULK_DELETE_AGE_MS) {
            recent.push(id);
        } else {
            older.push(id);
        }
    }

    const deleteSingle = async (id) => {
        try {
            if (rest) {
                await rest.delete(Routes.channelMessage(channelId, id));
            } else if (channel?.messages?.delete) {
                await channel.messages.delete(id);
            } else {
                const msg = entries.find(e => getEntryId(e) === id)?.message;
                if (!msg?.delete) throw new Error('No delete mechanism available');
                await msg.delete();
            }
            deleted += 1;
        } catch (error) {
            if (error?.code === 10008 || error?.status === 404) {
                deleted += 1;
            } else {
                failed += 1;
            }
        }
    };

    for (let i = 0; i < recent.length; i += SCAN_PAGE_SIZE) {
        const chunk = recent.slice(i, i + SCAN_PAGE_SIZE);

        if (chunk.length === 1) {
            await deleteSingle(chunk[0]);
            continue;
        }

        try {
            if (rest) {
                await rest.post(Routes.channelBulkDelete(channelId), {
                    body: { messages: chunk }
                });
            } else if (channel?.bulkDelete) {
                await channel.bulkDelete(chunk, true);
            } else {
                throw new Error('No bulkDelete mechanism available');
            }
            deleted += chunk.length;
        } catch {
            for (const id of chunk) {
                await deleteSingle(id);
            }
        }
    }

    for (const id of older) {
        await deleteSingle(id);
    }

    return { deleted, failed };
}

async function deleteChannelMessages(channelId, channel, entries, guild) {
    const resolvedChannel = channel ?? (await resolveChannelById(guild, channelId));
    let rearchive = false;

    if (resolvedChannel?.isThread?.() && resolvedChannel.archived) {
        try {
            await resolvedChannel.setArchived(false);
            rearchive = true;
        } catch (error) {
            console.error(`[purge-compromised] Could not un-archive thread ${channelId}:`, error.message);
        }
    }

    try {
        return await deleteMessageBatch(channelId, resolvedChannel, entries, guild);
    } finally {
        if (rearchive) {
            await resolvedChannel.setArchived(true).catch(() => {});
        }
    }
}

async function collectUserMessages(
    guild,
    targetId,
    onProgress,
    candidateIds = null,
    stats = {},
    options = {}
) {
    const {
        bounds = null,
        seenByChannel = null,
        streamDelete = false,
        extraIds = []
    } = options;
    let expected = null;
    try {
        const q = [['limit', '1'], ['include_nsfw', 'true']];
        if (bounds?.minSnowflake && bounds.minSnowflake !== '0') {
            q.push(['min_id', String(BigInt(bounds.minSnowflake) - 1n)]);
        }
        if (bounds?.maxSnowflake) q.push(['max_id', bounds.maxSnowflake]);
        for (const id of (candidateIds ?? []).slice(0, 500)) q.push(['channel_id', id]);

        const result = await fetchSearchPage(guild.client, guild.id, q);
        expected = result.total_results || null;
    } catch (error) {
    console.error('[purge-compromised] Could not count messages:', error.message);
}

    const found = [];
    // accumulates when the same stats object is used for several passes
    stats.failures = stats.failures || [];
    stats.deleted = stats.deleted || 0;
    stats.failed = stats.failed || 0;
    stats.channelsTouched = stats.channelsTouched || 0;

    const queue = [];
    const seenChannels = new Set();

    const sortChannelsForQueue = (channels) =>
        [...channels].sort((a, b) => {
            const aThread = a.isThread?.() ? 1 : 0;
            const bThread = b.isThread?.() ? 1 : 0;
            if (aThread !== bThread) return aThread - bThread;

            // Prioritize channels with more recent activity (likely higher-traffic channels first).
            const aLast = a.lastMessageId ? BigInt(a.lastMessageId) : 0n;
            const bLast = b.lastMessageId ? BigInt(b.lastMessageId) : 0n;
            if (aLast !== bLast) return bLast > aLast ? 1 : -1;
            return 0;
        });

    const enqueueChannel = (channel) => {
        if (!channel || seenChannels.has(channel.id)) return;
        if (!channel.isTextBased?.()) return;
        if (!isChannelInBounds(channel, bounds)) return;
        seenChannels.add(channel.id);
        queue.push(channel);
    };

    let discoveryPromise = null;

    if (candidateIds) {
        const resolved = await Promise.all(
            candidateIds.map(async (channelId) => resolveChannelById(guild, channelId))
        );
        for (const channel of sortChannelsForQueue(resolved.filter(Boolean))) {
            enqueueChannel(channel);
        }
    } else {
        let channels;
        try {
            channels = await guild.channels.fetch();
        } catch {
            channels = guild.channels.cache;
        }

        const parents = [...channels.values()].filter(Boolean);
        const visibleTextParents = sortChannelsForQueue(
            parents.filter(channel => channel.isTextBased?.() && isPubliclyVisible(channel, guild))
        );
        for (const channel of visibleTextParents) enqueueChannel(channel);
        // channels known from search or the index, including ones not publicly visible
        for (const id of extraIds) enqueueChannel(await resolveChannelById(guild, id));

        if (onProgress) await onProgress('Scanning text channels while discovering threads...');
        discoveryPromise = discoverThreads(guild, parents, {
            bounds,
            onThread: (thread) => enqueueChannel(thread)
        }).then((threads) => {
            stats.threads = threads.length;
        });
    }

    let discoveryDone = !discoveryPromise;
    if (discoveryPromise) {
        discoveryPromise = discoveryPromise.finally(() => {
            discoveryDone = true;
        });
    }

    let channelsScanned = 0;
    let messagesScanned = 0;
    let editing = false;
    let progressFailures = 0;
    const active = new Map();

    const timer = setInterval(async () => {
        if (editing || !onProgress) return;
        editing = true;
        try {
            const totalKnown = seenChannels.size;
            const busiest = [...active.values()]
                .sort((a, b) => b.scanned - a.scanned)
                .slice(0, 3)
                .map(entry => `${entry.label} (${fmt(entry.scanned)})`);

            const deletePart = streamDelete
                ? ` (${fmt(stats.deleted)} deleted, ${fmt(stats.failed)} failed)`
                : '';

            const percent = expected
                ? ` (~${Math.min(99, Math.floor((messagesScanned / expected) * 100))}%)`
                : '';

            const ok = await onProgress([
                `Scanning... ${channelsScanned}/${totalKnown}${discoveryDone ? '' : '+'} channels, ` +
                `${fmt(messagesScanned)} message(s) checked, ${percent}, ${fmt(found.length)} match(es) so far${deletePart}.`,
                ...(busiest.length > 0 ? [`Still scanning: ${busiest.join(', ')}`] : [])
            ].join('\n'));

            progressFailures = ok === false ? progressFailures + 1 : 0;
            if (progressFailures >= MAX_PROGRESS_FAILURES) clearInterval(timer);
        } finally {
            editing = false;
        }
    }, PROGRESS_INTERVAL_MS);

    const rest = guild?.client?.rest ?? null;

    const fetchBatch = async (channel, before) => {
        for (let attempt = 1; ; attempt += 1) {
            try {
                if (rest) {
                    const query = { limit: String(SCAN_PAGE_SIZE) };
                    if (before) query.before = before;
                    return await rest.get(Routes.channelMessages(channel.id), {
                        query: new URLSearchParams(query)
                    });
                }

                const collection = await channel.messages.fetch({
                    limit: SCAN_PAGE_SIZE,
                    ...(before ? { before } : {})
                });
                return [...collection.values()];
            } catch (error) {
                if (isPermanentScanError(error) || attempt >= SCAN_RETRIES) throw error;
                await sleep(2000 * attempt);
            }
        }
    };

    const scanChannel = async (channel) => {
        const progress = { label: channel.name ? `#${channel.name}` : channel.id, scanned: 0 };
        active.set(channel.id, progress);

        const isThread = Boolean(channel.isThread?.());
        let channelSeen = seenByChannel?.get(channel.id) ?? null;
        if (seenByChannel && !channelSeen) {
            // remember matches so a later pass does not count them twice
            channelSeen = new Set();
            seenByChannel.set(channel.id, channelSeen);
        }
        const pendingDeletes = [];
        let touched = false;
        let before = bounds?.maxSnowflake ?? undefined;

        const flushDeletes = async (entries) => {
            if (!streamDelete || entries.length === 0) return;
            const res = await deleteMessageBatch(channel.id, channel, entries, guild);
            stats.deleted += res.deleted;
            stats.failed += res.failed;
            if (!touched) {
                touched = true;
                stats.channelsTouched += 1;
            }
        };

        let rearchive = false;
        if (streamDelete && isThread && channel.archived) {
            try {
                await channel.setArchived(false);
                rearchive = true;
            } catch (error) {
                console.error(`[purge-compromised] Could not un-archive thread ${channel.id}:`, error.message);
            }
        }

        try {
            for (;;) {
                const batch = await fetchBatch(channel, before);
                const list = Array.isArray(batch) ? batch : [...batch.values()];

                if (list.length === 0) break;

                messagesScanned += list.length;
                progress.scanned += list.length;

                for (const message of list) {
                    if (bounds?.minSnowflake && snowflakeLess(message.id, bounds.minSnowflake)) {
                        continue;
                    }
                    if (bounds?.maxSnowflake && !snowflakeLess(message.id, bounds.maxSnowflake)) {
                        continue;
                    }
                    if (message.author?.id === targetId) {
                        if (channelSeen?.has(message.id)) continue;
                        if (channelSeen) channelSeen.add(message.id);

                        const entry = {
                            channelId: channel.id,
                            channel,
                            messageId: message.id,
                            createdTimestamp: message.createdTimestamp ?? snowflakeToTimestamp(message.id)
                        };
                        found.push(entry);

                        if (streamDelete) {
                            pendingDeletes.push(entry);
                            // Flush every 100 matches in large non-thread channels for crash resilience.
                            if (!isThread && pendingDeletes.length >= SCAN_PAGE_SIZE) {
                                const chunk = pendingDeletes.splice(0, SCAN_PAGE_SIZE);
                                await flushDeletes(chunk);
                            }
                        }
                    }
                }

                const oldest = list[list.length - 1];
                if (list.length < SCAN_PAGE_SIZE) break;
                if (bounds?.minSnowflake && snowflakeLess(oldest.id, bounds.minSnowflake)) break;

                before = oldest.id;
            }

            if (streamDelete && pendingDeletes.length > 0) {
                await flushDeletes(pendingDeletes.splice(0));
            }
        } catch (error) {
            // Flush any matches collected before the error if streaming deletes.
            if (streamDelete && pendingDeletes.length > 0) {
                await flushDeletes(pendingDeletes.splice(0)).catch(() => {});
            }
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
            if (rearchive) {
                await channel.setArchived(true).catch(() => {});
            }
            active.delete(channel.id);
        }

        channelsScanned += 1;
    };

    try {
        const worker = async () => {
            for (;;) {
                const channel = queue.shift();
                if (channel) {
                    await scanChannel(channel);
                    continue;
                }
                if (discoveryDone) break;
                await sleep(100);
            }
        };

        const workerCount = discoveryPromise
            ? getScanConcurrency()
            : Math.min(getScanConcurrency(), Math.max(1, queue.length));

        await Promise.all([
            ...(discoveryPromise ? [discoveryPromise] : []),
            ...Array.from({ length: workerCount }, worker)
        ]);
    } finally {
        clearInterval(timer);
    }

    stats.channelsScanned = channelsScanned;
    stats.messagesScanned = messagesScanned;

    return found;
}

function groupByChannel(found) {
    const byChannel = new Map();

    for (const entry of found) {
        const channelId = entry.channelId ?? entry.channel?.id;
        if (!channelId) continue;
        const list = byChannel.get(channelId) || [];
        list.push(entry);
        byChannel.set(channelId, list);
    }

    return byChannel;
}

async function deleteFoundMessages(byChannel, report, guild) {
    let deleted = 0;
    let failed = 0;
    let channelIndex = 0;
    let lastReportAt = 0;

    const total = [...byChannel.values()].reduce((sum, entries) => sum + entries.length, 0);

    const reportProgress = async (channelId) => {
        if (!report || Date.now() - lastReportAt < PROGRESS_INTERVAL_MS) return;
        lastReportAt = Date.now();
        await report(
            `Deleting... ${fmt(deleted + failed)}/${fmt(total)} processed (${fmt(deleted)} deleted, ${fmt(failed)} failed), currently in <#${channelId}> (${channelIndex}/${byChannel.size} channels)`
        );
    };

    for (const [channelId, entries] of byChannel) {
        channelIndex += 1;

        const firstChannel = entries[0]?.channel ?? null;
        const channel = firstChannel ?? (await resolveChannelById(guild, channelId));
        if (!channel && !guild?.client?.rest) {
            failed += entries.length;
            continue;
        }

        lastReportAt = Date.now();
        if (report) {
            await report(
                `Deleting ${fmt(entries.length)} message(s) in <#${channelId}> (${channelIndex}/${byChannel.size} channels)...`
            );
        }

        let rearchive = false;
        if (channel?.isThread?.() && channel.archived) {
            try {
                await channel.setArchived(false);
                rearchive = true;
            } catch (error) {
                console.error(`[purge-compromised] Could not un-archive thread ${channelId}:`, error.message);
            }
        }

        try {
            for (let i = 0; i < entries.length; i += SCAN_PAGE_SIZE) {
                const chunk = entries.slice(i, i + SCAN_PAGE_SIZE);
                const res = await deleteMessageBatch(channelId, channel, chunk, guild);
                deleted += res.deleted;
                failed += res.failed;
                await reportProgress(channelId);
            }
        } finally {
            if (rearchive) await channel.setArchived(true).catch(() => {});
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

function buildSearchSeedEntries(hitsByChannel, bounds) {
    const entries = [];
    const seenByChannel = new Map();

    for (const [channelId, messageIds] of hitsByChannel) {
        const seen = new Set();
        for (const messageId of messageIds) {
            if (bounds?.minSnowflake && snowflakeLess(messageId, bounds.minSnowflake)) continue;
            if (bounds?.maxSnowflake && !snowflakeLess(messageId, bounds.maxSnowflake)) continue;
            seen.add(messageId);
            entries.push({
                channelId,
                channel: null,
                messageId,
                createdTimestamp: snowflakeToTimestamp(messageId)
            });
        }
        if (seen.size > 0) seenByChannel.set(channelId, seen);
    }

    return { entries, seenByChannel };
}

function computeTailBounds(bounds, tailSinceMs) {
    const tailMin = timestampToMinSnowflake(tailSinceMs);
    const minSnowflake = bounds?.minSnowflake
        ? snowflakeMax(bounds.minSnowflake, tailMin)
        : tailMin;

    if (bounds?.maxSnowflake && !snowflakeLess(minSnowflake, bounds.maxSnowflake)) {
        return null;
    }

    return {
        afterMs: Math.max(bounds?.afterMs ?? 0, tailSinceMs),
        beforeMs: bounds?.beforeMs ?? null,
        minSnowflake,
        maxSnowflake: bounds?.maxSnowflake ?? null
    };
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
                .setDescription('Ignore Discord search and the rolling index; scan every publicly visible channel (slow)'))
        .addStringOption(option =>
            option.setName('after')
                .setDescription('Skip messages older than this (ISO date, 7d, 12h, timestamp, message ID/link)'))
        .addStringOption(option =>
            option.setName('before')
                .setDescription('Skip messages newer than this (ISO date, 2h, timestamp, message ID/link)'))
        .addBooleanOption(option =>
            option.setName('since_join')
                .setDescription('Only scan messages sent since the user last joined the server')),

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
        const fullScan = interaction.options.getBoolean('full_scan') === true;
        const afterRaw = interaction.options.getString('after');
        const beforeRaw = interaction.options.getString('before');
        const sinceJoin = interaction.options.getBoolean('since_join') === true;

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

        let joinedTimestamp = null;
        if (sinceJoin) {
            const member = guild.members.cache.get(target.id)
                ?? (await guild.members.fetch(target.id).catch(() => null));
            if (member?.joinedTimestamp) {
                joinedTimestamp = member.joinedTimestamp;
            }
        }

        let bounds;
        try {
            bounds = resolveBounds({
                targetId: target.id,
                afterRaw,
                beforeRaw,
                joinedTimestamp
            });
        } catch (error) {
            return safeEdit({ content: error.message });
        }

        const targetLabel = `${target.tag} (\`${target.id}\`)`;
        const notes = [];

        if (sinceJoin && !joinedTimestamp) {
            notes.push('Note: `since_join` was enabled, but the user is no longer in the server so their join timestamp is unavailable.');
        }

        const messageIndex = interaction.client.messageIndex ?? null;
        const signature = buildDryRunSignature({
            guildId: guild.id,
            targetId: target.id,
            fullScan,
            minSnowflake: bounds.minSnowflake,
            maxSnowflake: bounds.maxSnowflake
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
        const report = async (content, { final = false, components = undefined } = {}) => {
            const text = content.length > MAX_REPORT_LENGTH
                ? `${content.slice(0, MAX_REPORT_LENGTH - 15)}\n...[truncated]`
                : content;

            const payload = components !== undefined
                ? { content: text, components }
                : { content: text };

            if (reportMessage) {
                try {
                    await reportMessage.edit(payload);
                    editFailures = 0;
                    return true;
                } catch (error) {
                    editFailures += 1;
                    console.error('[purge-compromised] Failed to edit report message:', error.message);
                    if (editFailures >= 3) reportMessage = null;
                }
            }

            try {
                await interaction.editReply(payload);
                return true;
            } catch (error) {
                console.error('[purge-compromised] Failed to update reply:', error.message);
            }

            if (final) {
                try {
                    await interaction.channel.send({
                        ...payload,
                        allowedMentions: { parse: [] }
                    });
                    return true;
                } catch (error) {
                    console.error('[purge-compromised] Failed to post the final result:', error.message);
                }
            }

            return false;
        };

        // Helper to execute deletion from a cached dry run (+ quick tail scan for newer messages)
        const executeFromCache = async (cached, customReport = report) => {
            dryRunCache.delete(signature);

            const byChannel = cached.byChannel;
            const seenByChannel = new Map();
            for (const [channelId, entries] of byChannel) {
                seenByChannel.set(channelId, new Set(entries.map(getEntryId).filter(Boolean)));
            }

            const deleteRes = await deleteFoundMessages(byChannel, customReport, guild);
            let totalDeleted = deleteRes.deleted;
            let totalFailed = deleteRes.failed;
            const touchedSet = new Set(byChannel.keys());

            // Catch any messages sent after the dry run started, in any channel.
            const tailBounds = computeTailBounds(bounds, cached.startedAt - 5000);
            if (tailBounds) {
                const tailStats = {};
                const tailFound = await collectUserMessages(
                    guild,
                    target.id,
                    customReport,
                    null,
                    tailStats,
                    {
                        bounds: tailBounds,
                        seenByChannel,
                        streamDelete: true,
                        extraIds: [...byChannel.keys(), ...(messageIndex?.getChannelIds(target.id) ?? [])]
                    }
                );
                totalDeleted += tailStats.deleted || 0;
                totalFailed += tailStats.failed || 0;
                for (const entry of tailFound) touchedSet.add(entry.channelId);
            }

            const tail = notes.length > 0 ? ['', ...notes] : [];
            return customReport([
                `Purge complete for ${targetLabel} (reused dry-run results).`,
                `- Deleted: **${fmt(totalDeleted)}**`,
                `- Failed: **${fmt(totalFailed)}**`,
                `- Channels: **${fmt(touchedSet.size)}**`,
                ...tail
            ].join('\n'), { final: true, components: [] });
        };

        pruneDryRunCache();
        if (confirm && dryRunCache.has(signature)) {
            const cached = dryRunCache.get(signature);
            return executeFromCache(cached);
        }

        const scanStartedAt = Date.now();
        let candidateIds = null;
        let fallbackReason = null;
        let searchSeedEntries = [];
        let seenByChannel = null;
        let scanBounds = bounds;
        let extraIds = [];
        let fullWindowIds = null;

        if (fullScan) {
            console.log(`[purge-compromised] Full scan requested for ${target.tag} (${target.id})`);
        } else {
            await safeEdit({
                content: `Searching Discord for messages by ${targetLabel}...`
            });

            const search = await searchUserMessages(guild, interaction.client, target.id, { bounds });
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
                if (search.truncated) {
                    notes.push(`Note: Discord search was capped after ${MAX_SEARCH_WINDOWS} window(s) of ${fmt(SEARCH_MAX_OFFSET + SEARCH_PAGE_SIZE)} results, so some channels may be missing. Consider a full_scan if results look incomplete.`);
                }

                candidateIds = [...candidates];
                extraIds = candidateIds;
                // Search has gaps, so also cover its channels across the whole window
                if (search.incomplete || search.truncated) fullWindowIds = candidateIds;

                const seeded = buildSearchSeedEntries(search.hitsByChannel, bounds);
                searchSeedEntries = seeded.entries;
                seenByChannel = seeded.seenByChannel;

                // Always sweep recent history everywhere, even when search found nothing
                scanBounds = computeTailBounds(bounds, Date.now() - SEARCH_TAIL_LAG_MS);
            }
        }

        const timeframeDesc = bounds.hasUserBounds
            ? ` within requested timeframe`
            : ` (account age floor: <t:${Math.floor(bounds.afterMs / 1000)}:d>)`;

        await safeEdit({
            content: candidateIds
                ? scanBounds
                    ? `Collected ${fmt(searchSeedEntries.length)} search hit(s); checking recent history in all public channels for messages by ${targetLabel}${timeframeDesc}...`
                    : `Collected ${fmt(searchSeedEntries.length)} search hit(s) across ${candidateIds.length} channel(s) for ${targetLabel}...`
                : fullScan
                    ? `Scanning all publicly visible text channels, active and archived threads and forum posts for messages by ${targetLabel}${timeframeDesc}...`
                    : `Discord search failed (${fallbackReason}); scanning all publicly visible text channels, threads and forum posts for messages by ${targetLabel}${timeframeDesc}...`
        });

        let seedDeleted = 0;
        let seedFailed = 0;
        const seedTouchedChannels = new Set();

        // When confirming, immediately delete search-indexed hits before/while scanning the tail.
        if (confirm && searchSeedEntries.length > 0) {
            const seedByChannel = groupByChannel(searchSeedEntries);
            const seedResult = await deleteFoundMessages(seedByChannel, report, guild);
            seedDeleted = seedResult.deleted;
            seedFailed = seedResult.failed;
            for (const channelId of seedByChannel.keys()) seedTouchedChannels.add(channelId);
        }

        const scanStats = {
            deleted: seedDeleted,
            failed: seedFailed,
            channelsTouched: seedTouchedChannels.size,
            failures: []
        };

        const passes = [];
        if (fullWindowIds) passes.push({ ids: fullWindowIds, passBounds: bounds });
        if (scanBounds) passes.push({ ids: null, passBounds: scanBounds });

        let tailFound = [];
        for (const { ids, passBounds } of passes) {
            tailFound = tailFound.concat(await collectUserMessages(
                guild,
                target.id,
                report,
                ids,
                scanStats,
                {
                    bounds: passBounds,
                    seenByChannel,
                    streamDelete: confirm,
                    extraIds
                }
            ));
        }

        const found = [...searchSeedEntries, ...tailFound];
        const byChannel = groupByChannel(found);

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

        if (confirm) {
            const touchedSet = new Set([...seedTouchedChannels]);
            for (const entry of tailFound) touchedSet.add(entry.channelId);

            return report([
                `Purge complete for ${targetLabel}.`,
                `- Deleted: **${fmt(scanStats.deleted)}**`,
                `- Failed: **${fmt(scanStats.failed)}**`,
                `- Channels: **${fmt(touchedSet.size)}**`,
                ...tail
            ].join('\n'), { final: true, components: [] });
        }

        // Cache dry-run results and attach Confirm / Cancel buttons.
        pruneDryRunCache();
        dryRunCache.set(signature, {
            guildId: guild.id,
            targetId: target.id,
            fullScan,
            startedAt: scanStartedAt,
            createdAt: Date.now(),
            byChannel
        });

        const confirmCustomId = `purge_confirm:${interaction.id}`;
        const cancelCustomId = `purge_cancel:${interaction.id}`;
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(confirmCustomId)
                .setLabel(`Confirm & Delete (${fmt(found.length)})`)
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId(cancelCustomId)
                .setLabel('Cancel')
                .setStyle(ButtonStyle.Secondary)
        );

        await report([
            `Found **${fmt(found.length)}** message(s) by ${targetLabel} across ${fmt(byChannel.size)} channel(s):`,
            buildBreakdown(byChannel),
            '',
            'Click **Confirm & Delete** below (valid for 15 minutes) or re-run with `confirm: true`.',
            ...tail
        ].join('\n'), { final: true, components: [row] });

        if (!reportMessage) return;

        const collector = reportMessage.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: 15 * 60 * 1000
        });

        collector.on('collect', async (btnInteraction) => {
            if (btnInteraction.customId !== confirmCustomId && btnInteraction.customId !== cancelCustomId) {
                return;
            }

            if (
                btnInteraction.user.id !== interaction.user.id &&
                !btnInteraction.memberPermissions?.has(PermissionFlagsBits.Administrator)
            ) {
                return btnInteraction.reply({
                    content: 'Only the command invoker or an Administrator can confirm or cancel this purge.',
                    flags: MessageFlags.Ephemeral
                });
            }

            collector.stop('handled');

            if (btnInteraction.customId === cancelCustomId) {
                dryRunCache.delete(signature);
                return btnInteraction.update({
                    content: `Purge cancelled for ${targetLabel}. No messages were deleted.`,
                    components: []
                });
            }

            const cached = dryRunCache.get(signature);
            if (!cached) {
                return btnInteraction.update({
                    content: 'This dry-run result has expired or was already executed. Please re-run `/purge-compromised`.',
                    components: []
                });
            }

            await btnInteraction.update({
                content: `Confirmed by <@${btnInteraction.user.id}>. Deleting ${fmt(found.length)} message(s) by ${targetLabel}...`,
                components: []
            });

            const buttonReport = async (content, { final = false } = {}) => {
                const text = content.length > MAX_REPORT_LENGTH
                    ? `${content.slice(0, MAX_REPORT_LENGTH - 15)}\n...[truncated]`
                    : content;
                try {
                    await btnInteraction.editReply({ content: text, components: [] });
                    return true;
                } catch {
                    return report(text, { final, components: [] });
                }
            };

            await executeFromCache(cached, buttonReport);
        });

        collector.on('end', async (_, reason) => {
            if (reason === 'handled') return;
            await reportMessage.edit({ components: [] }).catch(() => {});
        });
    },

    internals: {
        getAllowedChannelIds,
        resolveTarget,
        parseTimeBound,
        resolveBounds,
        snowflakeToTimestamp,
        timestampToMinSnowflake,
        timestampToMaxSnowflake,
        collectUserMessages,
        searchUserMessages,
        fetchSearchPage,
        extractSearchHits,
        discoverThreads,
        isPubliclyVisible,
        isChannelInBounds,
        groupByChannel,
        deleteChannelMessages,
        deleteFoundMessages
    }
};
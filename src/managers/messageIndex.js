const fs = require('fs');
const path = require('path');

const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_FLUSH_INTERVAL_MS = 30 * 1000;

const getRetentionMs = () => {
    const raw = Number.parseInt(process.env.MESSAGE_INDEX_RETENTION_DAYS, 10);
    const days = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETENTION_DAYS;
    return days * 24 * 60 * 60 * 1000;
};

class MessageIndex {
    constructor(filePath, options = {}) {
        this.filePath = filePath;
        this.retentionMs = options.retentionMs ?? getRetentionMs();
        this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
        this.data = this.load();
        this.dirty = false;
        this.prune();
        this.timer = setInterval(() => this.flush(), this.flushIntervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    load() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (!raw || typeof raw !== 'object' || !raw.byAuthor || typeof raw.byAuthor !== 'object') {
                throw new Error('unexpected index shape');
            }
            return {
                since: raw.since || new Date().toISOString(),
                byAuthor: raw.byAuthor
            };
        } catch (error) {
            if (error.code !== 'ENOENT') {
                const backup = `${this.filePath}.corrupt-${Date.now()}`;
                try {
                    fs.renameSync(this.filePath, backup);
                    console.warn(`[Message Index] Could not read the index file, moved it to ${backup} and started fresh.`);
                } catch {}
            }
            return { since: new Date().toISOString(), byAuthor: {} };
        }
    }

    #touch(authorId, channelId, messageId, timestamp) {
        const channels = (this.data.byAuthor[authorId] ??= {});
        const messages = (channels[channelId] ??= {});
        messages[messageId] = timestamp;
        this.dirty = true;
    }

    record(message) {
        if (!message?.guild || !message.author || message.author.bot || message.webhookId) return;
        const authorId = message.author.id;
        const channelId = message.channel?.id;
        const messageId = message.id;
        if (!authorId || !channelId || !messageId) return;

        this.#touch(authorId, channelId, messageId, message.createdTimestamp || Date.now());
    }

    recordUpdate(message) {
        if (!message?.guild || !message.author || message.author.bot || message.webhookId) return;
        const authorId = message.author.id;
        const channelId = message.channel?.id;
        const messageId = message.id;
        if (!authorId || !channelId || !messageId) return;

        this.#touch(authorId, channelId, messageId, Date.now());
    }

    getChannelIds(userId) {
        const channels = this.data.byAuthor[userId];
        return channels ? Object.keys(channels) : [];
    }

    stats() {
        let channels = 0;
        let messages = 0;
        for (const byChannel of Object.values(this.data.byAuthor)) {
            for (const byMessage of Object.values(byChannel)) {
                channels += 1;
                messages += Object.keys(byMessage).length;
            }
        }
        return {
            authors: Object.keys(this.data.byAuthor).length,
            channels,
            messages
        };
    }

    prune() {
        const cutoff = Date.now() - this.retentionMs;
        let removed = 0;

        for (const [authorId, channels] of Object.entries(this.data.byAuthor)) {
            for (const [channelId, messages] of Object.entries(channels)) {
                for (const [messageId, timestamp] of Object.entries(messages)) {
                    if (timestamp < cutoff) {
                        delete messages[messageId];
                        removed += 1;
                    }
                }
                if (Object.keys(messages).length === 0) delete channels[channelId];
            }
            if (Object.keys(channels).length === 0) delete this.data.byAuthor[authorId];
        }

        if (removed > 0) {
            this.dirty = true;
            const days = Math.max(1, Math.round(this.retentionMs / (24 * 60 * 60 * 1000)));
            console.log(`[Message Index] Pruned ${removed} message(s) older than ${days} day(s).`);
        }

        return removed;
    }

    flush() {
        if (!this.dirty) return;
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            const temp = `${this.filePath}.tmp`;
            fs.writeFileSync(temp, JSON.stringify(this.data));
            fs.renameSync(temp, this.filePath);
            this.dirty = false;
        } catch (error) {
            console.error('[Message Index] Failed to save the message index:', error.message);
        }
    }
}

module.exports = MessageIndex;

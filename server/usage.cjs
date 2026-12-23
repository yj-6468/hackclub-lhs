const { createHash, randomUUID } = require('node:crypto');

const metrics = ['requests', 'inputTokens', 'outputTokens', 'costNanos', 'pricedRequests'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const memberKey = id => createHash('sha256').update(id).digest('hex');
const fields = id => metrics.map(metric => memberKey(id) + ':' + metric);
const CHAT_TTL_SECONDS = 14 * 24 * 60 * 60;
const CHAT_PAGE_SIZE = 20;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function usageDay(timestamp) {
  const parts = Object.fromEntries(dayFormat.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}

function addClaudeUsage(totals, usage) {
  totals.inputTokens += count(usage?.input_tokens) +
    count(usage?.cache_creation_input_tokens) + count(usage?.cache_read_input_tokens);
  totals.outputTokens += count(usage?.output_tokens);
}

// Standard Claude API prices, expressed as integer USD nanodollars per token.
// https://platform.claude.com/docs/en/about-claude/pricing
const rates = new Map([
  ['claude-sonnet-5-6', [2000, 10000, 100]],
  ['claude-sonnet-5-5', [2000, 10000, 100]],
  ['claude-sonnet-5', [2000, 10000, 200]],
  ['claude-sonnet-4-6', [3000, 15000, 300]],
  ['claude-sonnet-4-5', [3000, 15000, 300]],
  ['claude-opus-5-6', [4000, 20000, 200]],
  ['claude-opus-5-5', [4000, 20000, 200]]
]);

function estimateCostNanos(model, usage) {
  if (!Number.isSafeInteger(usage?.input_tokens) || !Number.isSafeInteger(usage?.output_tokens)) return null;
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const hourWrites = Math.min(cacheWrite, count(usage.cache_creation?.ephemeral_1h_input_tokens));
  const modelRates = model === 'claude-haiku-5-5'
    ? input + cacheRead + cacheWrite > 100000 ? [500, 2500, 50] : [100, 500, 10]
    : rates.get(model?.replace(/-\d{8}$/, ''));
  if (!modelRates) return null;
  const [inputRate, outputRate, readRate] = modelRates;
  return input * inputRate + count(usage.output_tokens) * outputRate + cacheRead * readRate +
    (cacheWrite - hourWrites) * inputRate * 1.25 + hourWrites * inputRate * 2 +
    count(usage.server_tool_use?.web_search_requests) * 10_000_000;
}

function createUsageStore(env, fetchImpl = fetch) {
  const upstashUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const [url, token] = upstashUrl && upstashToken
    ? [upstashUrl, upstashToken]
    : [env.KV_REST_API_URL?.trim(), env.KV_REST_API_TOKEN?.trim()];
  if (!token || !url) return null;
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.upstash.io') ||
      endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) return null;
  const key = 'hackclub-lhs:usage:v1:' + (env.VERCEL_ENV || 'development');

  async function command(path, body) {
    const response = await fetchImpl(endpoint.origin + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(3500)
    });
    if (!response.ok) throw new Error('Usage store request failed.');
    return response.json();
  }

  async function transact(commands) {
    const result = await command('/multi-exec', commands);
    if (!Array.isArray(result) || result.length !== commands.length ||
        result.some(entry => !entry || !Object.hasOwn(entry, 'result'))) {
      throw new Error('Usage store transaction failed.');
    }
  }

  return {
    async createSession(sessionKey) {
      const response = await command('/', ['SET', key + ':session:' + sessionKey, '1', 'EX', 43200]);
      if (response.result !== 'OK') throw new Error('Session creation failed.');
    },
    async hasSession(sessionKey) {
      const response = await command('/', ['EXISTS', key + ':session:' + sessionKey]);
      return response.result === 1;
    },
    async revokeSession(sessionKey) {
      const response = await command('/', ['DEL', key + ':session:' + sessionKey]);
      if (response.error) throw new Error('Session removal failed.');
    },
    async record(id, totals, timestamp, chat) {
      const dayKey = key + ':day:' + usageDay(timestamp);
      const commands = [['HSETNX', key, 'since', timestamp]];
      for (const bucket of [key, dayKey]) {
        fields(id).forEach((field, index) => commands.push(['HINCRBY', bucket, field, totals[metrics[index]]]));
      }
      if (chat) {
        const chatIndex = key + ':chat-index:' + memberKey(id) + ':' + usageDay(timestamp);
        const entryKey = key + ':chat:' + (chat.turnId || randomUUID());
        commands.push(
          ['SET', entryKey, JSON.stringify({ timestamp, ...chat }), 'EX', CHAT_TTL_SECONDS],
          ['ZADD', chatIndex, Date.parse(timestamp), entryKey],
          ['ZREMRANGEBYSCORE', chatIndex, '-inf', Date.parse(timestamp) - CHAT_TTL_SECONDS * 1000],
          ['EXPIRE', chatIndex, CHAT_TTL_SECONDS]
        );
      }
      await transact(commands);
    },
    async read(ids, date) {
      const bucket = date ? key + ':day:' + date : key;
      const fieldNames = ids.flatMap(fields);
      const { result } = await command('/', ['HMGET', bucket, 'since', ...fieldNames]);
      if (!Array.isArray(result) || result.length !== 1 + fieldNames.length) {
        throw new Error('Usage counters could not be read.');
      }
      return {
        since: result[0],
        users: ids.map((id, index) => {
          const offset = 1 + index * metrics.length;
          return {
            id,
            requests: count(Number(result[offset])),
            inputTokens: count(Number(result[offset + 1])),
            outputTokens: count(Number(result[offset + 2])),
            costNanos: count(Number(result[offset + 3])),
            pricedRequests: count(Number(result[offset + 4]))
          };
        })
      };
    },
    async deleteAllChats(id) {
      // Read only this member's index keys, never the contents or usage counters.
      const prefix = key + ':chat-index:' + memberKey(id) + ':';
      const today = Date.parse(usageDay(Date.now()));
      const batch = 100;
      // Include an extra Eastern calendar day for daylight-saving transitions.
      let indexes = Array.from({ length: 16 }, (_, i) =>
        prefix + new Date(today - i * 86400000).toISOString().slice(0, 10));
      while (indexes.length) {
        const pages = await command('/pipeline', indexes.map(index => ['ZRANGE', index, 0, batch - 1]));
        if (pages.length !== indexes.length) throw new Error('Incomplete chat index.');
        const commands = [];
        const more = [];
        pages.forEach(({ result }, i) => {
          if (!Array.isArray(result) || result.some(entry => !entry.startsWith(key + ':chat:'))) {
            throw new Error('Invalid chat index.');
          }
          if (result.length) commands.push(['ZREM', indexes[i], ...result], ['DEL', ...result]);
          if (result.length === batch) more.push(indexes[i]);
        });
        if (commands.length) await transact(commands);
        indexes = more;
      }
    },
    async renameThread(id, threadId, title) {
      // Resolve the newest turn through the authenticated member's own index.
      let offset = 0;
      do {
        const page = await this.readChats(id, '', offset);
        const turn = page.entries.find(entry => (entry.threadId || entry.turnId) === threadId);
        if (turn) {
          const entryKey = key + ':chat:' + turn.turnId;
          // Never recreate a deleted turn or restart its 14-day retention period.
          const response = await command('/', ['SET', entryKey, JSON.stringify({ ...turn, title }), 'XX', 'KEEPTTL']);
          if (response.error) throw new Error('Could not save chat title.');
          return response.result === 'OK';
        }
        offset = page.next;
      } while (offset !== null);
      return false;
    },
    async deleteThread(id, threadId) {
      // Only derive deletion keys from this member's index, including older single-turn chats.
      const commands = [];
      let offset = 0;
      do {
        const page = await this.readChats(id, '', offset);
        for (const turn of page.entries) {
          if ((turn.threadId || turn.turnId) !== threadId) continue;
          const index = key + ':chat-index:' + memberKey(id) + ':' + usageDay(turn.timestamp);
          const entry = key + ':chat:' + turn.turnId;
          commands.push(['ZREM', index, entry], ['DEL', entry]);
        }
        offset = page.next;
      } while (offset !== null);
      if (commands.length) await transact(commands);
    },
    async readChats(id, date, offset) {
      const prefix = key + ':chat-index:' + memberKey(id) + ':';
      let keys;
      if (date) {
        ({ result: keys } = await command('/', ['ZREVRANGE', prefix + date, offset, offset + CHAT_PAGE_SIZE]));
      } else {
        // A rolling 14-day window can touch 15 Eastern calendar dates.
        const today = Date.parse(usageDay(Date.now()));
        const commands = Array.from({ length: 15 }, (_, index) => {
          const day = new Date(today - index * 86400000).toISOString().slice(0, 10);
          return ['ZREVRANGE', prefix + day, 0, offset + CHAT_PAGE_SIZE];
        });
        const days = await command('/pipeline', commands);
        if (days.some(day => !Array.isArray(day.result))) throw new Error('Chat history could not be read.');
        keys = days.flatMap(day => day.result).slice(offset, offset + CHAT_PAGE_SIZE + 1);
      }
      if (!Array.isArray(keys)) throw new Error('Chat history could not be read.');
      const page = keys.slice(0, CHAT_PAGE_SIZE);
      if (!page.length) return { entries: [], next: null };
      const { result } = await command('/', ['MGET', ...page]);
      if (!Array.isArray(result)) throw new Error('Chat history could not be read.');
      const entries = [];
      let bytes = 0;
      let consumed = 0;
      for (const value of result) {
        if (typeof value === 'string') {
          bytes += Buffer.byteLength(value);
          if (entries.length && bytes > 4_000_000) break;
          const entry = JSON.parse(value);
          if (!date) entry.turnId = page[consumed].slice((key + ':chat:').length);
          entries.push(entry);
        }
        consumed++;
      }
      return { entries, next: keys.length > consumed ? offset + consumed : null };
    }
  };
}

module.exports = { createUsageStore, addClaudeUsage, estimateCostNanos, usageDay };

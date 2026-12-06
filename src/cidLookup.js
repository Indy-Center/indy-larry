const LOOKUP_TIMEOUT_MS = 1_000;
const FOUND_TTL_MS = 60 * 60_000;
const MISS_TTL_MS = 10 * 60_000;

function workerLookup({ workerUrl, secret, fetch = globalThis.fetch, log = console, timeoutMs = LOOKUP_TIMEOUT_MS, now = Date.now }, { ask, answer, pattern, label }) {
  const url = `${workerUrl.replace(/\/+$/, '')}/bot/cid`;
  const found = new Map();
  const missed = new Map();

  return async (key) => {
    const known = found.get(key);
    if (known && known.until > now()) return known.value;
    if (missed.has(key) && missed.get(key) > now()) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ [ask]: key }),
        signal: controller.signal,
      });
      if (!res.ok) {
        log.error(`${label} lookup for ${key} failed: the Worker answered ${res.status}.`);
        return null;
      }
      const value = (await res.json())[answer];
      if (typeof value === 'string' && pattern.test(value)) {
        found.set(key, { value, until: now() + FOUND_TTL_MS });
        return value;
      }
      missed.set(key, now() + MISS_TTL_MS);
      return null;
    } catch (err) {
      log.error(`${label} lookup for ${key} failed: ${err?.message ?? err}.`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

function cidLookup(options) {
  return workerLookup(options, { ask: 'discordId', answer: 'cid', pattern: /^\d{1,10}$/, label: 'CID' });
}

function discordLookup(options) {
  return workerLookup(options, { ask: 'cid', answer: 'discordId', pattern: /^\d{17,20}$/, label: 'Discord ID' });
}

module.exports = { cidLookup, discordLookup };

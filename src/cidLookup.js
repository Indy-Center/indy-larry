const LOOKUP_TIMEOUT_MS = 2_000;
const MISS_TTL_MS = 10 * 60_000;

function cidLookup({ workerUrl, secret, fetch = globalThis.fetch, log = console, timeoutMs = LOOKUP_TIMEOUT_MS, now = Date.now }) {
  const url = `${workerUrl.replace(/\/+$/, '')}/bot/cid`;
  const found = new Map();
  const missed = new Map();

  return async (discordId) => {
    if (found.has(discordId)) return found.get(discordId);
    if (missed.has(discordId) && missed.get(discordId) > now()) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ discordId }),
        signal: controller.signal,
      });
      if (!res.ok) {
        log.error(`CID lookup for ${discordId} failed: the Worker answered ${res.status}.`);
        return null;
      }
      const { cid } = await res.json();
      if (typeof cid === 'string' && /^\d{1,10}$/.test(cid)) {
        found.set(discordId, cid);
        return cid;
      }
      missed.set(discordId, now() + MISS_TTL_MS);
      return null;
    } catch (err) {
      log.error(`CID lookup for ${discordId} failed: ${err?.message ?? err}.`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { cidLookup };
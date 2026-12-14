// fetch with a time limit for the requests the bot makes while polling. Without one, a request that never answers
// holds up the refresh it's in, and every later refresh is skipped while it waits, so the status board freezes.

const TIMEOUT_MS = 15_000;

/**
 * Like fetch, but gives up after `timeoutMs`, counting the time to read the body too. The body is read here, so the
 * result has `ok`, `status` and a `json()` like a Response. A timeout is logged with console.error (so it's reported
 * in ENV_ERROR_CHANNEL_ID) and thrown, so the caller handles it like any other failed request.
 */
async function timedFetch(url, init = {}, { timeoutMs = TIMEOUT_MS, fetchImpl = globalThis.fetch, log = console.error } = {}) {
  const controller = new AbortController();
  // A plain timer, cleared when done, rather than AbortSignal.timeout(), which can't be cancelled.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, headers: res.headers, json: () => JSON.parse(text) };
  } catch (err) {
    if (!controller.signal.aborted) throw err;
    const where = String(url).split('?')[0];
    const timeout = new Error(`Request timed out after ${timeoutMs / 1000}s: ${where}`);
    log(`[${new Date().toISOString()}] ${timeout.message}`);
    throw timeout;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { timedFetch, TIMEOUT_MS };

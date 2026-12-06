// Tells larry's Worker what it can't see itself: a member joining the Discord server, so the role
// sync gives them their roles straight away (README, Role sync), and the position groups' list.
// POST <WORKER_URL>/bot/events with Authorization: Bearer <BOT_EVENTS_SECRET>.

// No answer by then and the send is given up on.
const SEND_TIMEOUT_MS = 10_000;

/**
 * Posts one event to the Worker's /bot/events. Never throws: resolves null once the Worker takes it,
 * else why not (network error, non-2xx, or no answer within the time limit), for the caller to log.
 */
async function postBotEvent(event, { workerUrl, secret, fetch = globalThis.fetch, timeoutMs = SEND_TIMEOUT_MS }) {
  const url = `${workerUrl.replace(/\/+$/, '')}/bot/events`;
  // A plain timer, not AbortSignal.timeout(): that one doesn't hold the event loop open, so a
  // process with nothing else running (a test, on Node 22) could exit before it fires.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: controller.signal,
    });
    return res.ok ? null : `the Worker answered ${res.status}`;
  } catch (err) {
    return String(err?.message ?? err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A guildMemberAdd handler that sends { type: 'sync-member', discordId } to the Worker. A send that
 * fails (network error, non-2xx, or no answer within the time limit) is logged and dropped: the
 * Worker's cron catches the member within 15 minutes. Never throws; resolves true once sent.
 */
function memberJoinHandler({ log = console, ...worker }) {
  return async (member) => {
    const failure = await postBotEvent({ type: 'sync-member', discordId: member.id }, worker);
    if (!failure) return true;
    log.error(`Join sync for ${member.id} not sent: ${failure}; the next role sync run catches them.`);
    return false;
  };
}

module.exports = { memberJoinHandler, postBotEvent };

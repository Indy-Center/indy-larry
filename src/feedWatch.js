// What the position groups do while the vNAS controller feed can't be read. A failed read is a fetch that
// throws, times out or answers anything but 200 or 304 (a 304 is a success: feedReader returns normally).
// Tags stay as they are; after 5 minutes of failed reads the Worker is told once (`position-feed` `down`),
// after 15 it is sent an empty session list once (every tag comes off), and the first good read after a
// `down` sends `up`, as does the first good read after the bot starts (an outage may have outlasted a restart). Any success starts the count again.

const { postBotEvent } = require('./botEvents');

const DOWN_AFTER_MS = 5 * 60_000;
const CLEAR_AFTER_MS = 15 * 60_000;

/**
 * @param {object} o
 * @param {(status: 'down' | 'up') => Promise<boolean>} o.notify  sends the `position-feed` event; true once the Worker has it
 * @param {() => Promise<boolean>} o.clearSessions  sends the empty list (through the one session poster); true once the Worker has it
 * @param {() => number} [o.now]
 */
function feedWatch({ notify, clearSessions, now = Date.now }) {
  let failingSince = null; // when the current run of failed reads began
  let down = false; // `down` is with the Worker
  // `up` is owed from start: a restart mid-outage leaves an alert standing that this process never saw
  // (`up` does nothing at the Worker when no alert stands). A `down` sent owes it again.
  let upOwed = true;
  let cleared = false; // the empty list is with the Worker

  return {
    /** A failed read. A step that doesn't get through is tried again on the next failed read. */
    async failure() {
      failingSince ??= now();
      const failedFor = now() - failingSince;
      if (failedFor >= DOWN_AFTER_MS && !down) {
        down = await notify('down');
        if (down) upOwed = true;
      }
      if (failedFor >= CLEAR_AFTER_MS && !cleared) cleared = await clearSessions();
    },
    /** A good read (a 304 too). After a `down`, `up` is sent first; if it doesn't get through it is sent on the next good read. */
    async success() {
      failingSince = null;
      cleared = false;
      if (upOwed && (await notify('up'))) {
        upOwed = false;
        down = false;
      }
    },
  };
}

/** `read` (a feedReader) with each outcome reported to `watch`. The read's own result or error comes through unchanged. */
function watchedFeed(read, watch) {
  return async () => {
    let feed;
    try {
      feed = await read();
    } catch (err) {
      await watch.failure();
      throw err;
    }
    await watch.success();
    return feed;
  };
}

/** The `notify` for a Worker: posts `{ type: 'position-feed', status }`, logging a post that fails. Never throws. */
function feedNotifier({ workerUrl, secret, fetch, log = console, timeoutMs }) {
  return async (status) => {
    const failure = await postBotEvent({ type: 'position-feed', status }, { workerUrl, secret, fetch, timeoutMs });
    if (failure) log.error(`Feed ${status} not sent: ${failure}; sent again on the next poll.`);
    return !failure;
  };
}

module.exports = { feedWatch, watchedFeed, feedNotifier, DOWN_AFTER_MS, CLEAR_AFTER_MS };

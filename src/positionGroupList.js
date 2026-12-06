// The TeamSpeak position groups' list: works out the groups with the rule in positionGroups.js and
// posts { type: 'position-group-list', tags } to larry's Worker, which has teamspeak-bot make the
// groups match. The bot does it on start and daily; the "Position groups" GitHub Action runs
// scripts/post-position-groups.js, which does it once.

const { positionGroups, HOME_ARTCC_ID } = require('./positionGroups');
const { postBotEvent } = require('./botEvents');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Works out the position groups once and posts their tags to the Worker. Never throws. A failed vNAS
 * read posts nothing; it and a failed post are logged.
 * @returns {Promise<{ groups: { tags: string[], tagByPositionId: Record<string, string> } | null, sent: boolean }>}
 *   `groups` is the rule's answer (null if vNAS couldn't be read), `sent` whether the Worker took the list.
 */
async function sendPositionGroupList({ homeArtccId = HOME_ARTCC_ID, workerUrl, secret, fetch = globalThis.fetch, log = console, timeoutMs }) {
  let groups;
  try {
    groups = await positionGroups(homeArtccId, fetch, { log: (msg) => log.log(msg) });
  } catch (err) {
    log.error(`Position groups not sent: couldn't read vNAS (${err?.message ?? err}).`);
    return { groups: null, sent: false };
  }
  const failure = await postBotEvent({ type: 'position-group-list', tags: groups.tags }, { workerUrl, secret, fetch, timeoutMs });
  if (failure) log.error(`Position groups not sent: ${failure}.`);
  return { groups, sent: !failure };
}

/**
 * Sends the list now and every 24 hours after, keeping the newest groups vNAS gave: `latest()` is
 * `{ tags, tagByPositionId }`, or null until a run has read vNAS. A failed read keeps the last one.
 * `ready` settles when the first run has finished.
 */
function startPositionGroupList({ setInterval = globalThis.setInterval, clearInterval = globalThis.clearInterval, ...options }) {
  let latest = null;
  const run = async () => {
    const { groups } = await sendPositionGroupList(options);
    if (groups) latest = groups;
  };
  const ready = run();
  const timer = setInterval(run, DAY_MS);
  return { latest: () => latest, ready, stop: () => clearInterval(timer) };
}

module.exports = { sendPositionGroupList, startPositionGroupList, DAY_MS };

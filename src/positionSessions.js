// Who is on which position group now: from each controller feed, every active, non-observer session's
// CID and the tag of its primary position (the rule's tagByPositionId, kept from the daily run in
// positionGroupList.js). The bot posts { type: 'position-sessions', sessions: [{ cid, tag }] } to larry's
// Worker whenever that list changes, and the Worker has teamspeak-bot give each member their group.

const { postBotEvent } = require('./botEvents');

/**
 * The session list for one feed, sorted by CID. A position with no tag gives no entry; a CID with
 * more than one session keeps the first one's tag.
 * @returns {{ cid: number, tag: string }[]}
 */
function positionSessions(feed, tagByPositionId) {
  const byCid = new Map();
  for (const c of feed?.controllers ?? []) {
    if (c.isObserver || !c.isActive) continue;
    const primary = c.positions?.find((p) => p.isPrimary) ?? c.positions?.[0];
    const tag = primary && tagByPositionId[primary.positionId];
    const cid = Number(c.vatsimData?.cid);
    if (!tag || !Number.isInteger(cid) || byCid.has(cid)) continue;
    byCid.set(cid, tag);
  }
  return [...byCid].sort(([a], [b]) => a - b).map(([cid, tag]) => ({ cid, tag }));
}

/**
 * Posts the session list to the Worker when it differs from the last one it took (always, the first
 * time). A post that fails is logged and left unrecorded, so the next call sends it again. Posts go
 * one at a time, in order. Never throws; `post` resolves true once the Worker has the list (or already had it).
 *
 * `post(sessions)` is the one place a list is sent; `update(feed, tagByPositionId)` works the list out
 * of a feed and posts it, and posts nothing while `tagByPositionId` is missing (before the first daily
 * rule run).
 */
function positionSessionPoster({ workerUrl, secret, fetch, log = console, timeoutMs }) {
  let lastPosted = null; // JSON of the last list the Worker took
  let queue = Promise.resolve();

  const send = async (sessions) => {
    const body = JSON.stringify(sessions);
    if (body === lastPosted) return true;
    const failure = await postBotEvent({ type: 'position-sessions', sessions }, { workerUrl, secret, fetch, timeoutMs });
    if (failure) log.error(`Position sessions not sent: ${failure}; sent again on the next poll.`);
    else lastPosted = body;
    return !failure;
  };

  const post = (sessions) => (queue = queue.then(() => send(sessions)));
  const update = (feed, tagByPositionId) => (tagByPositionId ? post(positionSessions(feed, tagByPositionId)) : queue);
  return { post, update };
}

module.exports = { positionSessions, positionSessionPoster };

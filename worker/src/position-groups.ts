import { getUser } from './identity';
import type { RoleSyncEnv } from './role-sync';
import { jobsStore } from './teamspeak-jobs';
import type { TeamSpeakResult } from './teamspeak-shape';

/**
 * The position groups on TeamSpeak: larry's bot sends the list of tags (`position-group-list` on
 * `/bot/events`), larry queues `sync-position-groups` for teamspeak-bot, and teamspeak-bot's
 * `position-groups` result says which server group each tag has. larry keeps that as `{ tag: sgid }` in KV,
 * so the next job can tell teamspeak-bot which groups are position groups (`known`). The bot also sends who
 * is on which tag (`position-sessions`), and larry queues `set-position-group` for each member whose tag changed.
 */

/** `{ tag: sgid }` from the latest `position-groups` result, with no TTL. Written by the results consumer only. */
export const POSITION_GROUPS_KEY = 'position-groups:sgids';

/** Queues `sync-position-groups` for `tags`, replacing one not yet pulled, with every sgid kept as `known`. */
export async function queuePositionGroups(env: RoleSyncEnv, tags: string[]): Promise<void> {
  const kept = (await env.KV.get<Record<string, number>>(POSITION_GROUPS_KEY, 'json')) ?? {};
  await jobsStore(env).enqueueReplacing({ type: 'sync-position-groups', tags: [...tags], known: Object.values(kept) });
}

/** Who holds which position group: the last `position-sessions` list taken, less any CID still to retry. */
export const POSITION_SESSIONS_KEY = 'position-groups:sessions';

/** One member on a tagged position: their CID and the tag of their primary position. */
export type PositionSession = { cid: number; tag: string };

/**
 * A `position-sessions` list from larry's bot: for each CID whose tag differs from the kept list (new,
 * changed or gone), queue `set-position-group` for their linked TeamSpeak identity, with the tag's sgid (null
 * when gone) and every position group's sgid. Only a CID that is settled is kept as the list has it. A tag with
 * no sgid kept yet, and a CID identity couldn't be asked about, keep their last kept entry (none when new); a
 * CID on a tag with no TeamSpeak link is left out. Each differs again on the next list, which tries it again:
 * the group list may have run by then, or the member may have linked.
 */
export async function receivePositionSessions(env: RoleSyncEnv, sessions: PositionSession[]): Promise<void> {
  const before = new Map((await env.KV.get<PositionSession[]>(POSITION_SESSIONS_KEY, 'json'))?.map(({ cid, tag }) => [cid, tag]));
  const kept = new Map(sessions.map(({ cid, tag }) => [cid, tag]));
  const changed = [...new Set([...before.keys(), ...kept.keys()])].filter((cid) => before.get(cid) !== kept.get(cid));
  if (changed.length === 0) return;

  const sgids = (await env.KV.get<Record<string, number>>(POSITION_GROUPS_KEY, 'json')) ?? {};
  const positionGroups = Object.values(sgids);
  /** Leaves `cid` as it was before this list, so the next list finds it changed again. */
  const tryAgain = (cid: number) => {
    const last = before.get(cid);
    if (last === undefined) kept.delete(cid);
    else kept.set(cid, last);
  };
  for (const cid of changed) {
    const tag = kept.get(cid);
    if (tag !== undefined && !Object.hasOwn(sgids, tag)) {
      console.log(`Position groups: no server group kept for ${tag} yet, so CID ${cid} is tried again on the next list`);
      tryAgain(cid);
      continue;
    }
    let uid: string | null;
    try {
      uid = (await getUser(env, cid))?.teamspeakUid ?? null;
    } catch (error) {
      console.warn(`Position groups: couldn't look up CID ${cid} in identity, so it is tried again on the next list: ${String(error)}`);
      tryAgain(cid);
      continue;
    }
    if (!uid) {
      // No link: nothing to give or take. Left out while on a tag, so a member who links gets it on the next list.
      kept.delete(cid);
      continue;
    }
    await jobsStore(env).enqueue({ type: 'set-position-group', uid, sgid: tag === undefined ? null : sgids[tag]!, positionGroups });
  }

  const list = [...kept].map(([cid, tag]) => ({ cid, tag })).sort((a, b) => a.cid - b.cid);
  await env.KV.put(POSITION_SESSIONS_KEY, JSON.stringify(list));
}

/** A `position-groups` result: keep each tag's sgid, in place of the last map. */
export async function receivePositionGroups(env: RoleSyncEnv, result: Extract<TeamSpeakResult, { type: 'position-groups' }>): Promise<void> {
  const sgids = Object.fromEntries(result.groups.map(({ tag, sgid }) => [tag, sgid]));
  await env.KV.put(POSITION_GROUPS_KEY, JSON.stringify(sgids));
  console.log(`TeamSpeak job ${result.jobId}: ${result.groups.length} position groups kept`);
}

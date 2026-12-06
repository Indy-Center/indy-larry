import type { RoleSyncEnv } from './role-sync';
import { jobsStore } from './teamspeak-jobs';
import type { TeamSpeakResult } from './teamspeak-shape';

/**
 * The position groups on TeamSpeak: larry's bot sends the list of tags (`position-group-list` on
 * `/bot/events`), larry queues `sync-position-groups` for teamspeak-bot, and teamspeak-bot's
 * `position-groups` result says which server group each tag has. larry keeps that as `{ tag: sgid }` in KV,
 * so the next job can tell teamspeak-bot which groups are position groups (`known`).
 */

/** `{ tag: sgid }` from the latest `position-groups` result, with no TTL. Written by the results consumer only. */
export const POSITION_GROUPS_KEY = 'position-groups:sgids';

/** Queues `sync-position-groups` for `tags`, replacing one not yet pulled, with every sgid kept as `known`. */
export async function queuePositionGroups(env: RoleSyncEnv, tags: string[]): Promise<void> {
  const kept = (await env.KV.get<Record<string, number>>(POSITION_GROUPS_KEY, 'json')) ?? {};
  await jobsStore(env).enqueueReplacing({ type: 'sync-position-groups', tags: [...tags], known: Object.values(kept) });
}

/** A `position-groups` result: keep each tag's sgid, in place of the last map. */
export async function receivePositionGroups(env: RoleSyncEnv, result: Extract<TeamSpeakResult, { type: 'position-groups' }>): Promise<void> {
  const sgids = Object.fromEntries(result.groups.map(({ tag, sgid }) => [tag, sgid]));
  await env.KV.put(POSITION_GROUPS_KEY, JSON.stringify(sgids));
  console.log(`TeamSpeak job ${result.jobId}: ${result.groups.length} position groups kept`);
}

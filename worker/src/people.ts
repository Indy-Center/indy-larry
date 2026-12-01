import type { ChannelSend, DirectEnqueue, DirectEnqueueResult } from './client/api';
import { discordPlatform, type DiscordRef } from './platforms/discord';
import { memberLookups, type RoleSyncEnv } from './role-sync';
import { checkMessage, enqueue, prepare } from './send';

/** People named by CID in a call: the CID check, the Discord account each has, and the methods that take them. */

/** Whether a caller's value is a CID as callers send them: a digit string. */
export function isCid(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}$/.test(value);
}

/**
 * The Discord account to use for a CID, by the role sync's rule (discordIdFor), or null when they have none.
 * Throws when identity or VATUSA can't be asked.
 */
export function accountFor(env: RoleSyncEnv, cid: number): Promise<DiscordRef | null> {
  return discordPlatform.findAccount(env, cid, memberLookups(env, cid));
}

/**
 * A channel message as send.ts takes it, with its `mentionCids` (if given) turned into mentions: each placed
 * account on a line before the content, and nothing else allowed to ping. The whole request is checked before
 * anyone is looked up; send.ts checks the length again with the mentions in.
 */
export async function withMentions(env: RoleSyncEnv, request: ChannelSend): Promise<ChannelSend> {
  if (request?.mentionCids === undefined) return request;
  const { mentionCids, ...message } = request;
  if (message.allowedMentions != null) throw new Error('Give mentionCids or allowedMentions, not both');
  if (!Array.isArray(mentionCids) || !mentionCids.every(isCid)) throw new Error('mentionCids must be a list of CIDs, as digit strings');
  prepare(env, 'channel', message);

  // A set, since the per-user lookups can place two CIDs on one account.
  const users = new Set<string>();
  for (const cid of new Set(mentionCids.map(Number))) {
    const account = await accountFor(env, cid);
    if (account) users.add(account.id);
  }
  const mentions = [...users].map((id) => `<@${id}>`).join(' ');
  return {
    ...message,
    content: [mentions, message.content].filter(Boolean).join('\n'),
    allowedMentions: { parse: [], users: [...users] },
  };
}

/** RPC: check and queue a DM to a userId, or to the account of a CID. The whole request is checked before anyone is looked up. */
export async function enqueueDirect(env: RoleSyncEnv, request: DirectEnqueue): Promise<DirectEnqueueResult> {
  if (!request || typeof request !== 'object') throw new Error('Expected a message object');
  const { userId, cid, ...message } = request;
  if ((userId === undefined) === (cid === undefined)) throw new Error('Give a userId or a cid');
  if (userId !== undefined) {
    await enqueue(env, 'direct', { ...message, userId });
    return 'queued';
  }
  if (!isCid(cid)) throw new Error(`"${cid}" isn't a CID`);
  checkMessage(message);
  const account = await accountFor(env, Number(cid));
  if (!account) return 'no-account';
  await enqueue(env, 'direct', { ...message, userId: account.id });
  return 'queued';
}

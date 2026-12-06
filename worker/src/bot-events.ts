import { SNOWFLAKE } from './discord';
import { readJson, status } from './http';
import { queuePositionGroups } from './position-groups';
import type { RoleSyncEnv, RoleSyncMessage } from './role-sync';

/**
 * `POST /bot/events` (routes.ts), behind BOT_EVENTS_SECRET: larry's bot on the VPS sends Discord gateway
 * events here. A new gateway event becomes a new type here, not a new route.
 */

export type BotEventsEnv = RoleSyncEnv & {
  /** larry's bot's shared secret, from the ENV_BOT_EVENTS_SECRET setting. Unset refuses every call. */
  BOT_EVENTS_SECRET?: string;
};

/**
 * What larry's bot may send: a member joined the server, so sync them now; or the position groups' tags, in
 * order (daily, and from the Action), for teamspeak-bot to make on TeamSpeak.
 */
type BotEvent = { type: 'sync-member'; discordId: string } | { type: 'position-group-list'; tags: string[] };

/** Queues a known event's job (`sync-member` on `role-sync`, `sync-position-groups` for teamspeak-bot) → `202`. */
export async function botEvent(request: Request, env: BotEventsEnv): Promise<Response> {
  const event = readEvent(await readJson(request));
  if (!event) return status(400);
  if (event.type === 'position-group-list') {
    await queuePositionGroups(env, event.tags);
    return status(202);
  }
  const job: RoleSyncMessage = { type: 'sync-member', discordId: event.discordId };
  await env.ROLE_SYNC_QUEUE.send(job);
  return status(202);
}

/** The body as a known event, or null for anything else. */
function readEvent(body: unknown): BotEvent | null {
  if (!body || typeof body !== 'object') return null;
  const { type, discordId, tags } = body as Record<string, unknown>;
  if (type === 'sync-member' && typeof discordId === 'string' && SNOWFLAKE.test(discordId)) return { type, discordId };
  if (type === 'position-group-list' && isTagList(tags)) return { type, tags };
  return null;
}

/** At least one tag, each a string that isn't blank, none twice. */
function isTagList(tags: unknown): tags is string[] {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  if (!tags.every((tag) => typeof tag === 'string' && tag.trim() !== '')) return false;
  return new Set(tags).size === tags.length;
}

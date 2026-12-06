import { SNOWFLAKE } from './discord';
import { ALERT_CHANNEL, clearAlert, postOnce } from './alerts';
import { readJson, status } from './http';
import { sendNow } from './send';
import { queuePositionGroups, receivePositionSessions, type PositionSession } from './position-groups';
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
 * order (daily, and from the Action), for teamspeak-bot to make on TeamSpeak; or who is on which tag now
 * (each feed that changes it), so each member holds their position's group.
 */
type BotEvent =
  | { type: 'sync-member'; discordId: string }
  | { type: 'position-group-list'; tags: string[] }
  | { type: 'position-sessions'; sessions: PositionSession[] }
  | { type: 'position-feed'; status: 'down' | 'up' };

const FEED_DOWN_KEY = 'position-groups:feed-down';
const FEED_DOWN_TEXT = 'The vNAS controller feed has been unreadable for 5 minutes. Position groups are frozen and come off TeamSpeak at 15.';
const FEED_UP_TEXT = 'The vNAS controller feed is back.';

/** `down`: tell the tech channel once. `up`: say it is back, only if the `down` alert was posted, and forget that alert. */
async function receivePositionFeed(env: BotEventsEnv, feedStatus: 'down' | 'up'): Promise<void> {
  if (feedStatus === 'down') return postOnce(env, FEED_DOWN_KEY, FEED_DOWN_TEXT);
  if (!(await env.KV.get(FEED_DOWN_KEY))) return;
  // Send first: if it throws, the alert stays and the bot's retry of `up` still finds it.
  await sendNow(env, 'channel', { channel: ALERT_CHANNEL, content: FEED_UP_TEXT, allowedMentions: { parse: [] } });
  await clearAlert(env, FEED_DOWN_KEY);
}

/**
 * Queues a known event's jobs (`sync-member` on `role-sync`; `sync-position-groups` and `set-position-group`
 * for teamspeak-bot) → `202`.
 */
export async function botEvent(request: Request, env: BotEventsEnv): Promise<Response> {
  const event = readEvent(await readJson(request));
  if (!event) return status(400);
  if (event.type === 'position-group-list') {
    await queuePositionGroups(env, event.tags);
    return status(202);
  }
  if (event.type === 'position-sessions') {
    await receivePositionSessions(env, event.sessions);
    return status(202);
  }
  if (event.type === 'position-feed') {
    await receivePositionFeed(env, event.status);
    return status(202);
  }
  const job: RoleSyncMessage = { type: 'sync-member', discordId: event.discordId };
  await env.ROLE_SYNC_QUEUE.send(job);
  return status(202);
}

/** The body as a known event, or null for anything else. */
function readEvent(body: unknown): BotEvent | null {
  if (!body || typeof body !== 'object') return null;
  const { type, discordId, tags, sessions, status: feedStatus } = body as Record<string, unknown>;
  if (type === 'position-feed' && (feedStatus === 'down' || feedStatus === 'up')) return { type, status: feedStatus };
  if (type === 'sync-member' && typeof discordId === 'string' && SNOWFLAKE.test(discordId)) return { type, discordId };
  if (type === 'position-group-list' && isTagList(tags)) return { type, tags };
  if (type === 'position-sessions' && isSessionList(sessions)) return { type, sessions: sessions.map(({ cid, tag }) => ({ cid, tag })) };
  return null;
}

/** A list, maybe empty, of `{ cid, tag }`: each CID a whole number and there once, each tag a string that isn't blank. */
function isSessionList(sessions: unknown): sessions is PositionSession[] {
  if (!Array.isArray(sessions)) return false;
  const valid = sessions.every((session) => {
    if (!session || typeof session !== 'object') return false;
    const { cid, tag } = session as Record<string, unknown>;
    return Number.isSafeInteger(cid) && typeof tag === 'string' && tag.trim() !== '';
  });
  return valid && new Set(sessions.map(({ cid }) => cid)).size === sessions.length;
}

/** At least one tag, each a string that isn't blank, none twice. */
function isTagList(tags: unknown): tags is string[] {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  if (!tags.every((tag) => typeof tag === 'string' && tag.trim() !== '')) return false;
  return new Set(tags).size === tags.length;
}

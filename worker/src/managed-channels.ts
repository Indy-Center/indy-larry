import { parseChannels } from './channels';
import type { ChannelIdSend } from './client/api';
import { discord, guildId, MAX_NAME_LENGTH, SNOWFLAKE, type GuildEnv } from './discord';
import { checkMessage, type Job } from './send';

/**
 * Channels Larry looks after: private text channels under a category named in CHANNEL_CATEGORIES.
 * The group sync finds or creates them (placeChannel()); sendToChannel()/enqueueToChannel() post to one by ID.
 * It knows nothing about what a channel is for.
 *
 * The bot needs Manage Channels. A caller can only reach categories in the setting, so this isn't a
 * way to create or post in channels anywhere else on the server.
 */

export const GUILD_TEXT = 0;
const VIEW_CHANNEL = 1n << 10n;
// What the roles a channel is visible to can do in one Larry creates.
const MEMBER_PERMISSIONS =
  VIEW_CHANNEL |
  (1n << 11n) | // Send Messages
  (1n << 16n) | // Read Message History
  (1n << 14n) | // Embed Links
  (1n << 15n) | // Attach Files
  (1n << 6n); // Add Reactions

export type DiscordChannel = { id: string; name: string; type: number; parent_id?: string | null; guild_id?: string };

/** A channel name the way Discord stores it: lowercase, accents dropped, anything else a hyphen. */
export function channelName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME_LENGTH);
}

/** CHANNEL_CATEGORIES, "training:111, events:222", as name -> category ID. Same format as SEND_CHANNELS. */
export function categories(env: Pick<GuildEnv, 'CHANNEL_CATEGORIES'>): Map<string, string> {
  return parseChannels(env.CHANNEL_CATEGORIES);
}

/** The server's channels as read once, and who Larry is there. A channel placeChannel() creates is added to `channels`. */
export type ChannelPlace = { token: string; guild: string; me: string; channels: DiscordChannel[] };

/** A private text channel to find or create. `name` is already a channelName(). */
export type WantedChannel = { categoryId: string; id?: string | null; name: string; rename?: boolean; visibleTo: string[] };

export type PlacedChannel = { channelId: string | null; channelName: string; outcome: 'found' | 'renamed' | 'created' | 'would-create'; renamedFrom?: string };

/**
 * Find a channel by ID, then by name under its category, else create it there, visible only to
 * `visibleTo` and Larry. A found channel keeps its permissions; one found by ID is renamed when `rename`
 * and its name has drifted. `dryRun` changes nothing; `mayCreate: false` reports `would-create` instead
 * of creating. Throws when two channels in the category share the name, or Discord refuses.
 */
export async function placeChannel(place: ChannelPlace, wanted: WantedChannel, { dryRun, mayCreate = true }: { dryRun: boolean; mayCreate?: boolean }): Promise<PlacedChannel> {
  const { token, guild, channels } = place;
  const { categoryId, name } = wanted;
  const inCategory = channels.filter((channel) => channel.type === GUILD_TEXT && channel.parent_id === categoryId);
  const sameName = inCategory.filter((channel) => channel.name === name);
  const byId = wanted.id ? inCategory.find((candidate) => candidate.id === wanted.id) : undefined;
  const channel = byId ?? (sameName.length === 1 ? sameName[0] : undefined);
  if (!channel && sameName.length > 1) throw new Error(`${sameName.length} channels are named "${name}"; give the channel's ID`);

  if (channel) {
    // Found, so its permissions are left as they are: someone set them, and they are not Larry's to change.
    // Only a channel the caller knows by ID can have drifted: one found by name already has it.
    if (!(wanted.rename && channel.name !== name)) return { channelId: channel.id, channelName: channel.name, outcome: 'found' };
    if (!dryRun) await discord(token, 'PATCH', `/channels/${channel.id}`, { name }, 'Channel sync: renamed');
    const renamedFrom = channel.name;
    channel.name = name;
    return { channelId: channel.id, channelName: name, outcome: 'renamed', renamedFrom };
  }
  if (dryRun || !mayCreate) return { channelId: null, channelName: name, outcome: 'would-create' };

  const allow = MEMBER_PERMISSIONS.toString();
  const created = await discord<DiscordChannel>(
    token,
    'POST',
    `/guilds/${guild}/channels`,
    {
      name,
      type: GUILD_TEXT,
      parent_id: categoryId,
      permission_overwrites: [
        { id: guild, type: 0, deny: VIEW_CHANNEL.toString() }, // @everyone
        ...[...new Set(wanted.visibleTo)].map((id) => ({ id, type: 0, allow })),
        { id: place.me, type: 1, allow }, // Larry itself, or it could not post here
      ],
    },
    'Channel sync',
  );
  channels.push(created);
  return { channelId: created.id, channelName: created.name, outcome: 'created' };
}

/**
 * Check a message for a channel named by ID and turn it into a Job. The channel is looked up, so a
 * caller can only reach channels under a category in CHANNEL_CATEGORIES.
 */
export async function prepareChannelIdSend(env: GuildEnv, request: ChannelIdSend): Promise<Job> {
  const guild = guildId(env);
  if (!request || typeof request !== 'object') throw new Error('Expected a message object');
  if (typeof request.channelId !== 'string' || !SNOWFLAKE.test(request.channelId)) throw new Error(`"${request.channelId}" isn't a Discord channel ID`);
  const message = checkMessage(request);
  const allowed = new Set(categories(env).values());

  let channel: DiscordChannel;
  try {
    console.log(`[debug prepareChannelIdSend ${request.channelId}] message ok; asking Discord for the channel`);
    channel = await discord<DiscordChannel>(env.DISCORD_TOKEN, 'GET', `/channels/${request.channelId}`);
    console.log(`[debug prepareChannelIdSend ${request.channelId}] got type ${channel.type}, parent ${channel.parent_id}, guild ${channel.guild_id}`);
  } catch (error) {
    console.log(`[debug prepareChannelIdSend ${request.channelId}] the lookup threw: ${String(error)}`);
    throw new Error(`Larry can't see channel ${request.channelId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (channel.guild_id !== guild || channel.type !== GUILD_TEXT || !channel.parent_id || !allowed.has(channel.parent_id)) {
    throw new Error(`Channel ${request.channelId} isn't one Larry looks after: it is not a text channel under a category in CHANNEL_CATEGORIES`);
  }

  return { target: { channelId: channel.id }, message };
}

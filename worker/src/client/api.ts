import type { APIEmbed } from 'discord-api-types/v10';

/** Discord's `allowed_mentions`, with `parse` as plain strings. */
export type AllowedMentions = {
  /** Kinds of mention in the content that ping. */
  parse?: ('users' | 'roles' | 'everyone')[];
  /**
   * User IDs that may ping (not with `parse: ['users']`).
   * @deprecated Use `mentionCids` on send()/enqueue().
   */
  users?: string[];
  /** Role IDs that may ping (not with `parse: ['roles']`). */
  roles?: string[];
};

/** A button that opens a web address. */
export type LinkButton = {
  /** Up to 80 characters. */
  label: string;
  /** An http(s) address, up to 512 characters. */
  url: string;
};

/** A message to send as Larry. At least one of `content` or `embeds` is required. */
export type Message = {
  /** Up to 2000 characters. Mention a user with `<@userId>`, a role with `<@&roleId>`. */
  content?: string;
  /** Up to 10 embeds, in Discord's embed format. */
  embeds?: APIEmbed[];
  /**
   * Passed to Discord as `allowed_mentions`, unchanged. Leave it out to ping the users mentioned in
   * the content and nobody else; pass e.g. `{ parse: ['users', 'roles'] }` or `{ roles: ['123'] }` to
   * ping more, or `{ parse: [] }` to ping nobody.
   */
  allowedMentions?: AllowedMentions;
  /**
   * Up to 5 buttons under the message, each opening a web address. Larry offers no buttons that do
   * something when pressed. On editMessage()/enqueueEdit(), leave it out to keep the buttons the message
   * has, or pass `[]` to remove them.
   */
  buttons?: LinkButton[];
};

/** A message and the channel it goes to (or is in). */
type ChannelMessage = Message & {
  /**
   * A channel name from Larry's `SEND_CHANNELS` setting, e.g. `'events'`. Names, not IDs, so a channel
   * can move without a change to the caller. Any other name is rejected.
   */
  channel: string;
};

/** A message to a channel. */
export type ChannelSend = ChannelMessage & {
  /**
   * CIDs (digit strings) of the members to ping, instead of `allowedMentions` (not both). Larry puts a
   * mention of each one's Discord account on a line before `content`, and nothing else in the message
   * pings. A CID with no account is left out; `[]` pings nobody. The mentions count towards the content's
   * 2000 characters. Throws, sending nothing, when identity or VATUSA can't be asked about a CID.
   */
  mentionCids?: string[];
};

/**
 * A change to a message Larry posted in a channel from `SEND_CHANNELS`. What is given replaces what the
 * message had; `content` or `embeds` left out stays as it was. An edit pings nobody.
 */
export type ChannelEdit = ChannelMessage & {
  /** The message's ID, as send() returned it. */
  messageId: string;
};

/** A message Larry posted in a channel from `SEND_CHANNELS`, to delete. */
export type MessageRef = {
  /** The channel name it was sent to, as in ChannelSend. */
  channel: string;
  /** The message's ID, as send() returned it. */
  messageId: string;
};

/** A private message to a user. */
export type DirectSend = Message & {
  /**
   * The user's Discord ID. They must share a server with Larry and allow DMs from it.
   * @deprecated Use `cid` on enqueueDirect().
   */
  userId: string;
};

/** A private message to queue, to a user or (by CID) a member. Give one of `userId` and `cid`. */
export type DirectEnqueue =
  | (DirectSend & { cid?: undefined })
  | (Message & {
      /**
       * A member's VATSIM CID, a digit string. Larry messages the Discord account the role sync uses for
       * them: the one they linked, else the one VATUSA holds.
       */
      cid: string;
      userId?: undefined;
    });

/** `'no-account'`: the CID has no Discord account, and nothing was queued. */
export type DirectEnqueueResult = 'queued' | 'no-account';

/** A message to a channel by ID. The channel must sit under a category in Larry's `CHANNEL_CATEGORIES`. */
export type ChannelIdSend = Message & {
  /** A channel ID. */
  channelId: string;
};

/** One role and who should hold it: give one of `members` and `memberCids`. */
export type RoleSync = {
  /** The caller's own name for this entry, echoed back in the result. */
  key: string;
  /** Found by `id` when given and still there, otherwise by exact `name`; created (with no permissions) if neither finds one. */
  id?: string | null;
  name: string;
  /**
   * True: a role found by `id` whose name has drifted from `name` is renamed to it. Leave it out and
   * Larry never renames a role.
   */
  rename?: boolean;
  /**
   * The colour of a role Larry **creates**, as hex (`'#e67e22'` or `'e67e22'`). Not applied to a role
   * that already exists, so a colour chosen in Discord is never overwritten. Leave it out for no colour.
   */
  color?: string;
  /**
   * True: **everyone not listed loses the role**, however they got it. False: Larry only adds, and
   * never takes the role from anyone. Required, because one of those is destructive.
   */
  exclusive: boolean;
} & (
  | {
      /**
       * Discord user IDs who should hold the role. Someone not in the server is reported and can be tried again later.
       * @deprecated Use `memberCids`.
       */
      members: string[];
      memberCids?: undefined;
    }
  | {
      /**
       * CIDs (digit strings) of the members who should hold the role; `[]` means nobody. Each is placed on the
       * Discord account the role sync uses for them: the one they linked, else the one VATUSA holds. The
       * result's `cids` says who couldn't be placed. A CID with no account holds nothing up: with `exclusive`,
       * everyone else still loses the role. While identity or VATUSA can't be asked about any of the entry's
       * CIDs, **the entry removes nobody** in that call.
       */
      memberCids: string[];
      members?: undefined;
    }
);

export type RolesSync = {
  roles: RoleSync[];
  /** Work out and report what would change, and change nothing. */
  dryRun?: boolean;
};

export type RoleSyncResult = {
  key: string;
  /** Null only when a dry run would create it, or the entry failed. */
  roleId: string | null;
  role: 'found' | 'created' | 'would-create';
  /** The name it had before Larry renamed it (or would, in a dry run). */
  renamedFrom?: string;
  /** User IDs given the role (or who would be, in a dry run). */
  added: string[];
  /** User IDs the role was taken from (or would be). Always empty unless `exclusive`. */
  removed: string[];
  /** User IDs of wanted members Discord does not have in the server. */
  notInServer: string[];
  /**
   * Only for an entry with `memberCids`: the CIDs who weren't placed, as the caller gave them, each member
   * once. With `error`, `notInServer` holds only those found before it failed.
   */
  cids?: {
    /** No Discord account: no one to give the role to. */
    noAccount: string[];
    /** Their account isn't in the server; it is in the result's own `notInServer`, as a Discord ID. */
    notInServer: string[];
    /**
     * Identity or VATUSA couldn't be asked about them. Any here means this entry removed nobody. When every CID
     * in the call fails, Larry also reports it in its error channel, naming nobody; the call still succeeds.
     */
    failed: string[];
  };
  /**
   * Why this role could not be synced. The others are unaffected. An entry for a role that an earlier entry in
   * the call already reached, by ID or name and whatever became of that one, gets `Another entry in this call
   * already has this role` and changes nothing: the first entry's list is the one that counts.
   */
  error?: string;
};

export type RolesResult = {
  dryRun: boolean;
  /**
   * False when Larry could not list the server's members, which needs the Server Members intent
   * switched on for the bot. Roles are still added, but **nobody is removed**, and `notInServer` is
   * only learned by trying.
   */
  canSeeMembers: boolean;
  roles: RoleSyncResult[];
};

/** What happened to one role a caller asked Larry to delete. */
export type Deletion = {
  id: string;
  /** `gone`: Discord no longer had it, which is the state the caller wanted. */
  outcome: 'deleted' | 'would-delete' | 'gone';
  /** Why it was not deleted. The others are unaffected. */
  error?: string;
};

export type DeleteRequest = {
  /** Role IDs. */
  ids: string[];
  /** Report what would be deleted, and delete nothing. */
  dryRun?: boolean;
};

export type DeleteResult = { dryRun: boolean; deleted: Deletion[] };

/** Where a message was posted. */
export type Sent = { channelId: string; messageId: string };

/**
 * Larry's RPC surface, version 2.2.0. Every method checks the message first and throws for an unknown
 * channel, a bad user ID or CID, an empty message or one over Discord's limits.
 */
export interface LarryRpc extends Rpc.WorkerEntrypointBranded {
  /** Post now and return the message. Throws if Discord refuses it (e.g. missing permissions). */
  send(request: ChannelSend): Promise<Sent>;
  /** DM a user now and return the message. Throws if the user can't be messaged. */
  sendDirect(request: DirectSend): Promise<Sent>;
  /**
   * Queue a post and return once it's queued. Delivery retries rate limits and Discord outages;
   * a message Discord refuses is logged and dropped.
   */
  enqueue(request: ChannelSend): Promise<void>;
  /**
   * Queue a DM, like enqueue(), to a user's Discord ID or a member's CID. Answers `'queued'`, or
   * `'no-account'` (queueing nothing) when the CID has no Discord account. Throws, queueing nothing, when
   * identity or VATUSA can't be asked about a CID. A DM Discord refuses later still counts as queued.
   */
  enqueueDirect(request: DirectEnqueue): Promise<DirectEnqueueResult>;
  /**
   * Change a message Larry posted, now, and return it. Throws if Discord refuses, including when the
   * message has been deleted or was not Larry's.
   */
  editMessage(request: ChannelEdit): Promise<Sent>;
  /** Queue the same change, like enqueue(). An edit to a message that has since been deleted is dropped. */
  enqueueEdit(request: ChannelEdit): Promise<void>;
  /**
   * Delete a message Larry posted, now. **Cannot be undone.** A message that is already gone counts as
   * deleted. Throws if Discord refuses, e.g. for someone else's message without Manage Messages.
   */
  deleteMessage(request: MessageRef): Promise<void>;
  /** Queue the same deletion and return once it's queued. Delivery retries rate limits and Discord outages. */
  enqueueDelete(request: MessageRef): Promise<void>;
  /**
   * Make each role's membership match what is asked for, and report what changed. Each role's members are
   * given by CID, or by Discord ID (deprecated). While identity or VATUSA can't be asked about one of a role's
   * CIDs, its entry removes nobody in that call. One role failing does not stop the rest. One role takes one
   * entry: a second that reaches it gets an `error` and changes nothing. Refuses roles that carry moderation
   * permissions. Throws if `GUILD_ID` isn't set.
   */
  syncRoles(request: RolesSync): Promise<RolesResult>;
  /**
   * Delete roles outright, for everyone who holds them. **Cannot be undone.** Under the same guard as
   * syncRoles(): Larry refuses a role with moderation permissions, a bot's role and @everyone.
   */
  deleteRoles(request: DeleteRequest): Promise<DeleteResult>;
  /** Post now to a channel by ID. Throws unless it is under a category in `CHANNEL_CATEGORIES`. */
  sendToChannel(request: ChannelIdSend): Promise<Sent>;
  /** Queue a post to a channel by ID, like enqueue(). The channel is checked before it is queued. */
  enqueueToChannel(request: ChannelIdSend): Promise<void>;
  /**
   * Link a member's own Discord account, which the caller has already proven they hold, and queue
   * their role sync. Throws "That Discord account is linked to another member." when someone else has
   * it, and "Sign in to flyindycenter.com once before linking." when identity has no user for the CID.
   *
   * With `accessToken`, the member's one-time Discord access token from a sign-in that asked for
   * `guilds.join`, larry also adds them to the Indy Center server if they aren't in it: `joined` is true
   * when it did. The token is used for that one call and kept nowhere. If the join fails, the link and
   * the sync still happen, and it throws "Your Discord account is linked, but we couldn't add you to the
   * Indy Center Discord. Ask a staff member for an invite." Without a token, or while larry's join bot
   * isn't set up, nobody is added and `joined` is false. The join happens in `dry-run` too.
   */
  linkDiscord(cid: number, discordId: string, accessToken?: string): Promise<{ joined: boolean }>;
  /**
   * Link the TeamSpeak identity named by a link larry's TeamSpeak bot sent (the `ts` in
   * `https://flyindycenter.com/profile?ts=<token>`) to the signed-in member's CID, and queue their role
   * sync. A link works once, for 15 minutes. If the member had linked a different identity, that one loses
   * its synced groups. Throws, with a message to show the member:
   * - "This link has expired or was already used. Reconnect to TeamSpeak and we'll send you a new one."
   * - "That TeamSpeak identity is linked to another member."
   * - "Sign in to flyindycenter.com once before linking." when identity has no user for the CID.
   */
  confirmTsLink(cid: number, token: string): Promise<void>;
  /**
   * Clear a member's link and queue their role sync. Discord falls back to the Discord ID VATUSA holds;
   * a TeamSpeak identity loses its synced groups before its link is cleared.
   */
  unlink(cid: number, service: 'discord' | 'teamspeak'): Promise<void>;
  /** Which Discord account and TeamSpeak identity the role sync uses for a member, and whether the Discord one is their link or VATUSA's. */
  getLinks(cid: number): Promise<Links>;
  /**
   * Sync these members now, instead of waiting for the next run: for an app that has just changed
   * something about them (a credential granted, a student assigned). larry reads every group source
   * again, then queues each CID's role sync. Each CID is declined, with a reason to show, when nothing is
   * known to sync or it was synced in the last 2 minutes. At most 100 CIDs a call.
   */
  syncMembers(cids: number[]): Promise<SyncMembersResult>;
  /**
   * Post a notice in a group's room, mentioning `mention` (CIDs). Each mentioned member's roles are
   * synced first, so someone just added to the group can see the room. `'no-room'` when the group has
   * no room (yet), `'not-live'` when the source's group sync isn't `live`.
   */
  postToGroup(request: GroupPost): Promise<GroupPostResult>;
  /** What the last cron run did with a source's groups. */
  getGroupStatus(source: string): Promise<GroupStatus>;
}

/** One group an app serves: who is in it, and whether it has a private room. */
export type Group = {
  /** Stable within the source; renaming a key makes a new group. */
  key: string;
  /** The group's name, as people should see it: the Discord role's name. */
  name: string;
  /** VATSIM CIDs, digit strings, no duplicates. The whole truth: anyone else loses the role. */
  members: string[];
  room?: {
    /** The room's name, as people should see it. */
    name: string;
    /** Used instead when two rooms' names collide in Discord. */
    fallbackName: string;
  };
  /** Keep this group exactly as it is: don't manage its members, rename or delete it. */
  hold?: true;
};

/** What a group source's `getGroups()` answers. */
export type GroupsAnswer = { groups: Group[] };

/** What an app implements, on the entrypoint larry's binding names, to serve groups. */
export type GroupSource = { getGroups(): Promise<GroupsAnswer> };

/** A notice for a group's room. Plain text: larry escapes Discord's formatting, leaving each http(s):// URL as it is. */
export type GroupNotice = { title: string; body: string; fields?: { name: string; value: string }[] };

export type GroupPost = {
  /** The source's name in larry's config, e.g. `'training'`. */
  source: string;
  /** The group's key in that source. */
  key: string;
  notice: GroupNotice;
  /** CIDs to mention. One with no Discord account is left unmentioned. */
  mention?: string[];
};

/** `'posted'` means queued. */
export type GroupPostResult = 'posted' | 'no-room' | 'not-live';

/** What happened to a role or room in the last run (or would, in `dry-run`). */
export type GroupState = 'found' | 'created' | 'renamed' | 'held' | 'missing' | 'deleted' | 'failed';

export type GroupStatus = {
  mode: 'off' | 'dry-run' | 'live';
  /** When the last run read the source; null before the first. */
  at: string | null;
  /** Why the source's answer was refused that run. */
  refused?: string;
  groups: { key: string; name: string; role: GroupState; room?: GroupState; error?: string }[];
};

/** What `syncMembers` answers, one entry per CID asked for. */
export type SyncMembersResult = ({ cid: number } & SyncMemberResult)[];

/** What `getLinks` reports for a member. */
export type Links = {
  /**
   * The account the sync uses: `linked` when they linked it, `vatusa` when it is the one VATUSA holds.
   * `inServer` says whether that account is in the Indy Center server; null when Discord couldn't be
   * asked. Absent from larry before 1.5.0.
   */
  discord: { id: string; source: 'linked' | 'vatusa'; inServer?: boolean | null } | null;
  /** The TeamSpeak identity (unique ID) linked to them in identity, or null. */
  teamspeak: { uid: string } | null;
};

/** What `syncMembers` answers for one CID. */
export type SyncMemberResult = { queued: true } | { queued: false; reason: string };

/** The binding's type in a caller's `Env`: `LARRY: LarryBinding`. */
export type LarryBinding = Service<LarryRpc>;

import { isCid } from './cid';
import type { DeleteRequest, DeleteResult, Deletion, RoleSync, RoleSyncResult, RolesResult, RolesSync } from './client/api';
import { checkIds, discord, DiscordError, guildId, MAX_NAME_LENGTH, SNOWFLAKE, type GuildEnv } from './discord';

/**
 * Roles: who holds which. syncRoles() makes Discord match a list of roles and their members, and
 * reports what it changed. It knows nothing about what a role is for.
 *
 * The bot needs Manage Roles, and its own role above every role it manages. Listing who holds a role
 * needs the Server Members intent switched on for the application; without it nobody is removed.
 */

const MEMBERS_PAGE = 1000;
// 10,000 members is far past this server; hitting it means stop rather than remove on a partial list.
const MAX_MEMBER_PAGES = 10;
const UNKNOWN_MEMBER = 10007;

/**
 * Permissions that make a role more than a label. Larry won't hand out, take away or adopt a role
 * that carries any of them: a caller that could would be able to make anyone a moderator.
 */
const POWERFUL =
  (1n << 1n) | // Kick Members
  (1n << 2n) | // Ban Members
  (1n << 3n) | // Administrator
  (1n << 4n) | // Manage Channels
  (1n << 5n) | // Manage Server
  (1n << 7n) | // View Audit Log
  (1n << 13n) | // Manage Messages
  (1n << 17n) | // Mention @everyone
  (1n << 27n) | // Manage Nicknames
  (1n << 28n) | // Manage Roles
  (1n << 29n) | // Manage Webhooks
  (1n << 30n) | // Manage Expressions
  (1n << 33n) | // Manage Events
  (1n << 34n) | // Manage Threads
  (1n << 40n); // Timeout Members

export type DiscordRole = { id: string; name: string; permissions?: string; managed?: boolean; position?: number };
export type DiscordMember = { user?: { id: string; bot?: boolean }; roles: string[]; nick?: string | null };

/** Why Larry won't touch a role, or null when it may. The one rule for syncing and deleting alike, groups included. */
export function refusal(role: DiscordRole, guild: string): string | null {
  const refused = syncRefusal(role, guild);
  if (refused) return refused;
  if (BigInt(role.permissions ?? '0') & POWERFUL) return `"${role.name}" carries moderation permissions; Larry only manages roles that are labels`;
  return null;
}

/**
 * Why the role sync won't touch a role, or null when it may: only @everyone and a bot's or an
 * integration's role. The sync's mapping may name roles with moderation permissions; what keeps a role
 * out of its reach is sitting above Larry's highest role, which Discord enforces (role-sync.ts checks it
 * once per run). Every other caller keeps refusal()'s narrower rule.
 */
export function syncRefusal(role: DiscordRole, guild: string): string | null {
  if (role.id === guild) return `"${role.name}" is @everyone`;
  if (role.managed) return `"${role.name}" belongs to a bot or an integration`;
  return null;
}

/** A hex colour such as `#e67e22` or `e67e22` as the number Discord wants. Throws on anything else. */
function parseColor(key: string, color: string): number {
  const hex = typeof color === 'string' ? /^#?([0-9a-f]{6})$/i.exec(color.trim())?.[1] : undefined;
  if (!hex) throw new Error(`Role "${key}": colour "${color}" should be hex like #e67e22`);
  return parseInt(hex, 16);
}

/** Check a request before anything is asked of Discord. Throws on the first thing wrong. */
export function checkRoles(request: RolesSync): RoleSync[] {
  if (!request || !Array.isArray(request.roles)) throw new Error('Expected { roles: [...] }');
  const keys = new Set<string>();
  const names = new Set<string>();

  for (const role of request.roles) {
    if (!role?.key || typeof role.key !== 'string') throw new Error('Every role needs a key');
    if (keys.has(role.key)) throw new Error(`Role "${role.key}" is listed twice`);
    keys.add(role.key);

    const name = role.name?.trim();
    if (!name || name.length > MAX_NAME_LENGTH) throw new Error(`Role "${role.key}" needs a name of 1 to ${MAX_NAME_LENGTH} characters`);
    if (name === '@everyone') throw new Error(`Role "${role.key}" can't be @everyone`);
    // Two entries for one role would each undo the other's members.
    if (names.has(name)) throw new Error(`Two entries ask for the role "${name}"`);
    names.add(name);

    if (role.color != null) parseColor(role.key, role.color);
    if (role.id != null && !SNOWFLAKE.test(role.id)) throw new Error(`Role "${role.key}": "${role.id}" isn't a Discord ID`);
    if (typeof role.exclusive !== 'boolean') throw new Error(`Role "${role.key}" must say whether it is exclusive`);
    if ((role.members === undefined) === (role.memberCids === undefined)) throw new Error(`Role "${role.key}" needs members or memberCids, not both`);
    if (role.memberCids !== undefined) {
      if (!Array.isArray(role.memberCids)) throw new Error(`Role "${role.key}" needs a memberCids list`);
      for (const cid of role.memberCids) if (!isCid(cid)) throw new Error(`Role "${role.key}": "${cid}" isn't a CID`);
    } else {
      if (!Array.isArray(role.members)) throw new Error(`Role "${role.key}" needs a members list`);
      for (const id of role.members) {
        if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new Error(`Role "${role.key}": "${id}" isn't a Discord user ID`);
      }
    }
  }
  return request.roles;
}

/** Every member of the server, or null when the bot isn't allowed to list them. */
export async function listMembers(token: string, guild: string): Promise<DiscordMember[] | null> {
  const members: DiscordMember[] = [];
  let after = '0';
  for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
    let batch: DiscordMember[];
    try {
      batch = await discord<DiscordMember[]>(token, 'GET', `/guilds/${guild}/members?limit=${MEMBERS_PAGE}&after=${after}`);
    } catch (error) {
      // Server Members intent is off: carry on without removals rather than fail every role.
      if (error instanceof DiscordError && error.status === 403) return null;
      throw error;
    }
    members.push(...batch);
    if (batch.length < MEMBERS_PAGE) return members;
    after = batch[batch.length - 1]?.user?.id ?? after;
  }
  throw new Error(`The server has more than ${MAX_MEMBER_PAGES * MEMBERS_PAGE} members; refusing to sync roles on a partial list`);
}

/** One member of the server, or null when they aren't in it. */
export async function getMember(token: string, guild: string, userId: string): Promise<DiscordMember | null> {
  try {
    return await discord<DiscordMember>(token, 'GET', `/guilds/${guild}/members/${userId}`);
  } catch (error) {
    if (error instanceof DiscordError && error.code === UNKNOWN_MEMBER) return null;
    throw error;
  }
}

/**
 * The Discord account to use for a CID, or null when they have none; throws when that can't be learned. Passed in
 * (people.ts's accountFor), since the role sync it comes from imports this file.
 */
export type AccountLookup = (cid: number) => Promise<{ id: string } | null>;

/** The whole message of identity.ts's and lookups.ts's errors for an answer that isn't OK, in a lookup by CID: the service and the status. */
const ANSWERED = /^(?:(identity)'s (?:\/oauth\/token|GET \/api\/users\/\d+|GET \/api\/users\?discord_id)|(VATUSA)'s \/user\/\d+) answered ([1-5]\d\d)$/;
const KNOWN_ERRORS = { TypeError, SyntaxError, RangeError, ReferenceError, DOMException };

/**
 * What a lookup threw, as the log may show it: the service and status it answered, else a built-in error's class, else
 * "Error" or "unknown error". Nothing else of it is kept, since its text can name a person, their CID or account, or
 * quote an answer's body. Never throws, whatever was thrown.
 */
function failureLabel(thrown: unknown): string {
  try {
    if (!(thrown instanceof Error)) return 'unknown error';
    const { message } = thrown;
    const answered = typeof message === 'string' ? ANSWERED.exec(message) : null;
    if (answered) return `${answered[1] ?? answered[2]} answered ${answered[3]}`;
    return Object.entries(KNOWN_ERRORS).find(([, known]) => thrown instanceof known)?.[0] ?? 'Error';
  } catch {
    return 'unknown error';
  }
}

/**
 * The account ID of each CID in the request's `memberCids`, null for one with none. One whose lookup fails is left
 * out. Each is looked up once, one after another. Failures get one log line: how many, and each failureLabel() once.
 * When every lookup fails, the line goes to `report` too.
 */
async function lookUpAccounts(roles: RoleSync[], accountFor: AccountLookup, report: (text: string) => void): Promise<Map<number, string | null>> {
  const accounts = new Map<number, string | null>();
  const cids = new Set(roles.flatMap((role) => role.memberCids ?? []).map(Number));
  const failures = new Set<string>();
  for (const cid of cids) {
    try {
      accounts.set(cid, (await accountFor(cid))?.id ?? null);
    } catch (error) {
      failures.add(failureLabel(error));
    }
  }
  if (failures.size > 0) {
    const line = `syncRoles: ${cids.size - accounts.size} of ${cids.size} CIDs couldn't be looked up, so the entries listing them remove nobody: ${[...failures].join('; ')}`;
    console.warn(line);
    if (accounts.size === 0) report(line);
  }
  return accounts;
}

/**
 * One entry's `memberCids`, placed: the CIDs each account was found for, the CIDs with no account, and those whose
 * lookup failed. A repeated CID counts once, as first given.
 */
function placeCids(memberCids: string[], accounts: Map<number, string | null>) {
  const placed = new Map<string, string[]>();
  const noAccount: string[] = [];
  const failed: string[] = [];
  const seen = new Set<number>();
  for (const cid of memberCids) {
    if (seen.has(Number(cid))) continue;
    seen.add(Number(cid));
    const account = accounts.get(Number(cid));
    if (account === undefined) failed.push(cid);
    else if (account === null) noAccount.push(cid);
    else placed.set(account, [...(placed.get(account) ?? []), cid]);
  }
  return { placed, noAccount, failed };
}

/** RPC: make each role's membership match, and say what changed. `report` takes a line for ERROR_CHANNEL_ID. */
export async function syncRoles(env: GuildEnv, request: RolesSync, accountFor: AccountLookup, report: (text: string) => void): Promise<RolesResult> {
  const guild = guildId(env);
  const wantedRoles = checkRoles(request);
  const dryRun = request.dryRun === true;
  const token = env.DISCORD_TOKEN;

  // Before the server is read, so a long list of lookups doesn't leave that reading old.
  const accounts = await lookUpAccounts(wantedRoles, accountFor, report);

  const [roles, members, me] = await Promise.all([
    discord<DiscordRole[]>(token, 'GET', `/guilds/${guild}/roles`),
    listMembers(token, guild),
    discord<{ id: string }>(token, 'GET', '/users/@me'),
  ]);

  const inServer = members ? new Set(members.flatMap((member) => (member.user ? [member.user.id] : []))) : null;
  const results: RoleSyncResult[] = [];
  // The role IDs an entry has reached, whatever became of it. A second entry for one would undo the first's members.
  const taken = new Set<string>();

  for (const wanted of wantedRoles) {
    const byCid = wanted.memberCids && placeCids(wanted.memberCids, accounts);
    const result: RoleSyncResult = {
      key: wanted.key,
      roleId: null,
      role: 'found',
      added: [],
      removed: [],
      notInServer: [],
      ...(byCid ? { cids: { noAccount: byCid.noAccount, notInServer: [], failed: byCid.failed } } : {}),
    };
    results.push(result);
    const reportNotInServer = (id: string) => {
      result.notInServer.push(id);
      result.cids?.notInServer.push(...(byCid?.placed.get(id) ?? []));
    };

    try {
      // By ID, then by exact name, then made.
      const name = wanted.name.trim();
      const named = roles.filter((role) => role.name === name);
      const role = roles.find((candidate) => candidate.id === wanted.id) ?? (named.length === 1 ? named[0] : undefined);
      if (!role && named.length > 1) throw new Error(`${named.length} roles are named "${name}"; give the role's ID`);

      if (role) {
        const refused = refusal(role, guild);
        if (refused) throw new Error(refused);
        if (taken.has(role.id)) throw new Error('Another entry in this call already has this role');
        taken.add(role.id);
        result.roleId = role.id;
        // Only a role the caller knows by ID can have drifted: one found by name already has it.
        if (wanted.rename && role.name !== name) {
          if (!dryRun) await discord(token, 'PATCH', `/guilds/${guild}/roles/${role.id}`, { name }, 'Role sync: renamed');
          result.renamedFrom = role.name;
          role.name = name;
        }
      } else if (dryRun) {
        result.role = 'would-create';
      } else {
        const created = await discord<DiscordRole>(token, 'POST', `/guilds/${guild}/roles`, { name, permissions: '0', ...(wanted.color != null ? { color: parseColor(wanted.key, wanted.color) } : {}) }, 'Role sync');
        roles.push(created);
        taken.add(created.id);
        result.roleId = created.id;
        result.role = 'created';
      }

      // With no member list, everyone wanted is tried and nobody is removed.
      const want = byCid ? [...byCid.placed.keys()] : [...new Set(wanted.members)];
      const holders = members && result.roleId ? members.filter((member) => member.user && member.roles.includes(result.roleId!)).map((member) => member.user!.id) : [];
      const toAdd = want.filter((id) => !holders.includes(id));
      // A CID whose lookup failed could be any holder's, so while there is one nobody is removed.
      const canRemove = wanted.exclusive && !byCid?.failed.length;
      const toRemove = canRemove ? holders.filter((id) => !want.includes(id) && id !== me.id) : [];

      for (const id of toAdd) {
        if (inServer && !inServer.has(id)) {
          reportNotInServer(id);
          continue;
        }
        if (dryRun || !result.roleId) {
          result.added.push(id);
          continue;
        }
        try {
          await discord(token, 'PUT', `/guilds/${guild}/members/${id}/roles/${result.roleId}`, undefined, 'Role sync');
          result.added.push(id);
        } catch (error) {
          if (error instanceof DiscordError && error.status === 404 && error.code === UNKNOWN_MEMBER) reportNotInServer(id);
          else throw error;
        }
      }

      for (const id of toRemove) {
        if (!dryRun) await discord(token, 'DELETE', `/guilds/${guild}/members/${id}/roles/${result.roleId}`, undefined, 'Role sync: no longer listed');
        result.removed.push(id);
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      console.error(`Role "${wanted.key}" could not be synced: ${result.error}`);
    }
  }

  return { dryRun, canSeeMembers: members !== null, roles: results };
}

/** RPC: delete roles outright. One that is already gone counts as done. */
export async function deleteRoles(env: GuildEnv, request: DeleteRequest): Promise<DeleteResult> {
  const guild = guildId(env);
  const ids = checkIds(request);
  const dryRun = request.dryRun === true;
  const token = env.DISCORD_TOKEN;

  const roles = ids.length > 0 ? await discord<DiscordRole[]>(token, 'GET', `/guilds/${guild}/roles`) : [];
  const deleted: Deletion[] = [];

  for (const id of ids) {
    const role = roles.find((candidate) => candidate.id === id);
    if (!role) {
      deleted.push({ id, outcome: 'gone' });
      continue;
    }
    const refused = refusal(role, guild);
    if (refused) {
      deleted.push({ id, outcome: 'would-delete', error: refused });
      continue;
    }
    if (dryRun) {
      deleted.push({ id, outcome: 'would-delete' });
      continue;
    }
    try {
      await discord(token, 'DELETE', `/guilds/${guild}/roles/${id}`, undefined, 'Role deleted by a caller');
      deleted.push({ id, outcome: 'deleted' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Role ${id} could not be deleted: ${message}`);
      deleted.push({ id, outcome: 'would-delete', error: message });
    }
  }

  return { dryRun, deleted };
}

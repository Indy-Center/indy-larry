import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoleSync, RolesSync } from '../src/client/api';
import { resetErrorMemory } from '../src/errors';
import Larry from '../src/index';
import type { RoleSyncMessage } from '../src/role-sync';
import { fakeKv, fakeQueue } from './fake-cloudflare';
import { GUILD, LARRY, type Server, type Write } from './fake-discord';
import { identityEnv, idUser } from './fake-identity';
import { fakeSource } from './fake-source';
import { fakeVatusaAndDiscord } from './fake-vatusa';
import { lists, record } from './vatusa-records';

/** syncRoles() with members named by CID, driven through larry's RPC surface. */

// On VATUSA as VATUSA_ONLY, with no account linked in identity.
const CID_VATUSA = '1000001';
const VATUSA_ONLY = '800000000000000001';
// On VATUSA as STALE, but has linked LINKED in identity.
const CID_LINKED = '1000002';
const STALE = '800000000000000002';
const LINKED = '800000000000000012';
// On VATUSA with no Discord ID, and nothing linked.
const CID_NONE = '1000003';
// On VATUSA with the account CID_LINKED has linked.
const CID_TAKEN = '1000004';
// Both on VATUSA with the same Discord ID.
const CID_SHARED_A = '1000005';
const CID_SHARED_B = '1000006';
const SHARED = '800000000000000005';
// On VATUSA as OTHER, with no account linked in identity.
const CID_OTHER = '1000007';
const OTHER = '800000000000000007';
// Neither VATUSA nor identity knows them.
const CID_UNKNOWN = '1999999';

const STRANGER = '800000000000000099';
const ROLE = '600000000000000001';
const ROLE_2 = '600000000000000002';
const ROLE_3 = '600000000000000003';

const vatusaLists = () =>
  lists(
    {
      ZID: [
        record({ cid: Number(CID_VATUSA), discord_id: VATUSA_ONLY }),
        record({ cid: Number(CID_LINKED), discord_id: STALE }),
        record({ cid: Number(CID_NONE) }),
        record({ cid: Number(CID_TAKEN), discord_id: LINKED }),
        record({ cid: Number(CID_SHARED_A), discord_id: SHARED }),
        record({ cid: Number(CID_SHARED_B), discord_id: SHARED }),
        record({ cid: Number(CID_OTHER), discord_id: OTHER }),
      ],
      ZME: [record({ cid: 1000093, facility: 'ZME' })],
      ZDC: [record({ cid: 1000094, facility: 'ZDC' })],
      ZAU: [record({ cid: 1000095, facility: 'ZAU' })],
      ZOB: [record({ cid: 1000096, facility: 'ZOB' })],
      ZTL: [record({ cid: 1000097, facility: 'ZTL' })],
      ZKC: [record({ cid: 1000098, facility: 'ZKC' })],
    },
    [record({ cid: 1000099, facility: 'ZHQ' })],
  );

function makeEnv() {
  return {
    DISCORD_TOKEN: 'token',
    GUILD_ID: GUILD,
    SEND_CHANNELS: 'events:300000000000000002',
    ROLE_SYNC_MODE: 'dry-run',
    KV: fakeKv(),
    TRAINING: fakeSource(),
    ...identityEnv([idUser(Number(CID_VATUSA)), idUser(Number(CID_LINKED), LINKED)]),
    ROLE_SYNC_QUEUE: fakeQueue<RoleSyncMessage>(),
    LARRY_QUEUE: fakeQueue<unknown>(),
  };
}

let env: ReturnType<typeof makeEnv>;
let larry: Larry;
let writes: Write[];
let vatusaCalls: string[];

/** The server, with the three roles unless given others, and 503 from VATUSA for each CID in `failing`. */
function outside(server: Server = {}, failing: string[] = []) {
  const roles = [
    { id: ROLE, name: 'Event' },
    { id: ROLE_2, name: 'Second' },
    { id: ROLE_3, name: 'Third' },
  ];
  ({ writes, vatusaCalls } = fakeVatusaAndDiscord(
    vatusaLists(),
    { roles, ...server },
    failing.map((cid) => `/user/${cid}`),
  ));
}

const holder = (id: string, ...roles: string[]) => ({ user: { id }, roles });

/** The role's entry, with `memberCids` for its members. */
const byCid = (memberCids: string[], extra: Partial<RoleSync> = {}) => ({ key: 'event', id: ROLE, name: 'Event', memberCids, exclusive: true, ...extra }) as RoleSync;

const sync = (request: object) => larry.syncRoles(request as RolesSync);

/** Every write Discord was asked for, as `METHOD what`. */
const asked = () => writes.map(({ method, path }) => `${method} ${path.replace(`/guilds/${GUILD}/`, '')}`);
const gave = (id: string, role = ROLE) => `PUT members/${id}/roles/${role}`;
const took = (id: string, role = ROLE) => `DELETE members/${id}/roles/${role}`;

/** A role sync run, so the newest run's lists are kept. */
const cron = () => larry.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController);

const ERRORS = '300000000000000009';

/**
 * Turn on error reports to a channel. The answer gives what has been posted there, once every report the calls so
 * far have started is out (index.ts hands each one to waitUntil).
 */
function withErrorChannel() {
  resetErrorMemory();
  Object.assign(env, { ERROR_CHANNEL_ID: ERRORS });
  const sending: Promise<unknown>[] = [];
  larry = new Larry({ waitUntil: (promise: Promise<unknown>) => void sending.push(promise) } as ExecutionContext, env as never);
  return async () => {
    expect(sending).not.toEqual([]);
    await Promise.all(sending);
    return writes.filter(({ path }) => path === `/channels/${ERRORS}/messages`);
  };
}

/** Nobody was looked up, and Discord wasn't asked for anything. */
function nothingDone() {
  expect(env.IDENTITY.apiCalls).toEqual([]);
  expect(vatusaCalls).toEqual([]);
  expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
}

beforeEach(() => {
  env = makeEnv();
  larry = new Larry({} as ExecutionContext, env as never);
  outside();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a request with memberCids', () => {
  it.each([
    ['both', { members: [VATUSA_ONLY], memberCids: [CID_VATUSA] }],
    ['both, with one empty', { members: [], memberCids: [CID_VATUSA] }],
    ['both, with one null', { members: null, memberCids: [CID_VATUSA] }],
    ['neither', {}],
    ['neither, undefined', { members: undefined, memberCids: undefined }],
  ])('is refused with %s', async (_, lists) => {
    await expect(sync({ roles: [{ key: 'event', name: 'Event', exclusive: true, ...lists }] })).rejects.toThrow('Role "event" needs members or memberCids, not both');
    nothingDone();
  });

  it.each([['abc'], [''], ['12345678901'], ['-1'], ['1000001\n'], [' 1000001'], [1000001], [null], [{}]])('is refused with a malformed CID, before anyone is looked up: %j', async (cid) => {
    await expect(sync({ roles: [byCid([CID_VATUSA, cid as string])] })).rejects.toThrow(`Role "event": "${cid}" isn't a CID`);
    nothingDone();
  });

  it.each([[null], [CID_VATUSA], [{}]])('is refused when memberCids is no list: %j', async (memberCids) => {
    await expect(sync({ roles: [byCid(memberCids as never)] })).rejects.toThrow('Role "event" needs a memberCids list');
    nothingDone();
  });

  it('is refused whole when a later entry is wrong', async () => {
    await expect(sync({ roles: [byCid([CID_VATUSA]), { key: 'second', name: 'Second', exclusive: true }] })).rejects.toThrow('Role "second" needs members or memberCids, not both');
    nothingDone();
  });

  it('is refused without GUILD_ID before anyone is looked up', async () => {
    env.GUILD_ID = '';
    await expect(sync({ roles: [byCid([CID_VATUSA])] })).rejects.toThrow('GUILD_ID is missing');
    nothingDone();
  });
});

// Checked by `npm run typecheck`, not by a test.
const entry = { key: 'event', name: 'Event', exclusive: true };
void ({ ...entry, members: [] } satisfies RoleSync);
void ({ ...entry, memberCids: [] } satisfies RoleSync);
// @ts-expect-error members or memberCids, not both
void ({ ...entry, members: [], memberCids: [] } satisfies RoleSync);
// @ts-expect-error members or memberCids
void ({ ...entry } satisfies RoleSync);

describe('placing memberCids', () => {
  it("gives the role to the linked account over VATUSA's, and to VATUSA's when nothing is linked", async () => {
    outside({ members: [holder(LINKED), holder(STALE), holder(VATUSA_ONLY)] });
    expect(await sync({ roles: [byCid([CID_LINKED, CID_VATUSA])] })).toEqual({
      dryRun: false,
      canSeeMembers: true,
      roles: [{ key: 'event', roleId: ROLE, role: 'found', added: [LINKED, VATUSA_ONLY], removed: [], notInServer: [], cids: { noAccount: [], notInServer: [], failed: [] } }],
    });
    expect(asked()).toEqual([gave(LINKED), gave(VATUSA_ONLY)]);
  });

  it('takes an exclusive role from the account a member no longer uses', async () => {
    outside({ members: [holder(LINKED), holder(STALE, ROLE)] });
    const { roles } = await sync({ roles: [byCid([CID_LINKED])] });
    expect(roles[0]).toMatchObject({ added: [LINKED], removed: [STALE] });
    expect(asked()).toEqual([gave(LINKED), took(STALE)]);
  });

  it('leaves alone those who already hold it, and larry itself', async () => {
    outside({ members: [holder(LINKED, ROLE), holder(LARRY, ROLE)] });
    const { roles } = await sync({ roles: [byCid([CID_LINKED])] });
    expect(roles[0]).toMatchObject({ added: [], removed: [] });
    expect(asked()).toEqual([]);
  });

  it.each([
    ['no Discord ID anywhere', CID_NONE, VATUSA_ONLY],
    ['a CID nobody knows', CID_UNKNOWN, VATUSA_ONLY],
    ['an account another member has linked', CID_TAKEN, LINKED],
    ['a Discord ID VATUSA gives to two CIDs', CID_SHARED_A, SHARED],
  ])('reports no account for %s, and an exclusive role is still taken from others', async (_, cid, theirs) => {
    outside({ members: [holder(OTHER), holder(theirs, ROLE), holder(STRANGER, ROLE)] });
    await cron();
    const { roles } = await sync({ roles: [byCid([cid, CID_OTHER])] });
    expect(roles[0]).toEqual({ key: 'event', roleId: ROLE, role: 'found', added: [OTHER], removed: [theirs, STRANGER], notInServer: [], cids: { noAccount: [cid], notInServer: [], failed: [] } });
    expect(asked()).toEqual([gave(OTHER), took(theirs), took(STRANGER)]);
  });

  it("reports someone who isn't in the server by CID, beside their Discord ID", async () => {
    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE)] });
    const { roles } = await sync({ roles: [byCid([CID_LINKED, CID_VATUSA])] });
    expect(roles[0]).toMatchObject({ added: [VATUSA_ONLY], removed: [STRANGER], notInServer: [LINKED], cids: { noAccount: [], notInServer: [CID_LINKED], failed: [] } });
    expect(asked()).toEqual([gave(VATUSA_ONLY), took(STRANGER)]);
  });

  it('takes a repeated CID once, leading zeros or not, and reports it as first given', async () => {
    outside({ members: [holder(VATUSA_ONLY)] });
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, `0${CID_VATUSA}`, CID_VATUSA, `0${CID_NONE}`, CID_NONE, `00${CID_LINKED}`, CID_LINKED])] });
    expect(roles[0]).toMatchObject({ added: [VATUSA_ONLY], notInServer: [LINKED], cids: { noAccount: [`0${CID_NONE}`], notInServer: [`00${CID_LINKED}`], failed: [] } });
    expect(asked()).toEqual([gave(VATUSA_ONLY)]);
    expect(vatusaCalls).toEqual([`/user/${CID_VATUSA}`, `/user/${CID_NONE}`]);
  });

  // With no run's lists kept, only the per-user lookups answer, and neither shows the other CID.
  it('takes two CIDs on one account as one member', async () => {
    outside({ members: [holder(SHARED)] });
    const { roles } = await sync({ roles: [byCid([CID_SHARED_A, CID_SHARED_B])] });
    expect(roles[0]).toMatchObject({ added: [SHARED], notInServer: [], cids: { noAccount: [], notInServer: [], failed: [] } });
    expect(asked()).toEqual([gave(SHARED)]);
  });

  it("reports both CIDs of one account that isn't in the server", async () => {
    outside({ members: [holder(VATUSA_ONLY)] });
    const { roles } = await sync({ roles: [byCid([CID_SHARED_A, CID_VATUSA, CID_SHARED_B])] });
    expect(roles[0]).toMatchObject({ added: [VATUSA_ONLY], notInServer: [SHARED], cids: { noAccount: [], notInServer: [CID_SHARED_A, CID_SHARED_B], failed: [] } });
    expect(asked()).toEqual([gave(VATUSA_ONLY)]);
  });

  it('takes an empty list as nobody: an exclusive role is taken from everyone', async () => {
    outside({ members: [holder(VATUSA_ONLY, ROLE), holder(STRANGER, ROLE)] });
    const { roles } = await sync({ roles: [byCid([])] });
    expect(roles[0]).toEqual({ key: 'event', roleId: ROLE, role: 'found', added: [], removed: [VATUSA_ONLY, STRANGER], notInServer: [], cids: { noAccount: [], notInServer: [], failed: [] } });
    expect(asked()).toEqual([took(VATUSA_ONLY), took(STRANGER)]);
  });

  it('never takes a role that is not exclusive', async () => {
    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE)] });
    const { roles } = await sync({ roles: [byCid([CID_VATUSA], { exclusive: false })] });
    expect(roles[0]).toMatchObject({ added: [VATUSA_ONLY], removed: [] });
    expect(asked()).toEqual([gave(VATUSA_ONLY)]);
  });

  it('places a CID in two entries in both, looking them up once', async () => {
    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE, ROLE_2)] });
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_NONE]), byCid([CID_NONE, CID_VATUSA], { key: 'second', id: ROLE_2, name: 'Second' })] });
    for (const result of roles) expect(result).toMatchObject({ added: [VATUSA_ONLY], removed: [STRANGER], cids: { noAccount: [CID_NONE], notInServer: [], failed: [] } });
    expect(asked()).toEqual([gave(VATUSA_ONLY), took(STRANGER), gave(VATUSA_ONLY, ROLE_2), took(STRANGER, ROLE_2)]);
    expect(env.IDENTITY.apiCalls.filter((call) => call.endsWith(`/${CID_VATUSA}`))).toHaveLength(1);
  });

  // Without the Server Members intent Larry cannot see who holds a role, or who is in the server.
  it('removes nobody when it cannot list members, and learns who is not in the server by trying', async () => {
    outside({ members: null, unknown: [SHARED] });
    const { canSeeMembers, roles } = await sync({ roles: [byCid([CID_SHARED_A, CID_SHARED_B, CID_VATUSA, CID_NONE])] });
    expect(canSeeMembers).toBe(false);
    expect(roles[0]).toEqual({
      key: 'event',
      roleId: ROLE,
      role: 'found',
      added: [VATUSA_ONLY],
      removed: [],
      notInServer: [SHARED],
      cids: { noAccount: [CID_NONE], notInServer: [CID_SHARED_A, CID_SHARED_B], failed: [] },
    });
    expect(asked()).toEqual([gave(SHARED), gave(VATUSA_ONLY)]);
  });

  it('keeps the CIDs found so far when Discord refuses part-way, and syncs the other roles', async () => {
    outside({ members: [holder(VATUSA_ONLY), holder(OTHER), holder(STRANGER, ROLE, ROLE_2)], forbidden: [VATUSA_ONLY] });
    const { roles } = await sync({ roles: [byCid([CID_NONE, CID_LINKED, CID_VATUSA, CID_OTHER, CID_SHARED_A]), byCid([CID_OTHER], { key: 'second', id: ROLE_2, name: 'Second' })] });
    expect(roles[0]).toEqual({
      key: 'event',
      roleId: ROLE,
      role: 'found',
      added: [],
      removed: [],
      notInServer: [LINKED],
      error: expect.stringContaining('Missing Permissions'),
      cids: { noAccount: [CID_NONE], notInServer: [CID_LINKED], failed: [] },
    });
    expect(roles[1]).toMatchObject({ added: [OTHER], removed: [STRANGER] });
    expect(asked()).toEqual([gave(VATUSA_ONLY), gave(OTHER, ROLE_2), took(STRANGER, ROLE_2)]);
  });

  it('reports the CIDs of a role it refuses', async () => {
    outside({ roles: [{ id: ROLE, name: 'Event', permissions: String(1n << 3n) }], members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE)] });
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_NONE, CID_LINKED])] });
    expect(roles[0]).toMatchObject({ roleId: null, added: [], removed: [], error: expect.stringContaining('moderation permissions'), cids: { noAccount: [CID_NONE], notInServer: [], failed: [] } });
    expect(asked()).toEqual([]);
  });

  it('changes nothing in a dry run, and reports the same', async () => {
    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE)] });
    const result = await sync({ dryRun: true, roles: [byCid([CID_VATUSA, CID_NONE, CID_LINKED]), byCid([CID_VATUSA], { key: 'new', id: null, name: 'New' })] });
    expect(result).toEqual({
      dryRun: true,
      canSeeMembers: true,
      roles: [
        { key: 'event', roleId: ROLE, role: 'found', added: [VATUSA_ONLY], removed: [STRANGER], notInServer: [LINKED], cids: { noAccount: [CID_NONE], notInServer: [CID_LINKED], failed: [] } },
        { key: 'new', roleId: null, role: 'would-create', added: [VATUSA_ONLY], removed: [], notInServer: [], cids: { noAccount: [], notInServer: [], failed: [] } },
      ],
    });
    expect(asked()).toEqual([]);
  });
});

describe('a lookup that fails', () => {
  /** A failed CID's holder can't be told from a stranger, so both stand in the role. */
  const server = (): Server => ({ members: [holder(VATUSA_ONLY, ROLE, ROLE_2, ROLE_3), holder(OTHER), holder(STRANGER, ROLE, ROLE_2, ROLE_3)] });
  const second = { key: 'second', id: ROLE_2, name: 'Second' };

  it('is reported, and an exclusive role is given to the placed and taken from nobody, with no error', async () => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_OTHER, CID_NONE, CID_LINKED])] });
    expect(roles[0]).toEqual({
      key: 'event',
      roleId: ROLE,
      role: 'found',
      added: [OTHER],
      removed: [],
      notInServer: [LINKED],
      cids: { noAccount: [CID_NONE], notInServer: [CID_LINKED], failed: [CID_VATUSA] },
    });
    expect(asked()).toEqual([gave(OTHER)]);
  });

  it.each([
    ['first', [CID_VATUSA, CID_OTHER, CID_NONE]],
    ['in the middle', [CID_OTHER, CID_VATUSA, CID_NONE]],
    ['last', [CID_NONE, CID_OTHER, CID_VATUSA]],
    ['alone', [CID_VATUSA]],
    ['with leading zeros', [CID_OTHER, `0${CID_VATUSA}`, CID_VATUSA]],
  ])('takes the role from nobody when the failed CID is %s', async (_, memberCids) => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid(memberCids)] });
    expect(roles[0]).toMatchObject({ removed: [], cids: { failed: [memberCids.find((cid) => Number(cid) === Number(CID_VATUSA))] } });
    expect(asked().filter((write) => write.startsWith('DELETE'))).toEqual([]);
  });

  it.each([['before', 0], ['after', 1]])("doesn't change other roles in the call, by CID or Discord ID, %s it", async (_, at) => {
    outside(server(), [CID_VATUSA]);
    const others = [byCid([CID_OTHER, CID_NONE], second), { key: 'third', id: ROLE_3, name: 'Third', members: [OTHER], exclusive: true }];
    const entries = at === 0 ? [...others, byCid([CID_VATUSA, CID_OTHER])] : [byCid([CID_VATUSA, CID_OTHER]), ...others];
    const { roles } = await sync({ roles: entries });
    const result = (key: string) => roles.find((role) => role.key === key);
    expect(result('event')).toMatchObject({ added: [OTHER], removed: [], cids: { failed: [CID_VATUSA] } });
    expect(result('second')).toEqual({ key: 'second', roleId: ROLE_2, role: 'found', added: [OTHER], removed: [VATUSA_ONLY, STRANGER], notInServer: [], cids: { noAccount: [CID_NONE], notInServer: [], failed: [] } });
    expect(result('third')).toEqual({ key: 'third', roleId: ROLE_3, role: 'found', added: [OTHER], removed: [VATUSA_ONLY, STRANGER], notInServer: [] });
    expect(asked().filter((write) => write.startsWith('DELETE'))).toEqual([took(VATUSA_ONLY, ROLE_2), took(STRANGER, ROLE_2), took(VATUSA_ONLY, ROLE_3), took(STRANGER, ROLE_3)]);
  });

  it('holds back every role whose list has the CID', async () => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_OTHER]), byCid([CID_OTHER, CID_VATUSA], second)] });
    for (const result of roles) expect(result).toMatchObject({ added: [OTHER], removed: [], cids: { failed: [CID_VATUSA] } });
    expect(asked()).toEqual([gave(OTHER), gave(OTHER, ROLE_2)]);
    expect(vatusaCalls.filter((path) => path === `/user/${CID_VATUSA}`)).toHaveLength(1);
  });

  it('finds, renames or creates each role when every lookup fails, and changes no members', async () => {
    env.IDENTITY.down = true;
    outside({ ...server(), roles: [{ id: ROLE, name: 'Old name' }, { id: ROLE_2, name: 'Second' }] });
    const { roles } = await sync({
      roles: [byCid([CID_VATUSA, CID_LINKED], { rename: true }), byCid([CID_OTHER], second), byCid([CID_NONE], { key: 'new', id: null, name: 'New', color: '#e67e22' })],
    });
    const untouched = { added: [], removed: [], notInServer: [] };
    expect(roles).toEqual([
      { key: 'event', roleId: ROLE, role: 'found', renamedFrom: 'Old name', ...untouched, cids: { noAccount: [], notInServer: [], failed: [CID_VATUSA, CID_LINKED] } },
      { key: 'second', roleId: ROLE_2, role: 'found', ...untouched, cids: { noAccount: [], notInServer: [], failed: [CID_OTHER] } },
      { key: 'new', roleId: '600000000000000099', role: 'created', ...untouched, cids: { noAccount: [], notInServer: [], failed: [CID_NONE] } },
    ]);
    expect(writes).toEqual([
      { method: 'PATCH', path: `/guilds/${GUILD}/roles/${ROLE}`, body: { name: 'Event' } },
      { method: 'POST', path: `/guilds/${GUILD}/roles`, body: { name: 'New', permissions: '0', color: 0xe67e22 } },
    ]);
  });

  it('reports the same in a dry run, changing nothing', async () => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ dryRun: true, roles: [byCid([CID_VATUSA, CID_OTHER])] });
    expect(roles[0]).toEqual({ key: 'event', roleId: ROLE, role: 'found', added: [OTHER], removed: [], notInServer: [], cids: { noAccount: [], notInServer: [], failed: [CID_VATUSA] } });
    expect(asked()).toEqual([]);
  });

  it('still adds to a role that is not exclusive', async () => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_OTHER], { exclusive: false })] });
    expect(roles[0]).toMatchObject({ added: [OTHER], removed: [], cids: { failed: [CID_VATUSA] } });
    expect(asked()).toEqual([gave(OTHER)]);
  });

  it('is reported beside a Discord refusal, which is the only error', async () => {
    outside({ ...server(), forbidden: [OTHER] }, [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid([CID_VATUSA, CID_OTHER])] });
    expect(roles[0]).toMatchObject({ added: [], removed: [], error: expect.stringContaining('Missing Permissions'), cids: { failed: [CID_VATUSA] } });
    expect(asked()).toEqual([gave(OTHER)]);
  });

  it('is reported when larry cannot list members', async () => {
    outside({ members: null }, [CID_VATUSA]);
    const { canSeeMembers, roles } = await sync({ roles: [byCid([CID_VATUSA, CID_OTHER])] });
    expect(canSeeMembers).toBe(false);
    expect(roles[0]).toMatchObject({ added: [OTHER], removed: [], cids: { noAccount: [], notInServer: [], failed: [CID_VATUSA] } });
  });

  it('removes again in the next call, once the lookup answers', async () => {
    outside(server(), [CID_VATUSA]);
    await sync({ roles: [byCid([CID_VATUSA])] });
    outside(server());
    const { roles } = await sync({ roles: [byCid([CID_VATUSA])] });
    expect(roles[0]).toMatchObject({ added: [], removed: [STRANGER], cids: { failed: [] } });
    expect(asked()).toEqual([took(STRANGER)]);
  });

  it('is logged once a call, each reason once, and nothing is posted to the error channel', async () => {
    const reports = withErrorChannel();
    outside(server(), [CID_VATUSA, CID_OTHER]);
    await sync({ roles: [byCid([CID_VATUSA, CID_OTHER, CID_NONE]), byCid([CID_VATUSA], second)] });
    expect(vi.mocked(console.warn).mock.calls).toEqual([["syncRoles: 2 of 3 CIDs couldn't be looked up, so the entries listing them remove nobody: VATUSA answered 503"]]);
    expect(console.error).not.toHaveBeenCalled();
    expect(await reports()).toEqual([]);
    expect(asked()).toEqual([]);
  });
});

describe("the log line of lookups that fail", () => {
  // CIDs of a digit or two, and what a failure's text could carry.
  const CIDS = ['7', '42'];
  const PRIVATE = ['7', '42', 'Jane', 'jane@example.com', 'secret-token', VATUSA_ONLY];
  const TEXT = `Jane Doe <jane@example.com> CID 42 secret-token ${VATUSA_ONLY}`;

  /** identity throws `thrown` for everyone. */
  const identityThrows = (thrown: unknown) => {
    env.IDENTITY.fetch = (async () => {
      throw thrown;
    }) as never;
  };

  /** identity gives a token, then answers every lookup with this. */
  const identityAnswers = (answer: () => Response) => {
    const { fetch } = env.IDENTITY;
    env.IDENTITY.fetch = (async (input: string, init: RequestInit) => (input.includes('/oauth/token') ? fetch(input, init) : answer())) as never;
  };

  /** VATUSA answers every per-user lookup with this. */
  const vatusaAnswers = (body: string) => {
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (url.includes('/v2/user/') ? new Response(body) : fetch(url, init)));
  };

  const error = (message: unknown, extra: object = {}) => Object.defineProperties(new Error(), { message: { value: message }, ...Object.getOwnPropertyDescriptors(extra) });

  class JaneDoeError extends Error {}

  const cases: [string, string, () => void][] = [
    ['VATUSA answering an error', 'VATUSA answered 503', () => outside({ members: [holder(STRANGER, ROLE)] }, CIDS)],
    ['identity refusing a token', 'identity answered 503', () => (env.IDENTITY.down = true)],
    ['identity answering an error', 'identity answered 500', () => identityAnswers(() => new Response(TEXT, { status: 500 }))],
    ["identity's answer about a Discord ID being an error", 'identity answered 502', () => identityThrows(new Error("identity's GET /api/users?discord_id answered 502"))],
    ["identity's body not being JSON", 'SyntaxError', () => identityAnswers(() => new Response(TEXT))],
    ["VATUSA's body not being JSON", 'SyntaxError', () => vatusaAnswers(TEXT)],
    ["VATUSA's record having no CID", 'Error', () => vatusaAnswers('{}')],
    ['a network failure', 'TypeError', () => identityThrows(new TypeError(TEXT))],
    ['a timeout', 'DOMException', () => identityThrows(new DOMException(TEXT, 'TimeoutError'))],
    ['an error with text of its own', 'Error', () => identityThrows(new Error(TEXT))],
    ['an error whose class or name names someone', 'Error', () => identityThrows(Object.assign(new JaneDoeError(TEXT), { name: 'Jane' }))],
    ['an error with a constructor of its own', 'Error', () => identityThrows(error('', { constructor: { name: 'Jane' } }))],
    ["text after one of larry's own messages", 'Error', () => identityThrows(new Error(`identity's GET /api/users/42 answered 503 ${TEXT}`))],
    ["a line after one of larry's own messages", 'Error', () => identityThrows(new Error("VATUSA's /user/42 answered 503\nJane"))],
    ["text before one of larry's own messages", 'Error', () => identityThrows(new Error("Jane: VATUSA's /user/42 answered 503"))],
    ["another path in one of larry's own messages", 'Error', () => identityThrows(new Error("VATUSA's /user/Jane answered 503"))],
    ['a status that is none', 'Error', () => identityThrows(new Error("VATUSA's /user/42 answered 742"))],
    ['a message that is no string', 'Error', () => identityThrows(error({ toString: () => TEXT }))],
    ['a message that throws', 'unknown error', () => identityThrows(error('', { get message() { throw new Error(TEXT); } }))],
    ['a null-prototype object', 'unknown error', () => identityThrows(Object.assign(Object.create(null), { message: TEXT }))],
    ['an object whose prototype cannot be read', 'unknown error', () => identityThrows(new Proxy({}, { getPrototypeOf: () => { throw new Error(TEXT); } }))],
    ['a string', 'unknown error', () => identityThrows(TEXT)],
    ["a string like one of larry's own messages", 'unknown error', () => identityThrows("VATUSA's /user/42 answered 503")],
    ['a number', 'unknown error', () => identityThrows(42)],
    ['a symbol', 'unknown error', () => identityThrows(Symbol('Jane'))],
    ['undefined', 'unknown error', () => identityThrows(undefined)],
    ['null', 'unknown error', () => identityThrows(null)],
    ['a plain object', 'unknown error', () => identityThrows({ message: TEXT, name: 'Jane', toString: () => TEXT })],
  ];

  it.each(cases)('names no one and quotes nothing, and the call goes on, for %s', async (_, label, fail) => {
    outside({ members: [holder(STRANGER, ROLE)] });
    fail();
    const { roles } = await sync({ roles: [byCid(CIDS)] });
    expect(roles[0]).toEqual({ key: 'event', roleId: ROLE, role: 'found', added: [], removed: [], notInServer: [], cids: { noAccount: [], notInServer: [], failed: CIDS } });
    expect(vi.mocked(console.warn).mock.calls).toEqual([[`syncRoles: 2 of 2 CIDs couldn't be looked up, so the entries listing them remove nobody: ${label}`]]);
    const line = String(vi.mocked(console.warn).mock.calls[0]);
    for (const text of PRIVATE) expect(line).not.toContain(text);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each(cases)('is all that is posted to the error channel, for %s', async (_, label, fail) => {
    const reports = withErrorChannel();
    outside({ members: [holder(STRANGER, ROLE)] });
    fail();
    await sync({ roles: [byCid(CIDS)] });
    expect(await reports()).toEqual([
      expect.objectContaining({
        body: {
          content: `⚠️ **Larry worker**\n\`\`\`\nsyncRoles: 2 of 2 CIDs couldn't be looked up, so the entries listing them remove nobody: ${label}\n\`\`\``,
          allowed_mentions: { parse: [] },
        },
      }),
    ]);
    const posted = JSON.stringify(await reports());
    for (const text of PRIVATE) expect(posted.replace(ERRORS, '')).not.toContain(text);
  });

  it('has each kind of failure once', async () => {
    outside({ members: [holder(STRANGER, ROLE)] }, CIDS);
    const { fetch } = env.IDENTITY;
    env.IDENTITY.fetch = (async (input: string, init: RequestInit) => (input.endsWith('/api/users/8') ? new Response(TEXT) : fetch(input, init))) as never;
    await sync({ roles: [byCid(['7', '8', '42'])] });
    expect(vi.mocked(console.warn).mock.calls).toEqual([["syncRoles: 3 of 3 CIDs couldn't be looked up, so the entries listing them remove nobody: VATUSA answered 503; SyntaxError"]]);
  });
});

describe('a call whose every lookup fails', () => {
  const second = { key: 'second', id: ROLE_2, name: 'Second' };
  const line = (failed: number, label = 'VATUSA answered 503') => `syncRoles: ${failed} of ${failed} CIDs couldn't be looked up, so the entries listing them remove nobody: ${label}`;
  const posted = (text: string) => [expect.objectContaining({ body: expect.objectContaining({ content: expect.stringContaining(text) }) })];

  it.each([
    ['in one entry', [byCid([CID_VATUSA, CID_OTHER])], 2],
    ['for a single CID', [byCid([CID_VATUSA])], 1],
    ['across entries, with leading zeros', [byCid([CID_VATUSA]), byCid([CID_OTHER, `0${CID_VATUSA}`], second)], 2],
    ['beside an entry by Discord ID and an empty list', [byCid([CID_VATUSA]), { key: 'second', name: 'Second', members: [LINKED], exclusive: false }, byCid([], { key: 'third', id: ROLE_3, name: 'Third' })], 1],
  ])('is posted to the error channel once, and succeeds: %s', async (_, roles, failed) => {
    const reports = withErrorChannel();
    outside({ members: [holder(STRANGER, ROLE, ROLE_2)] }, [CID_VATUSA, CID_OTHER]);
    const result = await sync({ roles });
    for (const role of result.roles) expect(role).toMatchObject({ removed: [] });
    for (const role of result.roles) expect(role.error).toBeUndefined();
    expect(await reports()).toEqual(posted(line(failed)));
  });

  it('is posted in a dry run', async () => {
    const reports = withErrorChannel();
    outside({ members: [] }, [CID_VATUSA]);
    expect((await sync({ dryRun: true, roles: [byCid([CID_VATUSA])] })).dryRun).toBe(true);
    expect(await reports()).toEqual(posted(line(1)));
  });

  it('is posted once while the outage lasts, however many CIDs each call has', async () => {
    const reports = withErrorChannel();
    outside({ members: [] }, [CID_VATUSA, CID_OTHER]);
    await sync({ roles: [byCid([CID_VATUSA])] });
    await sync({ roles: [byCid([CID_VATUSA, CID_OTHER])] });
    expect(await reports()).toEqual(posted(line(1)));
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(2);
  });

  it('is posted with what the call goes on to throw, in one message', async () => {
    const reports = withErrorChannel();
    outside({ members: [] }, [CID_VATUSA]);
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (url.endsWith('/roles') ? new Response('{"message":"Down"}', { status: 500 }) : fetch(url, init)));
    await expect(sync({ roles: [byCid([CID_VATUSA])] })).rejects.toThrow('Discord refused: 500');
    expect(await reports()).toEqual([expect.objectContaining({ body: expect.objectContaining({ content: expect.stringMatching(/1 of 1 CIDs[^]*syncRoles\(\) failed: [^]*Discord refused: 500/) }) })]);
  });

  it.each([
    ['one CID has no account', [byCid([CID_VATUSA, CID_NONE])]],
    ['one CID is placed', [byCid([CID_OTHER, CID_LINKED, CID_VATUSA])]],
    ['another entry has a CID that is placed', [byCid([CID_VATUSA]), byCid([CID_LINKED], second)]],
    ['nobody was looked up', [byCid([]), { key: 'second', name: 'Second', members: [LINKED], exclusive: false }]],
    ['there are no entries', []],
  ])('is all that is posted: nothing is when %s', async (_, roles) => {
    const reports = withErrorChannel();
    outside({ members: [holder(STRANGER, ROLE)] }, [CID_VATUSA, CID_OTHER]);
    await sync({ roles });
    expect(await reports()).toEqual([]);
  });
});

describe('two entries that reach one role', () => {
  const TAKEN = 'Another entry in this call already has this role';
  /** ROLE's holders are someone no entry lists and VATUSA_ONLY; OTHER holds nothing. */
  const server = (extra: Server = {}): Server => ({ members: [holder(VATUSA_ONLY, ROLE), holder(OTHER), holder(STRANGER, ROLE)], ...extra });
  const refused = (key: string) => ({ key, roleId: null, role: 'found', added: [], removed: [], notInServer: [], error: TAKEN });
  const noCids = { noAccount: [], notInServer: [], failed: [] };
  /** ROLE by its ID, under a name of its own. */
  const again = (extra: object) => ({ key: 'again', id: ROLE, name: 'Again', exclusive: true, ...extra });

  it.each([
    ['both by CID', { memberCids: [CID_VATUSA] }, { memberCids: [CID_OTHER] }],
    ['by CID, then by Discord ID', { memberCids: [CID_VATUSA] }, { members: [OTHER] }],
    ['by Discord ID, then by CID', { members: [VATUSA_ONLY] }, { memberCids: [CID_OTHER] }],
    ['both by Discord ID', { members: [VATUSA_ONLY] }, { members: [OTHER] }],
  ])('refuse the second, which changes nothing, with the first as it would be alone: %s', async (_, first, second) => {
    for (const dryRun of [true, false]) {
      outside(server());
      const { roles } = await sync({ dryRun, roles: [{ key: 'event', id: ROLE, name: 'Event', exclusive: true, ...first }, again({ rename: true, ...second })] });
      expect(roles).toEqual([
        { key: 'event', roleId: ROLE, role: 'found', added: [], removed: [STRANGER], notInServer: [], ...('memberCids' in first ? { cids: noCids } : {}) },
        { ...refused('again'), ...('memberCids' in second ? { cids: noCids } : {}) },
      ]);
      expect(asked()).toEqual(dryRun ? [] : [took(STRANGER)]);
    }
  });

  it.each([
    ['the first by ID and the second by name', [{ key: 'event', id: ROLE, name: 'Elsewhere' }, { key: 'again', name: 'Event' }]],
    ['the first by name and the second by ID', [{ key: 'event', name: 'Event' }, { key: 'again', id: ROLE, name: 'Again' }]],
  ])('refuse the second with %s', async (_, [first, second]) => {
    outside(server());
    const { roles } = await sync({ roles: [{ ...first, memberCids: [CID_VATUSA], exclusive: true }, { ...second, memberCids: [CID_OTHER], exclusive: true }] });
    expect(roles).toEqual([expect.objectContaining({ roleId: ROLE, removed: [STRANGER] }), { ...refused('again'), cids: noCids }]);
    expect(asked()).toEqual([took(STRANGER)]);
  });

  it('refuse the second when the first renamed the role', async () => {
    for (const dryRun of [true, false]) {
      outside(server());
      const { roles } = await sync({ dryRun, roles: [byCid([CID_VATUSA], { name: 'Renamed', rename: true }), again({ memberCids: [CID_OTHER], rename: true })] });
      expect(roles).toEqual([expect.objectContaining({ roleId: ROLE, renamedFrom: 'Event', removed: [STRANGER] }), { ...refused('again'), cids: noCids }]);
      expect(asked()).toEqual(dryRun ? [] : [`PATCH roles/${ROLE}`, took(STRANGER)]);
    }
  });

  it('refuse the second when the first created the role', async () => {
    const CREATED = '600000000000000099';
    outside(server());
    const { roles } = await sync({ roles: [byCid([CID_VATUSA], { id: null, name: 'New' }), again({ id: CREATED, memberCids: [CID_OTHER] })] });
    expect(roles).toEqual([expect.objectContaining({ roleId: CREATED, role: 'created', added: [VATUSA_ONLY] }), { ...refused('again'), cids: noCids }]);
    expect(asked()).toEqual(['POST roles', gave(VATUSA_ONLY, CREATED)]);
  });

  it.each([
    ['rename it', [ROLE], byCid([CID_VATUSA], { name: 'Renamed', rename: true }), [`PATCH roles/${ROLE}`]],
    ['give it', [OTHER], byCid([CID_OTHER]), [gave(OTHER)]],
    ['take it', [STRANGER], byCid([CID_VATUSA]), [took(STRANGER)]],
  ])('refuse the second when Discord would not let the first %s', async (_, forbidden, first, writesAsked) => {
    outside(server({ forbidden }));
    const { roles } = await sync({ roles: [first, again({ memberCids: [CID_VATUSA, CID_OTHER] })] });
    expect(roles).toEqual([expect.objectContaining({ roleId: ROLE, error: expect.stringContaining('Missing Permissions') }), { ...refused('again'), cids: noCids }]);
    expect(asked()).toEqual(writesAsked);
  });

  it('refuse every one after the first, and the call goes on', async () => {
    outside({ members: [holder(STRANGER, ROLE, ROLE_2)] });
    const third = { ...again({ members: [] }), key: 'third', name: 'Third time' };
    const { roles } = await sync({ roles: [byCid([]), again({ memberCids: [] }), third, byCid([], { key: 'second', id: ROLE_2, name: 'Second' })] });
    expect(roles).toEqual([
      expect.objectContaining({ key: 'event', removed: [STRANGER] }),
      { ...refused('again'), cids: noCids },
      refused('third'),
      expect.objectContaining({ key: 'second', removed: [STRANGER] }),
    ]);
    expect(asked()).toEqual([took(STRANGER), took(STRANGER, ROLE_2)]);
  });

  it('remove nobody when the first has a lookup that fails', async () => {
    for (const dryRun of [true, false]) {
      outside(server(), [CID_VATUSA]);
      const { roles } = await sync({ dryRun, roles: [byCid([CID_VATUSA]), again({ memberCids: [CID_OTHER] })] });
      expect(roles).toEqual([
        { key: 'event', roleId: ROLE, role: 'found', added: [], removed: [], notInServer: [], cids: { ...noCids, failed: [CID_VATUSA] } },
        { ...refused('again'), cids: noCids },
      ]);
      expect(asked()).toEqual([]);
    }
  });

  // The second entry is refused whole, so its list, looked up or not, has no say in who the first removes.
  it('leave the second, with a lookup that fails, touching nothing, and the first going by its own list', async () => {
    outside(server(), [CID_VATUSA]);
    const { roles } = await sync({ roles: [byCid([CID_OTHER]), again({ memberCids: [CID_VATUSA, CID_OTHER] })] });
    expect(roles).toEqual([
      { key: 'event', roleId: ROLE, role: 'found', added: [OTHER], removed: [VATUSA_ONLY, STRANGER], notInServer: [], cids: noCids },
      { ...refused('again'), cids: { ...noCids, failed: [CID_VATUSA] } },
    ]);
    expect(asked()).toEqual([gave(OTHER), took(VATUSA_ONLY), took(STRANGER)]);
  });

  it('say the same of a role larry refuses for both', async () => {
    outside(server({ roles: [{ id: ROLE, name: 'Event', permissions: String(1n << 3n) }] }));
    const { roles } = await sync({ roles: [byCid([CID_VATUSA]), again({ members: [OTHER] })] });
    for (const result of roles) expect(result).toMatchObject({ roleId: null, added: [], removed: [], error: expect.stringContaining('moderation permissions') });
    expect(asked()).toEqual([]);
  });
});

describe('a members entry', () => {
  it('adds, removes and reports by Discord ID, looking nobody up and with no cids, alone or beside an entry by CID', async () => {
    const byId = { key: 'second', id: ROLE_2, name: 'Second', members: [VATUSA_ONLY, LINKED], exclusive: true };
    const expected = { key: 'second', roleId: ROLE_2, role: 'found', added: [VATUSA_ONLY], removed: [STRANGER], notInServer: [LINKED] };

    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE_2)] });
    expect((await sync({ roles: [byId] })).roles).toEqual([expected]);
    expect(asked()).toEqual([gave(VATUSA_ONLY, ROLE_2), took(STRANGER, ROLE_2)]);
    expect(env.IDENTITY.apiCalls).toEqual([]);
    expect(vatusaCalls).toEqual([]);

    outside({ members: [holder(VATUSA_ONLY), holder(STRANGER, ROLE_2)] });
    const { roles } = await sync({ roles: [byId, byCid([CID_VATUSA])] });
    expect(roles[0]).toEqual(expected);
    expect(roles[1]).toMatchObject({ added: [VATUSA_ONLY], cids: { noAccount: [], notInServer: [], failed: [] } });
  });

  const deprecations = () => vi.mocked(console.warn).mock.calls.map((args) => args.join(' ')).filter((line) => line.startsWith('deprecated'));
  const byId = (members: string[], key = 'second', name = 'Second') => ({ key, name, members, exclusive: false });

  it('logs once a call, with no ID, however many entries have members, and nothing is posted to the error channel', async () => {
    const reports = withErrorChannel();
    const line = 'deprecated: syncRoles() by Discord ID';
    outside({ members: [holder(VATUSA_ONLY), holder(LINKED)] });
    await sync({ roles: [byId([VATUSA_ONLY, LINKED]), byCid([CID_VATUSA]), byId([VATUSA_ONLY], 'third', 'Third')] });
    expect(deprecations()).toEqual([line]);
    expect(await reports()).toEqual([]);
    const changes = [gave(VATUSA_ONLY, ROLE_2), gave(LINKED, ROLE_2), gave(VATUSA_ONLY), gave(VATUSA_ONLY, ROLE_3)];
    expect(asked()).toEqual(changes);

    await sync({ dryRun: true, roles: [byId([VATUSA_ONLY])] });
    expect(deprecations()).toEqual([line, line]);
    expect(await reports()).toEqual([]);
    expect(asked()).toEqual(changes);
  });

  // What the checks for no report above would see if there were one.
  it('posts to the error channel only what the call throws', async () => {
    const reports = withErrorChannel();
    await expect(sync({ roles: [byId(['bob'])] })).rejects.toThrow("isn't a Discord user ID");
    expect(await reports()).toEqual([expect.objectContaining({ body: expect.objectContaining({ content: expect.stringContaining('syncRoles() failed') }) })]);
  });

  it("doesn't log for memberCids, an empty members list, which names nobody, or deleteRoles()", async () => {
    outside({ members: [holder(VATUSA_ONLY)] });
    await sync({ roles: [byCid([CID_VATUSA]), byId([])] });
    await sync({ roles: [] });
    await larry.deleteRoles({ ids: [ROLE_3] });
    expect(deprecations()).toEqual([]);
  });

  it.each([[null], [undefined], [{}], [{ roles: 'event' }]])('a request with no list of roles is refused, logging and looking up nothing: %j', async (request) => {
    await expect(sync(request as never)).rejects.toThrow('Expected { roles: [...] }');
    expect(deprecations()).toEqual([]);
    nothingDone();
  });

  it('is refused when it is no object, its members is no list, or a member is no Discord ID', async () => {
    await expect(sync({ roles: [null] })).rejects.toThrow('Every role needs a key');
    await expect(sync({ roles: [{ ...byId([]), members: null }] })).rejects.toThrow('Role "second" needs a members list');
    await expect(sync({ roles: [byId(['bob'])] })).rejects.toThrow(`Role "second": "bob" isn't a Discord user ID`);
    nothingDone();
  });
});

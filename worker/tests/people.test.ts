import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Larry from '../src/index';
import type { RoleSyncMessage } from '../src/role-sync';
import type { VatusaRecord } from '../src/vatusa';
import { fakeKv, fakeQueue } from './fake-cloudflare';
import { GUILD, LARRY, type Write } from './fake-discord';
import { identityEnv, idUser } from './fake-identity';
import { fakeSource } from './fake-source';
import { fakeVatusaAndDiscord } from './fake-vatusa';
import { lists, record } from './vatusa-records';

/** People named by CID in larry's message methods, driven through its RPC surface. */

// On VATUSA as VATUSA_ONLY; linked NOBODY's account in identity.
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
// Neither VATUSA nor identity knows them.
const CID_UNKNOWN = '1999999';

const EVENTS = '300000000000000002';

const zid: VatusaRecord[] = [
  record({ cid: Number(CID_VATUSA), discord_id: VATUSA_ONLY }),
  record({ cid: Number(CID_LINKED), discord_id: STALE }),
  record({ cid: Number(CID_NONE) }),
  record({ cid: Number(CID_TAKEN), discord_id: LINKED }),
  record({ cid: Number(CID_SHARED_A), discord_id: SHARED }),
  record({ cid: Number(CID_SHARED_B), discord_id: SHARED }),
];

/** VATUSA's lists, with someone on each so a run isn't skipped. */
const vatusaLists = () =>
  lists(
    {
      ZID: zid,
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
    SEND_CHANNELS: `events:${EVENTS}`,
    CHANNEL_CATEGORIES: 'training:310000000000000001',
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

/** VATUSA and Discord as the tests have them, with 503 from VATUSA for any path in `failing`. */
function outside(failing: string[] = []) {
  writes = fakeVatusaAndDiscord(vatusaLists(), { roles: [], members: [{ user: { id: LARRY }, roles: [] }] }, failing).writes;
}

/** A role sync run, so the newest run's lists are kept. */
const cron = () => larry.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController);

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

describe('enqueueDirect by CID', () => {
  const dm = (userId: string) => ({ target: { userId }, message: { content: 'psst', embeds: undefined, allowed_mentions: { parse: ['users'] } } });

  it("queues to the linked account, which wins over VATUSA's", async () => {
    expect(await larry.enqueueDirect({ cid: CID_LINKED, content: 'psst' })).toBe('queued');
    expect(env.LARRY_QUEUE.sent).toEqual([dm(LINKED)]);
  });

  it("queues to VATUSA's account when nothing is linked, from a run's lists or the lookup", async () => {
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).toBe('queued');
    await cron();
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).toBe('queued');
    expect(env.LARRY_QUEUE.sent).toEqual([dm(VATUSA_ONLY), dm(VATUSA_ONLY)]);
  });

  it.each([
    ['no Discord ID anywhere', CID_NONE],
    ['a CID nobody knows', CID_UNKNOWN],
    ['an account another member has linked', CID_TAKEN],
    ['a Discord ID VATUSA gives to two CIDs', CID_SHARED_A],
  ])("answers 'no-account' and queues nothing for %s", async (_, cid) => {
    await cron();
    expect(await larry.enqueueDirect({ cid, content: 'psst' })).toBe('no-account');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
  });

  it('refuses both and neither', async () => {
    await expect(larry.enqueueDirect({ userId: VATUSA_ONLY, cid: CID_VATUSA, content: 'psst' } as never)).rejects.toThrow('Give a userId or a cid');
    await expect(larry.enqueueDirect({ content: 'psst' } as never)).rejects.toThrow('Give a userId or a cid');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
  });

  it.each([['abc'], [''], ['12345678901'], ['-1'], ['1000001\n'], [1000001], [null], [{}]])('refuses a malformed CID: %j', async (cid) => {
    await expect(larry.enqueueDirect({ cid, content: 'psst' } as never)).rejects.toThrow(`"${cid}" isn't a CID`);
    expect(env.LARRY_QUEUE.sent).toEqual([]);
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });

  it('refuses a bad message before looking anyone up, account or not', async () => {
    for (const cid of [CID_VATUSA, CID_NONE]) await expect(larry.enqueueDirect({ cid })).rejects.toThrow('A message needs content or at least one embed');
    await expect(larry.enqueueDirect(null as never)).rejects.toThrow('Expected a message object');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });

  it("throws and queues nothing when identity can't be reached", async () => {
    env.IDENTITY.down = true;
    await expect(larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).rejects.toThrow('answered 503');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
  });

  it("throws and queues nothing when VATUSA can't be reached and no run's lists have them", async () => {
    outside([`/user/${CID_VATUSA}`]);
    await expect(larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).rejects.toThrow('answered 503');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
  });

  it('takes a userId as before, asking nobody', async () => {
    env.IDENTITY.down = true;
    expect(await larry.enqueueDirect({ userId: STALE, content: 'psst' })).toBe('queued');
    expect(env.LARRY_QUEUE.sent).toEqual([dm(STALE)]);
    await expect(larry.enqueueDirect({ userId: 'bob', content: 'psst' })).rejects.toThrow(`"bob" isn't a Discord user ID`);
    expect(env.LARRY_QUEUE.sent).toHaveLength(1);
  });
});

describe('sendDirect', () => {
  it('still takes a userId only', async () => {
    await expect(larry.sendDirect({ cid: CID_VATUSA, content: 'psst' } as never)).rejects.toThrow(`"undefined" isn't a Discord user ID`);
    expect(writes).toEqual([]);
  });
});

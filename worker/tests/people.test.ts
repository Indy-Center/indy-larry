import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEdit } from '../src/client/api';
import { resetErrorMemory } from '../src/errors';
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
let vatusaCalls: string[];

/** VATUSA and Discord as the tests have them, with 503 from VATUSA for any path in `failing`. */
function outside(failing: string[] = []) {
  ({ writes, vatusaCalls } = fakeVatusaAndDiscord(vatusaLists(), { roles: [], members: [{ user: { id: LARRY }, roles: [] }] }, failing));
}

/** Neither identity nor VATUSA was asked about anyone. */
function askedNobody() {
  expect(env.IDENTITY.apiCalls).toEqual([]);
  expect(vatusaCalls).toEqual([]);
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

  it("queues to VATUSA's account when nothing is linked, from a run's lists", async () => {
    await cron();
    outside([`/user/${CID_VATUSA}`]);
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).toBe('queued');
    expect(env.LARRY_QUEUE.sent).toEqual([dm(VATUSA_ONLY)]);
    expect(vatusaCalls).toEqual([]);
  });

  it("queues to VATUSA's account when nothing is linked, from VATUSA's lookup when no run's lists are kept", async () => {
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).toBe('queued');
    expect(env.LARRY_QUEUE.sent).toEqual([dm(VATUSA_ONLY)]);
    expect(vatusaCalls).toEqual([`/user/${CID_VATUSA}`]);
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
    askedNobody();
  });

  it('refuses a bad message before looking anyone up, account or not', async () => {
    for (const cid of [CID_VATUSA, CID_NONE]) await expect(larry.enqueueDirect({ cid })).rejects.toThrow('A message needs content or at least one embed');
    await expect(larry.enqueueDirect(null as never)).rejects.toThrow('Expected a message object');
    expect(env.LARRY_QUEUE.sent).toEqual([]);
    askedNobody();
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

/** send() and enqueue() as the same test sees them: the call, and the messages Discord or the queue was handed. */
const channelMethods = [
  ['send', { call: (request: object) => larry.send(request as never), sent: () => writes.map((write) => write.body) }],
  ['enqueue', { call: (request: object) => larry.enqueue(request as never), sent: () => (env.LARRY_QUEUE.sent as { message: unknown }[]).map((job) => JSON.parse(JSON.stringify(job.message))) }],
] as const;

describe.each(channelMethods)('%s with mentionCids', (_, { call, sent }) => {
  const nothingSent = () => {
    expect(writes).toEqual([]);
    expect(env.LARRY_QUEUE.sent).toEqual([]);
  };

  it('pings each placed person once, on a line before the content, and leaves out the unplaced', async () => {
    await call({ channel: 'events', content: 'Hello', mentionCids: [CID_LINKED, CID_NONE, CID_VATUSA, CID_LINKED, CID_UNKNOWN, CID_TAKEN] });
    expect(sent()).toEqual([{ content: `<@${LINKED}> <@${VATUSA_ONLY}>\nHello`, allowed_mentions: { parse: [], users: [LINKED, VATUSA_ONLY] } }]);
  });

  it('mentions an account once when two CIDs are placed on it', async () => {
    // With no run's lists kept, only the per-user lookups answer, and neither shows the other CID.
    await call({ channel: 'events', content: 'Hello', mentionCids: [CID_SHARED_A, CID_SHARED_B, `0${CID_SHARED_A}`] });
    expect(sent()).toEqual([{ content: `<@${SHARED}>\nHello`, allowed_mentions: { parse: [], users: [SHARED] } }]);
  });

  it("leaves out a Discord ID VATUSA's lists give to two CIDs", async () => {
    await cron();
    await call({ channel: 'events', content: 'Hello', mentionCids: [CID_SHARED_A, CID_VATUSA] });
    expect(sent()).toEqual([{ content: `<@${VATUSA_ONLY}>\nHello`, allowed_mentions: { parse: [], users: [VATUSA_ONLY] } }]);
  });

  it("lets nothing else in the content ping", async () => {
    const content = `@everyone @here <@&600000000000000001> <@${STALE}>`;
    await call({ channel: 'events', content, mentionCids: [CID_VATUSA] });
    expect(sent()).toEqual([{ content: `<@${VATUSA_ONLY}>\n${content}`, allowed_mentions: { parse: [], users: [VATUSA_ONLY] } }]);
  });

  it.each([['an empty list', []], ['a list where nobody is placed', [CID_NONE, CID_UNKNOWN]]])('pings nobody and adds no line for %s', async (_, mentionCids) => {
    await call({ channel: 'events', content: `Hello <@${STALE}> @everyone`, mentionCids });
    expect(sent()).toEqual([{ content: `Hello <@${STALE}> @everyone`, allowed_mentions: { parse: [], users: [] } }]);
  });

  it('puts the mentions alone as the content of a message with only embeds', async () => {
    await call({ channel: 'events', embeds: [{ title: 'FNO' }], mentionCids: [CID_VATUSA] });
    await call({ channel: 'events', embeds: [{ title: 'FNO' }], mentionCids: [CID_NONE] });
    expect(sent()).toEqual([
      { content: `<@${VATUSA_ONLY}>`, embeds: [{ title: 'FNO' }], allowed_mentions: { parse: [], users: [VATUSA_ONLY] } },
      { embeds: [{ title: 'FNO' }], allowed_mentions: { parse: [], users: [] } },
    ]);
  });

  it('keeps the buttons', async () => {
    await call({ channel: 'events', content: 'Hello', buttons: [{ label: 'Go', url: 'https://a.test/' }], mentionCids: [CID_VATUSA] });
    expect(sent()).toEqual([expect.objectContaining({ components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Go', url: 'https://a.test/' }] }] })]);
  });

  it('holds the mentions and the content together to 2000 characters', async () => {
    // `<@`, an 18-digit ID, `>` and the new line are 22.
    await call({ channel: 'events', content: 'x'.repeat(1978), mentionCids: [CID_VATUSA] });
    expect((sent()[0] as { content: string }).content).toHaveLength(2000);
    await expect(call({ channel: 'events', content: 'x'.repeat(1979), mentionCids: [CID_VATUSA] })).rejects.toThrow('Message content is limited to 2000 characters');
    expect(sent()).toHaveLength(1);
  });

  it('refuses allowedMentions as well, even for an empty list', async () => {
    for (const mentionCids of [[CID_VATUSA], []]) {
      await expect(call({ channel: 'events', content: 'Hello', mentionCids, allowedMentions: { parse: [] } })).rejects.toThrow('Give mentionCids or allowedMentions, not both');
    }
    nothingSent();
  });

  it.each([[CID_VATUSA], [null], [{}], [['abc']], [['']], [['12345678901']], [[1000001]], [[CID_VATUSA, null]]])('refuses a malformed list: %j', async (mentionCids) => {
    await expect(call({ channel: 'events', content: 'Hello', mentionCids })).rejects.toThrow('mentionCids must be a list of CIDs, as digit strings');
    nothingSent();
    askedNobody();
  });

  it('refuses a bad message before looking anyone up, mentions standing in for neither content nor embeds', async () => {
    await expect(call({ channel: 'nope', content: 'Hello', mentionCids: [CID_VATUSA] })).rejects.toThrow('Unknown channel "nope"');
    await expect(call({ channel: 'events', mentionCids: [CID_VATUSA] })).rejects.toThrow('A message needs content or at least one embed');
    await expect(call({ channel: 'events', content: 5, mentionCids: [CID_VATUSA] })).rejects.toThrow('content must be a string');
    nothingSent();
    askedNobody();
  });

  it("throws and sends nothing when identity can't be reached", async () => {
    env.IDENTITY.down = true;
    await expect(call({ channel: 'events', content: 'Hello', mentionCids: [CID_VATUSA] })).rejects.toThrow('answered 503');
    nothingSent();
  });

  it("throws and sends nothing when VATUSA can't be reached for one of them", async () => {
    outside([`/user/${CID_VATUSA}`]);
    await expect(call({ channel: 'events', content: 'Hello', mentionCids: [CID_LINKED, CID_VATUSA] })).rejects.toThrow('answered 503');
    nothingSent();
  });

  it('without mentionCids is as before, asking nobody', async () => {
    env.IDENTITY.down = true;
    await call({ channel: 'events', content: `Hello <@${STALE}>` });
    await call({ channel: 'events', content: 'Hello', allowedMentions: { users: [STALE] }, mentionCids: undefined });
    expect(sent()).toEqual([
      { content: `Hello <@${STALE}>`, allowed_mentions: { parse: ['users'] } },
      { content: 'Hello', allowed_mentions: { users: [STALE] } },
    ]);
    await expect(call(null as never)).rejects.toThrow('Expected a message object');
  });
});

describe('edits with mentionCids', () => {
  const edit = { channel: 'events', messageId: '555555555555555555', content: 'Hello', mentionCids: [CID_VATUSA] };

  it('place nobody and ping nobody', async () => {
    await larry.editMessage(edit);
    await larry.enqueueEdit(edit);
    expect(writes).toEqual([expect.objectContaining({ method: 'PATCH', body: { content: 'Hello', allowed_mentions: { parse: [] } } })]);
    expect(env.LARRY_QUEUE.sent).toEqual([expect.objectContaining({ message: expect.objectContaining({ content: 'Hello', allowed_mentions: { parse: [] } }) })]);
    askedNobody();
  });

  // Checked by `npm run typecheck`, not by a test.
  // @ts-expect-error mentionCids is send()'s and enqueue()'s.
  void ({ channel: 'events', messageId: '555555555555555555', content: 'Hello', mentionCids: [] } satisfies ChannelEdit);
});

describe('deprecated Discord IDs', () => {
  const ROOM = '700000000000000002';
  const messageId = '555555555555555555';
  const deprecations = () => vi.mocked(console.warn).mock.calls.map((args) => args.join(' ')).filter((line) => line.startsWith('deprecated'));

  const DM = '700000000000000003';

  /** The server with a room sendToChannel() may post to, and a DM channel for anyone larry opens one with. */
  function withRooms() {
    writes = fakeVatusaAndDiscord(vatusaLists(), { roles: [], members: [], channels: [{ id: ROOM, name: 'room', type: 0, parent_id: '310000000000000001', guild_id: GUILD }] }).writes;
    const fetched = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.endsWith('/users/@me/channels')) return fetched(url, init);
        writes.push({ method: 'POST', path: '/users/@me/channels', body: JSON.parse(init!.body as string) });
        return new Response(JSON.stringify({ id: DM }));
      }),
    );
  }

  type Body = { content: string; allowed_mentions: object };
  type Handed = { discord: object[]; queue: object[] };

  /** Everything Discord and the queue were handed, as JSON carries it. */
  const handed = (): Handed => JSON.parse(JSON.stringify({ discord: writes, queue: env.LARRY_QUEUE.sent }));
  const posts = (method: string, path: string) => (bodies: Body[]): Handed => ({ discord: bodies.map((body) => ({ method, path, body })), queue: [] });
  const jobs = (job: object) => (bodies: Body[]): Handed => ({ discord: [], queue: bodies.map((message) => ({ ...job, message })) });
  /** An edit pings nobody, whatever it was given. */
  const pingless = (expected: (bodies: Body[]) => Handed) => (bodies: Body[]) => expected(bodies.map((body) => ({ ...body, allowed_mentions: { parse: [] } })));

  /** Every method that takes a message: the call, and what Discord or the queue should be handed for the messages given. */
  const methods: [string, (message: object) => Promise<unknown>, (bodies: Body[]) => Handed][] = [
    ['send', (message) => larry.send({ channel: 'events', ...message }), posts('POST', `/channels/${EVENTS}/messages`)],
    ['enqueue', (message) => larry.enqueue({ channel: 'events', ...message }), jobs({ target: { channelId: EVENTS } })],
    ['editMessage', (message) => larry.editMessage({ channel: 'events', messageId, ...message }), pingless(posts('PATCH', `/channels/${EVENTS}/messages/${messageId}`))],
    ['enqueueEdit', (message) => larry.enqueueEdit({ channel: 'events', messageId, ...message }), pingless(jobs({ target: { channelId: EVENTS }, edit: messageId }))],
    ['sendToChannel', (message) => larry.sendToChannel({ channelId: ROOM, ...message }), posts('POST', `/channels/${ROOM}/messages`)],
    ['enqueueToChannel', (message) => larry.enqueueToChannel({ channelId: ROOM, ...message }), jobs({ target: { channelId: ROOM } })],
  ];
  const direct: typeof methods = [
    [
      'sendDirect',
      (message) => larry.sendDirect({ userId: STALE, ...message }),
      // The DM is opened before each post to it.
      (bodies) => ({
        discord: bodies.flatMap((body) => [
          { method: 'POST', path: '/users/@me/channels', body: { recipient_id: STALE } },
          { method: 'POST', path: `/channels/${DM}/messages`, body },
        ]),
        queue: [],
      }),
    ],
    ['enqueueDirect', (message) => larry.enqueueDirect({ userId: STALE, ...message }), jobs({ target: { userId: STALE } })],
  ];

  it.each(methods)('%s logs allowedMentions.users once, with no ID, and still works', async (method, call, expected) => {
    withRooms();
    await call({ content: 'Hello', allowedMentions: { users: [STALE, LINKED] } });
    expect(deprecations()).toEqual([`deprecated: ${method} by Discord ID`]);
    expect(handed()).toEqual(expected([{ content: 'Hello', allowed_mentions: { users: [STALE, LINKED] } }]));
  });

  it.each(direct)('%s logs userId once, with allowedMentions.users or not, and still works', async (method, call, expected) => {
    withRooms();
    const line = `deprecated: ${method} by Discord ID`;
    await call({ content: 'First' });
    expect(deprecations()).toEqual([line]);
    await call({ content: 'Second', allowedMentions: { users: [STALE] } });
    expect(deprecations()).toEqual([line, line]);
    expect(handed()).toEqual(
      expected([
        { content: 'First', allowed_mentions: { parse: ['users'] } },
        { content: 'Second', allowed_mentions: { users: [STALE] } },
      ]),
    );
  });

  it('logs allowedMentions.users on a DM by CID', async () => {
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst', allowedMentions: { users: [STALE] } })).toBe('queued');
    expect(deprecations()).toEqual(['deprecated: enqueueDirect by Discord ID']);
    expect(handed()).toEqual(jobs({ target: { userId: VATUSA_ONLY } })([{ content: 'psst', allowed_mentions: { users: [STALE] } }]));
  });

  it.each(methods)("%s doesn't log roles, parse, or no allowedMentions", async (_, call, expected) => {
    withRooms();
    await call({ content: 'First' });
    await call({ content: 'Second', allowedMentions: { parse: ['users', 'everyone'], roles: ['600000000000000001'] } });
    expect(deprecations()).toEqual([]);
    expect(handed()).toEqual(
      expected([
        { content: 'First', allowed_mentions: { parse: ['users'] } },
        { content: 'Second', allowed_mentions: { parse: ['users', 'everyone'], roles: ['600000000000000001'] } },
      ]),
    );
  });

  it.each(methods)("%s doesn't log an empty allowedMentions.users, which names nobody", async (_, call, expected) => {
    withRooms();
    await call({ content: 'Hello', allowedMentions: { parse: [], users: [] } });
    expect(deprecations()).toEqual([]);
    expect(handed()).toEqual(expected([{ content: 'Hello', allowed_mentions: { parse: [], users: [] } }]));
  });

  it("doesn't log cid or mentionCids", async () => {
    expect(await larry.enqueueDirect({ cid: CID_VATUSA, content: 'psst' })).toBe('queued');
    expect(await larry.enqueueDirect({ cid: CID_NONE, content: 'psst' })).toBe('no-account');
    await larry.send({ channel: 'events', content: 'Hello', mentionCids: [CID_VATUSA] });
    await larry.enqueue({ channel: 'events', content: 'Hello', mentionCids: [] });
    expect(deprecations()).toEqual([]);
    expect(handed()).toEqual({
      discord: [{ method: 'POST', path: `/channels/${EVENTS}/messages`, body: { content: `<@${VATUSA_ONLY}>\nHello`, allowed_mentions: { parse: [], users: [VATUSA_ONLY] } } }],
      queue: [
        { target: { userId: VATUSA_ONLY }, message: { content: 'psst', allowed_mentions: { parse: ['users'] } } },
        { target: { channelId: EVENTS }, message: { content: 'Hello', allowed_mentions: { parse: [], users: [] } } },
      ],
    });
  });

  it('is never reported to Discord as an error', async () => {
    resetErrorMemory();
    Object.assign(env, { ERROR_CHANNEL_ID: '300000000000000009' });
    await larry.enqueueDirect({ userId: STALE, content: 'psst' });
    await larry.send({ channel: 'events', content: 'Hello', allowedMentions: { users: [STALE] } });
    expect(deprecations()).toHaveLength(2);
    // The one message sent and the one queued, and no report.
    expect(handed()).toEqual({
      discord: [{ method: 'POST', path: `/channels/${EVENTS}/messages`, body: { content: 'Hello', allowed_mentions: { users: [STALE] } } }],
      queue: [{ target: { userId: STALE }, message: { content: 'psst', allowed_mentions: { parse: ['users'] } } }],
    });
  });

  it('a request that is no object is refused as before', async () => {
    for (const call of [larry.send, larry.enqueue, larry.sendDirect, larry.enqueueDirect, larry.editMessage, larry.enqueueEdit, larry.sendToChannel, larry.enqueueToChannel]) {
      await expect((call as (request: unknown) => Promise<unknown>).call(larry, null)).rejects.toThrow('Expected a message object');
    }
    expect(deprecations()).toEqual([]);
    expect(handed()).toEqual({ discord: [], queue: [] });
  });
});

describe('sendDirect', () => {
  it('still takes a userId only', async () => {
    await expect(larry.sendDirect({ cid: CID_VATUSA, content: 'psst' } as never)).rejects.toThrow(`"undefined" isn't a Discord user ID`);
    expect(writes).toEqual([]);
  });
});

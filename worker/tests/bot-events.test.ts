import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Larry from '../src/index';
import type { RoleSyncMessage } from '../src/role-sync';
import { TeamSpeakJobs } from '../src/teamspeak-jobs';
import type { TeamSpeakJob, TeamSpeakResult } from '../src/teamspeak-shape';
import { batchOf, fakeDurableObjects, fakeKv, fakeQueue, type FakeKv } from './fake-cloudflare';
import { fakeDiscord, type Server, type Write } from './fake-discord';
import { identityEnv, idUser, type FakeUser } from './fake-identity';

const SECRET = 'made-up-bot-events-secret';
const TS_SECRET = 'made-up-teamspeak-bot-secret';
const JOINER = '500000000000000007';
const URL = 'https://indy-larry.example.workers.dev';
const SGIDS_KEY = 'position-groups:sgids';
const SESSIONS_KEY = 'position-groups:sessions';

/** Made-up members: two linked to TeamSpeak, one signed in to identity but not linked. */
const ANN = 1700001;
const BEN = 1700002;
const UNLINKED = 1700003;
const ANN_UID = 'made-up-uid-ann=';
const BEN_UID = 'made-up-uid-ben=';
const linked = (cid: number, uid: string): FakeUser => ({ ...idUser(cid), teamspeak_uid: uid });

let env: {
  BOT_EVENTS_SECRET?: string;
  DISCORD_TOKEN?: string;
  SEND_CHANNELS?: string;
  ROLE_SYNC_QUEUE: ReturnType<typeof fakeQueue<RoleSyncMessage>>;
  KV: FakeKv;
  TEAMSPEAK_BOT_SECRET: string;
  TEAMSPEAK_RESULTS: ReturnType<typeof fakeQueue<TeamSpeakResult>>;
  TEAMSPEAK_JOBS: ReturnType<typeof fakeDurableObjects<TeamSpeakJobs>>;
} & ReturnType<typeof identityEnv>;
let larry: Larry;

beforeEach(() => {
  env = {
    BOT_EVENTS_SECRET: SECRET,
    ROLE_SYNC_QUEUE: fakeQueue<RoleSyncMessage>(),
    KV: fakeKv(),
    TEAMSPEAK_BOT_SECRET: TS_SECRET,
    TEAMSPEAK_RESULTS: fakeQueue<TeamSpeakResult>(),
    TEAMSPEAK_JOBS: fakeDurableObjects((ctx) => new TeamSpeakJobs(ctx, {})),
    ...identityEnv([linked(ANN, ANN_UID), linked(BEN, BEN_UID), idUser(UNLINKED)]),
  };
  larry = new Larry({} as ExecutionContext, env as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function post(path: string, body: unknown, authorization: string | null = `Bearer ${SECRET}`, method = 'POST') {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authorization !== null) headers.Authorization = authorization;
  return larry.fetch(new Request(`${URL}${path}`, { method, headers, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }));
}

describe('POST /bot/events', () => {
  it('queues sync-member on role-sync with the right secret, and answers 202', async () => {
    const res = await post('/bot/events', { type: 'sync-member', discordId: JOINER });
    expect(res.status).toBe(202);
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([{ type: 'sync-member', discordId: JOINER }]);
  });

  it('answers 401 with no secret, a wrong one, or one sent another way, and queues nothing', async () => {
    for (const authorization of [null, 'Bearer not-the-secret', `Bearer ${SECRET}x`, SECRET, `Basic ${SECRET}`, 'Bearer ']) {
      const res = await post('/bot/events', { type: 'sync-member', discordId: JOINER }, authorization);
      expect(res.status, String(authorization)).toBe(401);
    }
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });

  it('answers 401 to everyone when the Worker has no secret set', async () => {
    env.BOT_EVENTS_SECRET = undefined;
    expect((await post('/bot/events', { type: 'sync-member', discordId: JOINER })).status).toBe(401);
    env.BOT_EVENTS_SECRET = '';
    expect((await post('/bot/events', { type: 'sync-member', discordId: JOINER }, 'Bearer ')).status).toBe(401);
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });

  it('answers 400 to an unknown type or a body that is not a known one', async () => {
    for (const body of [{ type: 'member-left', discordId: JOINER }, { discordId: JOINER }, { type: 'sync-member' }, { type: 'sync-member', discordId: 'not-an-id' }, { type: 'sync-member', discordId: 500000000000000007 }, 'not json', [], null]) {
      const res = await post('/bot/events', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });
});

/** What teamspeak-bot would pull now, through its own route. */
async function pullAll(): Promise<TeamSpeakJob[]> {
  const res = await post('/teamspeak/jobs/pull', { max: 10 }, `Bearer ${TS_SECRET}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { jobs: TeamSpeakJob[] }).jobs;
}

/** Hands results to the `teamspeak-results` consumer, as Queues would. */
async function consume(...results: TeamSpeakResult[]) {
  const { batch, messages } = batchOf<TeamSpeakResult>('teamspeak-results', results);
  await larry.queue(batch as never);
  return messages;
}

describe('POST /bot/events: position-group-list', () => {
  it('queues one sync-position-groups with no known sgids on the first list, and answers 202', async () => {
    const res = await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_APP', 'QQA_TWR'] });
    expect(res.status).toBe(202);
    const jobs = await pullAll();
    expect(jobs).toEqual([{ jobId: expect.any(String), type: 'sync-position-groups', tags: ['QQ_CTR', 'QQA_APP', 'QQA_TWR'], known: [] }]);
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });

  it('carries every sgid kept in KV as known', async () => {
    await env.KV.put(SGIDS_KEY, JSON.stringify({ QQ_CTR: 401, QQA_APP: 402 }));
    await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_TWR'] });
    const [job] = await pullAll();
    expect(job).toMatchObject({ type: 'sync-position-groups', tags: ['QQ_CTR', 'QQA_TWR'] });
    expect([...(job as { known: number[] }).known].sort()).toEqual([401, 402]);
  });

  it('replaces a list not yet pulled with the next one', async () => {
    await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR'] });
    await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_APP'] });
    const jobs = await pullAll();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'sync-position-groups', tags: ['QQ_CTR', 'QQA_APP'] });
  });

  it('answers 400 to an empty list, a non-string or blank tag, or a duplicate, and queues nothing', async () => {
    const bodies = [
      { type: 'position-group-list' },
      { type: 'position-group-list', tags: [] },
      { type: 'position-group-list', tags: 'QQ_CTR' },
      { type: 'position-group-list', tags: ['QQ_CTR', 7] },
      { type: 'position-group-list', tags: ['QQ_CTR', null] },
      { type: 'position-group-list', tags: ['QQ_CTR', ''] },
      { type: 'position-group-list', tags: ['QQ_CTR', '   '] },
      { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_APP', 'QQ_CTR'] },
    ];
    for (const body of bodies) {
      const res = await post('/bot/events', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await pullAll()).toEqual([]);
  });
});

describe('POST /bot/events: position-sessions', () => {
  const sessions = (...list: [number, string][]) => ({ type: 'position-sessions', sessions: list.map(([cid, tag]) => ({ cid, tag })) });
  const setGroup = (uid: string, sgid: number | null) => ({ jobId: expect.any(String), type: 'set-position-group', uid, sgid, positionGroups: [401, 402, 403] });

  beforeEach(async () => {
    await env.KV.put(SGIDS_KEY, JSON.stringify({ QQ_CTR: 401, QQA_APP: 402, QQA_TWR: 403 }));
  });

  /** Posts the event, expects 202, and gives back what teamspeak-bot would pull next. */
  async function send(event: unknown): Promise<TeamSpeakJob[]> {
    expect((await post('/bot/events', event)).status).toBe(202);
    return pullAll();
  }

  it('queues the tag for a member who signs on, with every position group, and keeps the list', async () => {
    expect(await send(sessions([ANN, 'QQ_CTR']))).toEqual([setGroup(ANN_UID, 401)]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: ANN, tag: 'QQ_CTR' }]);
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });

  it('queues the new tag when a member changes position, and only for them', async () => {
    await send(sessions([ANN, 'QQ_CTR'], [BEN, 'QQA_APP']));
    expect(await send(sessions([ANN, 'QQA_TWR'], [BEN, 'QQA_APP']))).toEqual([setGroup(ANN_UID, 403)]);
  });

  it('queues null for a member who signs off', async () => {
    await send(sessions([ANN, 'QQ_CTR'], [BEN, 'QQA_APP']));
    expect(await send(sessions([BEN, 'QQA_APP']))).toEqual([setGroup(ANN_UID, null)]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: BEN, tag: 'QQA_APP' }]);
  });

  it('queues null for every kept member when an empty list follows a non-empty one', async () => {
    await send(sessions([ANN, 'QQ_CTR'], [BEN, 'QQA_APP']));
    const jobs = await send(sessions());
    expect(jobs).toHaveLength(2);
    expect(jobs).toEqual(expect.arrayContaining([setGroup(ANN_UID, null), setGroup(BEN_UID, null)]));
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([]);
  });

  it('takes an empty list as the first one and queues nothing', async () => {
    expect(await send(sessions())).toEqual([]);
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });

  it('queues nothing, and asks identity nothing, for a list the same as the last', async () => {
    await send(sessions([ANN, 'QQ_CTR']));
    const calls = env.IDENTITY.apiCalls.length;
    expect(await send(sessions([ANN, 'QQ_CTR']))).toEqual([]);
    expect(env.IDENTITY.apiCalls).toHaveLength(calls);
  });

  it('queues nothing for a CID with no TeamSpeak link, or not in identity, keeps neither, and asks again on the next list', async () => {
    const stranger = 1700099;
    expect(await send(sessions([UNLINKED, 'QQ_CTR'], [stranger, 'QQA_APP']))).toEqual([]);
    expect(env.IDENTITY.apiCalls).toEqual([`GET /api/users/${UNLINKED}`, `GET /api/users/${stranger}`]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([]);
    expect(await send(sessions([UNLINKED, 'QQ_CTR'], [stranger, 'QQA_APP'], [ANN, 'QQ_CTR']))).toEqual([setGroup(ANN_UID, 401)]);
    expect(env.IDENTITY.apiCalls.slice(2).sort()).toEqual([`GET /api/users/${ANN}`, `GET /api/users/${UNLINKED}`, `GET /api/users/${stranger}`]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: ANN, tag: 'QQ_CTR' }]);
  });

  it('gives a member who links TeamSpeak while working their tag on the next list', async () => {
    const uid = 'made-up-uid-new=';
    expect(await send(sessions([UNLINKED, 'QQ_CTR']))).toEqual([]);
    env.IDENTITY.users.find((user) => user.sub === String(UNLINKED))!.teamspeak_uid = uid;
    const jobs = await send(sessions([BEN, 'QQA_APP'], [UNLINKED, 'QQ_CTR']));
    expect(jobs).toHaveLength(2);
    expect(jobs).toEqual(expect.arrayContaining([setGroup(uid, 401), setGroup(BEN_UID, 402)]));
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: BEN, tag: 'QQA_APP' }, { cid: UNLINKED, tag: 'QQ_CTR' }]);
  });

  it('queues nothing, with a log line, for a tag with no sgid kept, and gives it on the next list once the group is kept', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await send(sessions([ANN, 'QQB_GND']))).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('QQB_GND'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(String(ANN)));
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([]);

    await env.KV.put(SGIDS_KEY, JSON.stringify({ QQ_CTR: 401, QQA_APP: 402, QQA_TWR: 403, QQB_GND: 404 }));
    expect(await send(sessions([ANN, 'QQB_GND']))).toEqual([{ ...setGroup(ANN_UID, 404), positionGroups: [401, 402, 403, 404] }]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: ANN, tag: 'QQB_GND' }]);
  });

  it('keeps the tag a member held when their new one has no sgid yet', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await send(sessions([ANN, 'QQ_CTR']));
    expect(await send(sessions([ANN, 'QQB_GND']))).toEqual([]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: ANN, tag: 'QQ_CTR' }]);
  });

  it('queues nothing when no group list has been kept yet, and gives the tags on the next list once it has', async () => {
    env.KV.store.delete(SGIDS_KEY);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await send(sessions([ANN, 'QQ_CTR']))).toEqual([]);
    await env.KV.put(SGIDS_KEY, JSON.stringify({ QQ_CTR: 401, QQA_APP: 402, QQA_TWR: 403 }));
    expect(await send(sessions([ANN, 'QQ_CTR']))).toEqual([setGroup(ANN_UID, 401)]);
  });

  it('logs an identity error for a CID and retries it on the next post, leaving the others done', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await send(sessions([BEN, 'QQA_APP']));
    env.IDENTITY.down = true;
    expect(await send(sessions([ANN, 'QQ_CTR'], [BEN, 'QQA_APP']))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(String(ANN)));
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: BEN, tag: 'QQA_APP' }]);

    env.IDENTITY.down = false;
    expect(await send(sessions([ANN, 'QQ_CTR'], [BEN, 'QQA_APP']))).toEqual([setGroup(ANN_UID, 401)]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([{ cid: ANN, tag: 'QQ_CTR' }, { cid: BEN, tag: 'QQA_APP' }]);
  });

  it('retries a sign-off whose identity call failed on the next post', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await send(sessions([ANN, 'QQ_CTR']));
    env.IDENTITY.down = true;
    expect(await send(sessions())).toEqual([]);
    env.IDENTITY.down = false;
    expect(await send(sessions())).toEqual([setGroup(ANN_UID, null)]);
    expect(JSON.parse(env.KV.store.get(SESSIONS_KEY)!)).toEqual([]);
  });

  it('answers 400 to a non-integer CID, a blank tag or a repeated CID, and queues and keeps nothing', async () => {
    const bodies = [
      { type: 'position-sessions' },
      { type: 'position-sessions', sessions: 'none' },
      { type: 'position-sessions', sessions: [null] },
      { type: 'position-sessions', sessions: [{ tag: 'QQ_CTR' }] },
      { type: 'position-sessions', sessions: [{ cid: String(ANN), tag: 'QQ_CTR' }] },
      { type: 'position-sessions', sessions: [{ cid: 1700001.5, tag: 'QQ_CTR' }] },
      { type: 'position-sessions', sessions: [{ cid: ANN }] },
      { type: 'position-sessions', sessions: [{ cid: ANN, tag: 7 }] },
      { type: 'position-sessions', sessions: [{ cid: ANN, tag: '' }] },
      { type: 'position-sessions', sessions: [{ cid: ANN, tag: '  ' }] },
      { type: 'position-sessions', sessions: [{ cid: ANN, tag: 'QQ_CTR' }, { cid: ANN, tag: 'QQA_APP' }] },
    ];
    for (const body of bodies) {
      const res = await post('/bot/events', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await pullAll()).toEqual([]);
    expect(env.KV.store.has(SESSIONS_KEY)).toBe(false);
  });

  it('queues no set-position-group when a member connects to TeamSpeak', async () => {
    await send(sessions([ANN, 'QQ_CTR']));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await consume({ type: 'client-connected', uid: ANN_UID, clientId: 5, nickname: 'Ann' });
    expect((await pullAll()).filter((job) => job.type === 'set-position-group')).toEqual([]);
  });
});

describe('POST /bot/events: position-feed', () => {
  const ALERTS = '300000000000000001';
  const DOWN = 'The vNAS controller feed has been unreadable for 5 minutes. Position groups are frozen and come off TeamSpeak at 15.';
  const UP = 'The vNAS controller feed is back.';
  let writes: Write[];

  /** The fake Discord, which answers a message post with an empty 204; a real one answers with the message. */
  function discord(server: Server) {
    const recorded = fakeDiscord(server);
    const fake = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const res = await fake(url, init);
      return res.status === 204 && url.endsWith('/messages') ? new Response(JSON.stringify({ id: '900000000000000001', channel_id: ALERTS }), { status: 200 }) : res;
    });
    return recorded;
  }

  beforeEach(() => {
    Object.assign(env, { DISCORD_TOKEN: 'token', SEND_CHANNELS: `tech-team-alerts:${ALERTS}` });
    writes = discord({});
  });

  const alerts = () => writes.filter((write) => write.path === `/channels/${ALERTS}/messages`).map((write) => write.body?.content);
  const feed = (status: unknown) => post('/bot/events', { type: 'position-feed', status });

  it('posts the alert once for two downs', async () => {
    expect((await feed('down')).status).toBe(202);
    expect((await feed('down')).status).toBe(202);
    expect(alerts()).toEqual([DOWN]);
  });

  it('clears the alert and says the feed is back on up, so a later down posts again', async () => {
    await feed('down');
    expect((await feed('up')).status).toBe(202);
    expect(alerts()).toEqual([DOWN, UP]);
    expect(env.KV.store.has('position-groups:feed-down')).toBe(false);
    await feed('down');
    expect(alerts()).toEqual([DOWN, UP, DOWN]);
  });

  it('posts nothing on up without a down, or on a second up', async () => {
    expect((await feed('up')).status).toBe(202);
    await feed('down');
    await feed('up');
    await feed('up');
    expect(alerts()).toEqual([DOWN, UP]);
  });

  it('keeps the alert when the back message fails, so the bot sending up again still says it', async () => {
    await feed('down');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writes = discord({ forbidden: [ALERTS] });
    await expect(feed('up')).rejects.toThrow();
    expect(env.KV.store.has('position-groups:feed-down')).toBe(true);
    writes = discord({});
    await feed('up');
    expect(alerts()).toEqual([UP]);
  });

  it('answers 400 to any other status, and posts nothing', async () => {
    for (const status of ['sideways', '', 5, null, undefined]) expect((await feed(status)).status, String(status)).toBe(400);
    expect(alerts()).toEqual([]);
  });
});

describe('the results consumer: position-groups', () => {
  it('accepts a posted position-groups result', async () => {
    const result = { type: 'position-groups', jobId: 'job-1', groups: [{ tag: 'QQ_CTR', sgid: 401 }] };
    expect((await post('/teamspeak/results', result, `Bearer ${TS_SECRET}`)).status).toBe(202);
    expect(env.TEAMSPEAK_RESULTS.sent).toEqual([result]);
    for (const bad of [{ type: 'position-groups', jobId: 'job-1' }, { type: 'position-groups', jobId: 'job-1', groups: [{ tag: '', sgid: 401 }] }, { type: 'position-groups', jobId: 'job-1', groups: [{ tag: 'QQ_CTR', sgid: 0 }] }, { type: 'position-groups', groups: [] }]) {
      expect((await post('/teamspeak/results', bad, `Bearer ${TS_SECRET}`)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('writes each tag with its sgid to KV, with no TTL, and the next list carries those sgids', async () => {
    const messages = await consume({ type: 'position-groups', jobId: 'job-1', groups: [{ tag: 'QQ_CTR', sgid: 401 }, { tag: 'QQA_APP', sgid: 402 }] });
    expect(messages.map((message) => message.acked)).toEqual([true]);
    expect(JSON.parse(env.KV.store.get(SGIDS_KEY)!)).toEqual({ QQ_CTR: 401, QQA_APP: 402 });
    expect(env.KV.ttls.get(SGIDS_KEY)).toBeUndefined();

    await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_APP', 'QQA_TWR'] });
    const [job] = await pullAll();
    expect([...(job as { known: number[] }).known].sort()).toEqual([401, 402]);
  });

  it('replaces the whole map with the latest result', async () => {
    await consume({ type: 'position-groups', jobId: 'job-1', groups: [{ tag: 'QQ_CTR', sgid: 401 }, { tag: 'QQA_APP', sgid: 402 }] });
    await consume({ type: 'position-groups', jobId: 'job-2', groups: [{ tag: 'QQ_CTR', sgid: 401 }] });
    expect(JSON.parse(env.KV.store.get(SGIDS_KEY)!)).toEqual({ QQ_CTR: 401 });
  });

  it('logs a failed sync-position-groups like any other failure, and keeps the map', async () => {
    await env.KV.put(SGIDS_KEY, JSON.stringify({ QQ_CTR: 401 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await consume({ type: 'failed', jobId: 'job-3', error: 'name taken: QQA_APP (sgid 9)' });
    expect(warn).toHaveBeenCalledWith('TeamSpeak job job-3 failed: name taken: QQA_APP (sgid 9)');
    expect(JSON.parse(env.KV.store.get(SGIDS_KEY)!)).toEqual({ QQ_CTR: 401 });
  });
});

describe("the results consumer: a failed position groups' list", () => {
  const ALERTS = '300000000000000001';
  const APPLIED = "The TeamSpeak position groups' list was applied.";
  let writes: Write[];

  beforeEach(() => {
    Object.assign(env, { DISCORD_TOKEN: 'token', SEND_CHANNELS: `tech-team-alerts:${ALERTS}` });
    writes = fakeDiscord({});
    // The fake Discord answers a message post with an empty 204; a real one answers with the message.
    const fake = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const res = await fake(url, init);
      return res.status === 204 && url.endsWith('/messages') ? new Response(JSON.stringify({ id: '900000000000000001', channel_id: ALERTS }), { status: 200 }) : res;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const alerts = () => writes.filter((write) => write.path === `/channels/${ALERTS}/messages`).map((write) => write.body?.content);

  /** Sends a list and gives back the ID of the job it queued. */
  async function queueList(): Promise<string> {
    await post('/bot/events', { type: 'position-group-list', tags: ['QQ_CTR', 'QQA_APP'] });
    return (await pullAll()).at(-1)!.jobId;
  }

  it("tells the tech team once, with teamspeak-bot's reason, however many tries fail", async () => {
    const jobId = await queueList();
    const failed = { type: 'failed', jobId, error: 'name taken: QQ_CTR (sgid 32): it holds b_group_is_permanent = 1, which no position group does' } as const;
    await consume(failed);
    await consume(failed);
    expect(alerts()).toEqual([
      "The TeamSpeak position groups' list couldn't be applied: name taken: QQ_CTR (sgid 32): it holds b_group_is_permanent = 1, which no position group does. No position group is made or updated until it is. Once the cause is fixed, run the Position groups Action in indy-larry.",
    ]);
  });

  it("posts nothing for another job's failure, or an older list's", async () => {
    const older = await queueList();
    await queueList();
    await consume({ type: 'failed', jobId: 'some-set-groups-job', error: 'unknown uid' });
    await consume({ type: 'failed', jobId: older, error: 'name taken: QQ_CTR (sgid 32): it has 1 member' });
    expect(alerts()).toEqual([]);
  });

  it('says the list was applied once it is, so a later failure posts again', async () => {
    const first = await queueList();
    await consume({ type: 'failed', jobId: first });
    await consume({ type: 'position-groups', jobId: first, groups: [{ tag: 'QQ_CTR', sgid: 401 }] });
    expect(alerts()).toEqual(["The TeamSpeak position groups' list couldn't be applied. No position group is made or updated until it is. Once the cause is fixed, run the Position groups Action in indy-larry.", APPLIED]);

    const second = await queueList();
    await consume({ type: 'failed', jobId: second, error: 'x'.repeat(400) });
    expect(alerts()).toHaveLength(3);
    expect(alerts()[2]).toContain(`couldn't be applied: ${'x'.repeat(300)}. No position group`);
  });

  it('says nothing when a list is applied with no failure standing', async () => {
    const jobId = await queueList();
    await consume({ type: 'position-groups', jobId, groups: [{ tag: 'QQ_CTR', sgid: 401 }] });
    expect(alerts()).toEqual([]);
  });

  it('still keeps the groups when the applied message cannot be posted, and leaves the alert standing', async () => {
    const jobId = await queueList();
    await consume({ type: 'failed', jobId, error: 'boom' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.unstubAllGlobals();
    fakeDiscord({ forbidden: [ALERTS] });
    const messages = await consume({ type: 'position-groups', jobId, groups: [{ tag: 'QQ_CTR', sgid: 401 }] });
    expect(messages.map((message) => message.acked)).toEqual([true]);
    expect(JSON.parse(env.KV.store.get(SGIDS_KEY)!)).toEqual({ QQ_CTR: 401 });
    expect(env.KV.store.has('position-groups:sync-failed')).toBe(true);
  });
});

describe('every other request', () => {
  it('answers 404 to another path or method, secret or not', async () => {
    const body = { type: 'sync-member', discordId: JOINER };
    for (const res of [await post('/', body), await post('/bot/events/', body), await post('/bot', body), await post('/teamspeak/jobs', body), await post('/bot/events', body, `Bearer ${SECRET}`, 'GET'), await post('/bot/events', body, `Bearer ${SECRET}`, 'PUT'), await post('/anything', body, null)]) {
      expect(res.status).toBe(404);
    }
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });
});

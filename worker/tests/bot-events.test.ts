import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Larry from '../src/index';
import type { RoleSyncMessage } from '../src/role-sync';
import { TeamSpeakJobs } from '../src/teamspeak-jobs';
import type { TeamSpeakJob, TeamSpeakResult } from '../src/teamspeak-shape';
import { batchOf, fakeDurableObjects, fakeKv, fakeQueue, type FakeKv } from './fake-cloudflare';

const SECRET = 'made-up-bot-events-secret';
const TS_SECRET = 'made-up-teamspeak-bot-secret';
const JOINER = '500000000000000007';
const URL = 'https://indy-larry.example.workers.dev';
const SGIDS_KEY = 'position-groups:sgids';

let env: {
  BOT_EVENTS_SECRET?: string;
  ROLE_SYNC_QUEUE: ReturnType<typeof fakeQueue<RoleSyncMessage>>;
  KV: FakeKv;
  TEAMSPEAK_BOT_SECRET: string;
  TEAMSPEAK_RESULTS: ReturnType<typeof fakeQueue<TeamSpeakResult>>;
  TEAMSPEAK_JOBS: ReturnType<typeof fakeDurableObjects<TeamSpeakJobs>>;
};
let larry: Larry;

beforeEach(() => {
  env = {
    BOT_EVENTS_SECRET: SECRET,
    ROLE_SYNC_QUEUE: fakeQueue<RoleSyncMessage>(),
    KV: fakeKv(),
    TEAMSPEAK_BOT_SECRET: TS_SECRET,
    TEAMSPEAK_RESULTS: fakeQueue<TeamSpeakResult>(),
    TEAMSPEAK_JOBS: fakeDurableObjects((ctx) => new TeamSpeakJobs(ctx, {})),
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

describe('every other request', () => {
  it('answers 404 to another path or method, secret or not', async () => {
    const body = { type: 'sync-member', discordId: JOINER };
    for (const res of [await post('/', body), await post('/bot/events/', body), await post('/bot', body), await post('/teamspeak/jobs', body), await post('/bot/events', body, `Bearer ${SECRET}`, 'GET'), await post('/bot/events', body, `Bearer ${SECRET}`, 'PUT'), await post('/anything', body, null)]) {
      expect(res.status).toBe(404);
    }
    expect(env.ROLE_SYNC_QUEUE.sent).toEqual([]);
  });
});

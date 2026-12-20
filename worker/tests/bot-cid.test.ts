import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Larry from '../src/index';
import { fakeKv } from './fake-cloudflare';
import { identityEnv, idUser, type FakeUser } from './fake-identity';
import { record } from './vatusa-records';

const SECRET = 'made-up-bot-events-secret';
const LINKED = '500000000000000007';
const UNLINKED = '500000000000000008';
const ON_VATUSA = '500000000000000009';
const URL = 'https://indy-larry.example.workers.dev';
const VATUSA = 'https://api.vatusa.net/v2';

let env: ReturnType<typeof identityEnv> & { BOT_EVENTS_SECRET?: string; KV: ReturnType<typeof fakeKv> };
let larry: Larry;
let vatusaCalls: string[];

/** VATUSA's per-user lookup, answering for `users` (by CID, or by Discord ID with `?d`) and 404 for anyone else; `down` answers 503. */
function fakeVatusa(users: { cid: number; discordId: string | null }[], { down = false } = {}) {
  vatusaCalls = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.slice(VATUSA.length);
    vatusaCalls.push(path);
    if (down) return new Response('Service Unavailable', { status: 503 });
    const [, key, byDiscord] = path.match(/^\/user\/(\d+)(\?d)?$/) ?? [];
    const found = users.find((user) => (byDiscord ? user.discordId === key : String(user.cid) === key));
    if (!found) return new Response('Not Found', { status: 404 });
    // A user record with discord_id as a bare number, as VATUSA sends it.
    const body = JSON.stringify(record({ cid: found.cid, discord_id: found.discordId })).replace(/"discord_id":"(\d+)"/, '"discord_id":$1');
    return new Response(body, { status: 200 });
  });
}

function setup(users: FakeUser[] = [idUser(1234567, LINKED)]) {
  env = { BOT_EVENTS_SECRET: SECRET, KV: fakeKv(), ...identityEnv(users) };
  larry = new Larry({} as ExecutionContext, env as never);
}

/** The newest role-sync run's lists, as the sync stores them. */
function latestRun(people: { cid: number; discordId: string | null }[]) {
  env.KV.store.set('role-sync:latest-run', 'run-1');
  env.KV.store.set('role-sync:run:run-1', JSON.stringify({ people, platforms: {} }));
}

beforeEach(() => {
  setup();
  fakeVatusa([]);
});

afterEach(() => vi.unstubAllGlobals());

function post(body: unknown, authorization: string | null = `Bearer ${SECRET}`) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authorization !== null) headers.Authorization = authorization;
  return larry.fetch(new Request(`${URL}/bot/cid`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
}

describe('POST /bot/cid', () => {
  it('answers the CID identity holds for a linked Discord account, asking nothing else', async () => {
    const res = await post({ discordId: LINKED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cid: '1234567', source: 'linked' });
    expect(env.IDENTITY.apiCalls).toEqual([`GET /api/users?discord_id=${LINKED}`]);
    expect(vatusaCalls).toEqual([]);
  });

  it('falls back to the CID whose VATUSA Discord ID it is, as the role sync does', async () => {
    fakeVatusa([{ cid: 7654321, discordId: ON_VATUSA }]);
    const res = await post({ discordId: ON_VATUSA });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cid: '7654321', source: 'vatusa' });
    expect(vatusaCalls).toEqual([`/user/${ON_VATUSA}?d`]);
  });

  it("takes VATUSA's Discord ID from the newest run's lists when they have it", async () => {
    latestRun([{ cid: 7654321, discordId: ON_VATUSA }]);
    expect(await (await post({ discordId: ON_VATUSA })).json()).toEqual({ cid: '7654321', source: 'vatusa' });
    expect(vatusaCalls).toEqual([]);
  });

  it("answers null for a VATUSA Discord ID whose CID has linked a different account", async () => {
    setup([idUser(7654321, LINKED)]);
    fakeVatusa([{ cid: 7654321, discordId: ON_VATUSA }]);
    expect(await (await post({ discordId: ON_VATUSA })).json()).toEqual({ cid: null });
  });

  it('answers null for a Discord ID the lists give to more than one CID', async () => {
    latestRun([
      { cid: 7654321, discordId: ON_VATUSA },
      { cid: 7654322, discordId: ON_VATUSA },
    ]);
    expect(await (await post({ discordId: ON_VATUSA })).json()).toEqual({ cid: null });
    expect(vatusaCalls).toEqual([]);
  });

  it('answers null for an account neither identity nor VATUSA knows', async () => {
    const res = await post({ discordId: UNLINKED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cid: null });
  });

  it('fails, rather than answering null, when VATUSA cannot be asked', async () => {
    fakeVatusa([], { down: true });
    await expect(post({ discordId: UNLINKED })).rejects.toThrow(/answered 503/);
  });

  it('answers the Discord account identity holds for a CID', async () => {
    const res = await post({ cid: '1234567' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ discordId: LINKED, source: 'linked' });
    expect(env.IDENTITY.apiCalls).toEqual(['GET /api/users/1234567']);
  });

  it("falls back to VATUSA's Discord ID for a CID with no link", async () => {
    fakeVatusa([{ cid: 7654321, discordId: ON_VATUSA }]);
    expect(await (await post({ cid: '7654321' })).json()).toEqual({ discordId: ON_VATUSA, source: 'vatusa' });
  });

  it('answers null for a CID with no Discord account anywhere', async () => {
    setup([idUser(1234567, LINKED), idUser(7654321)]);
    for (const cid of ['7654321', '1111111']) {
      const res = await post({ cid });
      expect(res.status, cid).toBe(200);
      expect(await res.json(), cid).toEqual({ discordId: null });
    }
  });

  it('answers 401 without the bot secret and asks identity nothing', async () => {
    for (const authorization of [null, 'Bearer not-the-secret', SECRET]) {
      expect((await post({ discordId: LINKED }, authorization)).status, String(authorization)).toBe(401);
    }
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });

  it('answers 400 to a body without a Discord ID or a CID', async () => {
    for (const body of [{}, { discordId: 'not-an-id' }, { discordId: 500000000000000007 }, { cid: 1234567 }, { cid: 'abc' }, 'not json', null]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });
});

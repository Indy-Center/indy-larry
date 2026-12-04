import { beforeEach, describe, expect, it } from 'vitest';
import Larry from '../src/index';
import { identityEnv, idUser } from './fake-identity';

const SECRET = 'made-up-bot-events-secret';
const LINKED = '500000000000000007';
const UNLINKED = '500000000000000008';
const URL = 'https://indy-larry.example.workers.dev';

let env: ReturnType<typeof identityEnv> & { BOT_EVENTS_SECRET?: string };
let larry: Larry;

beforeEach(() => {
  env = { BOT_EVENTS_SECRET: SECRET, ...identityEnv([idUser(1234567, LINKED)]) };
  larry = new Larry({} as ExecutionContext, env as never);
});

function post(body: unknown, authorization: string | null = `Bearer ${SECRET}`) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authorization !== null) headers.Authorization = authorization;
  return larry.fetch(new Request(`${URL}/bot/cid`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
}

describe('POST /bot/cid', () => {
  it('answers the CID identity holds for a linked Discord account', async () => {
    const res = await post({ discordId: LINKED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cid: '1234567' });
    expect(env.IDENTITY.apiCalls).toEqual([`GET /api/users?discord_id=${LINKED}`]);
  });

  it('answers null for an account nobody has linked', async () => {
    const res = await post({ discordId: UNLINKED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cid: null });
  });

  it('answers 401 without the bot secret and asks identity nothing', async () => {
    for (const authorization of [null, 'Bearer not-the-secret', SECRET]) {
      expect((await post({ discordId: LINKED }, authorization)).status, String(authorization)).toBe(401);
    }
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });

  it('answers 400 to a body without a Discord ID', async () => {
    for (const body of [{}, { discordId: 'not-an-id' }, { discordId: 500000000000000007 }, 'not json', null]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(env.IDENTITY.apiCalls).toEqual([]);
  });
});
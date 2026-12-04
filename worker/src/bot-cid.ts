import { SNOWFLAKE } from './discord';
import { readJson, status } from './http';
import { findByDiscordId, type IdentityEnv } from './identity';

export type BotCidEnv = IdentityEnv;

export async function botCid(request: Request, env: BotCidEnv): Promise<Response> {
  const body = await readJson(request);
  const discordId = body && typeof body === 'object' ? (body as Record<string, unknown>).discordId : undefined;
  if (typeof discordId !== 'string' || !SNOWFLAKE.test(discordId)) return status(400);
  const user = await findByDiscordId(env, discordId);
  return Response.json({ cid: user ? String(user.cid) : null });
}
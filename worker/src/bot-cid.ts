import { SNOWFLAKE } from './discord';
import { readJson, status } from './http';
import { findByDiscordId, getUser, type IdentityEnv } from './identity';

export type BotCidEnv = IdentityEnv;

const CID = /^\d{1,10}$/;

export async function botCid(request: Request, env: BotCidEnv): Promise<Response> {
  const body = await readJson(request);
  const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const { discordId, cid } = fields;
  if (typeof discordId === 'string' && SNOWFLAKE.test(discordId)) {
    const user = await findByDiscordId(env, discordId);
    return Response.json({ cid: user ? String(user.cid) : null });
  }
  if (typeof cid === 'string' && CID.test(cid) && discordId === undefined) {
    const user = await getUser(env, Number(cid));
    return Response.json({ discordId: user?.discordId ?? null });
  }
  return status(400);
}

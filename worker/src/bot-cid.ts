import { SNOWFLAKE } from './discord';
import { readJson, status } from './http';
import { cidForDiscord, discordIdFor } from './platforms/discord';
import { memberLookups, type RoleSyncEnv } from './role-sync';

export type BotCidEnv = RoleSyncEnv;

const CID = /^\d{1,10}$/;

/**
 * larry's bot asks who a Discord account or a CID is, by the role sync's rule (platforms/discord.ts): the
 * identity link, else the Discord ID VATUSA holds, so the bot knows exactly the members the sync gives roles
 * to. `source` says which one answered. A lookup that fails answers 500, so the bot can tell it from "no one".
 */
export async function botCid(request: Request, env: BotCidEnv): Promise<Response> {
  const body = await readJson(request);
  const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const { discordId, cid } = fields;
  if (typeof discordId === 'string' && SNOWFLAKE.test(discordId)) {
    const found = await cidForDiscord(env, discordId, memberLookups(env, null));
    return Response.json(found ? { cid: String(found.cid), source: found.source } : { cid: null });
  }
  if (typeof cid === 'string' && CID.test(cid) && discordId === undefined) {
    const found = await discordIdFor(env, Number(cid), memberLookups(env, Number(cid)));
    return Response.json(found ? { discordId: found.id, source: found.source } : { discordId: null });
  }
  return status(400);
}

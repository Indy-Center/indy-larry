import { WorkerEntrypoint } from 'cloudflare:workers';
import type { ChannelEdit, ChannelIdSend, ChannelSend, MessageRef, DeleteRequest, DirectEnqueue, DirectSend, GroupPost, LarryRpc, RolesSync } from './client/api';
import { describeError, ErrorReport } from './errors';
import { prepareChannelIdSend } from './managed-channels';
import { postToGroup } from './group-rpc';
import { getGroupStatus } from './groups';
import { accountFor, enqueueDirect, withMentions } from './people';
import { linkDiscord } from './platforms/discord';
import { confirmTsLink } from './platforms/teamspeak-links';
import { consumeRoleSync, getLinks, startRoleSync, syncMembers, unlink, type RoleSyncEnv, type RoleSyncMessage } from './role-sync';
import { deleteRoles, syncRoles } from './roles';
import { handleFetch, type RoutesEnv } from './routes';
import { consume, deleteNow, editNow, enqueue, enqueueDelete, enqueueEdit, sendJob, sendNow, SetupFaultError, type QueueJob, type SendEnv } from './send';
import { consumeTeamSpeakResults } from './teamspeak-routes';
import { checkQuiet } from './teamspeak-quiet';
import type { TeamSpeakResult } from './teamspeak-shape';

// The TeamSpeak jobs store, a Durable Object (wrangler.jsonc's durable_objects), exported for the runtime.
export { TeamSpeakJobs } from './teamspeak-jobs';

/**
 * Run one call, report what it throws (a refused request included: the caller may not check) to ERROR_CHANNEL_ID,
 * and throw it on unchanged. The report goes out after the call returns (errors.ts). A plain function, not a method,
 * so callers can't reach it over RPC.
 */
async function reported<T>(env: SendEnv, ctx: ExecutionContext, method: string, run: (report: ErrorReport) => T | Promise<T>): Promise<T> {
  const report = new ErrorReport(env);
  try {
    return await run(report);
  } catch (error) {
    if (!(error instanceof SetupFaultError)) report.add(`${method} failed: ${describeError(error)}`);
    throw error;
  } finally {
    // Without waitUntil (a test's stand-in context), the report still goes out, just not held open for.
    const sending = report.flush();
    if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(sending);
  }
}

/**
 * Log a call that names people by Discord ID (`userId`, `allowedMentions.users`, a role's `members`), which the client
 * types deprecate: one line a call, with no ID in it. An empty list names nobody, so it isn't logged. Only a log line,
 * so it isn't reported to ERROR_CHANNEL_ID.
 */
function logDiscordIds(method: string, ...given: unknown[]): void {
  const names = (value: unknown) => value != null && !(Array.isArray(value) && value.length === 0);
  if (given.some(names)) console.warn(`deprecated: ${method} by Discord ID`);
}

type Env = SendEnv & RoleSyncEnv & RoutesEnv;

/**
 * Larry's Worker. Other Workers reach these methods over a service binding. The fetch handler is
 * only for the bots on the VPS (routes.ts). The cron runs the role sync (role-sync.ts).
 */
export default class Larry extends WorkerEntrypoint<Env> implements LarryRpc {
  send(request: ChannelSend) {
    logDiscordIds('send', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'send()', async () => sendNow(this.env, 'channel', await withMentions(this.env, request)));
  }

  sendDirect(request: DirectSend) {
    logDiscordIds('sendDirect', request?.userId, request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'sendDirect()', () => sendNow(this.env, 'direct', request));
  }

  enqueue(request: ChannelSend) {
    logDiscordIds('enqueue', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'enqueue()', async () => enqueue(this.env, 'channel', await withMentions(this.env, request)));
  }

  enqueueDirect(request: DirectEnqueue) {
    logDiscordIds('enqueueDirect', request?.userId, request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'enqueueDirect()', () => enqueueDirect(this.env, request));
  }

  editMessage(request: ChannelEdit) {
    logDiscordIds('editMessage', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'editMessage()', () => editNow(this.env, request));
  }

  enqueueEdit(request: ChannelEdit) {
    logDiscordIds('enqueueEdit', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'enqueueEdit()', () => enqueueEdit(this.env, request));
  }

  deleteMessage(request: MessageRef) {
    return reported(this.env, this.ctx, 'deleteMessage()', () => deleteNow(this.env, request));
  }

  enqueueDelete(request: MessageRef) {
    return reported(this.env, this.ctx, 'enqueueDelete()', () => enqueueDelete(this.env, request));
  }

  syncRoles(request: RolesSync) {
    if (Array.isArray(request?.roles)) logDiscordIds('syncRoles()', ...request.roles.map((role) => role?.members));
    return reported(this.env, this.ctx, 'syncRoles()', (report) =>
      syncRoles(
        this.env,
        request,
        (cid) => accountFor(this.env, cid),
        (text) => report.add(text),
      ),
    );
  }

  deleteRoles(request: DeleteRequest) {
    return reported(this.env, this.ctx, 'deleteRoles()', () => deleteRoles(this.env, request));
  }

  sendToChannel(request: ChannelIdSend) {
    logDiscordIds('sendToChannel', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'sendToChannel()', async () => sendJob(this.env, await prepareChannelIdSend(this.env, request)));
  }

  enqueueToChannel(request: ChannelIdSend) {
    logDiscordIds('enqueueToChannel', request?.allowedMentions?.users);
    return reported(this.env, this.ctx, 'enqueueToChannel()', async () => {
      // DEBUG (hung enqueueToChannel): remove once the hang is found.
      const started = Date.now();
      const step = (what: string) => console.log(`[debug enqueueToChannel ${request?.channelId}] ${what} +${Date.now() - started}ms`);
      step('called');
      try {
        const job = await prepareChannelIdSend(this.env, request);
        step('channel checked; writing to the queue');
        await this.env.LARRY_QUEUE.send(job);
        step('queued');
      } catch (error) {
        step(`refusing the call with: ${String(error)}`);
        throw error;
      }
    });
  }

  linkDiscord(cid: number, discordId: string, accessToken?: string) {
    return reported(this.env, this.ctx, 'linkDiscord()', () => linkDiscord(this.env, cid, discordId, accessToken));
  }

  confirmTsLink(cid: number, token: string) {
    return reported(this.env, this.ctx, 'confirmTsLink()', () => confirmTsLink(this.env, cid, token));
  }

  unlink(cid: number, service: 'discord' | 'teamspeak') {
    return reported(this.env, this.ctx, 'unlink()', () => unlink(this.env, cid, service));
  }

  getLinks(cid: number) {
    return reported(this.env, this.ctx, 'getLinks()', () => getLinks(this.env, cid));
  }

  syncMembers(cids: number[]) {
    return reported(this.env, this.ctx, 'syncMembers()', () => syncMembers(this.env, cids));
  }

  postToGroup(request: GroupPost) {
    return reported(this.env, this.ctx, 'postToGroup()', () => postToGroup(this.env, request));
  }

  getGroupStatus(source: string) {
    return reported(this.env, this.ctx, 'getGroupStatus()', () => getGroupStatus(this.env, source));
  }

  /** Every queue comes here: `role-sync` to the role sync, `teamspeak-results` to its consumer, `larry-messages` to the sender. */
  queue(batch: MessageBatch<QueueJob> | MessageBatch<RoleSyncMessage> | MessageBatch<TeamSpeakResult>) {
    if (batch.queue === 'role-sync') {
      return reported(this.env, this.ctx, 'Role sync queue consumer', () => consumeRoleSync(batch as MessageBatch<RoleSyncMessage>, this.env));
    }
    if (batch.queue === 'teamspeak-results') {
      return reported(this.env, this.ctx, 'TeamSpeak results consumer', () => consumeTeamSpeakResults(batch as MessageBatch<TeamSpeakResult>, this.env));
    }
    return reported(this.env, this.ctx, 'Queue consumer', (report) => consume(batch as MessageBatch<QueueJob>, this.env, (text) => report.add(text)));
  }

  /** The HTTP routes: `POST /bot/events` from larry's bot, teamspeak-bot's `/teamspeak/...` (routes.ts). */
  fetch(request: Request) {
    return reported(this.env, this.ctx, "Bots' routes", () => handleFetch(request, this.env));
  }

  scheduled(_controller: ScheduledController) {
    return reported(this.env, this.ctx, 'Role sync cron', async () => {
      // The quiet check first, so a failed VATUSA fetch doesn't skip it.
      await checkQuiet(this.env);
      await startRoleSync(this.env);
    });
  }
}

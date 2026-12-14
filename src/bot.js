require('dotenv').config();
const path = require('path');
// First, so anything that goes wrong from here on is reported in ERROR_CHANNEL_ID (src/errorReport.js).
const { fatal, announceUp } = require('./errorReport').installErrorReporting(process.env, {
  uptimeFile: path.join(__dirname, '..', 'uptime.json'),
});
const fs = require('fs');
const { Client, GatewayIntentBits, Events } = require('discord.js');
const { feedReader, groupByFacility, fetchFacilityIndex, fetchBookings, trackActivations } = require('./feed');
const { statusEmbed, noneOnlineEmbed, trafficEmbed, congestionEmbed, congestionAlert } = require('./embeds');
const { fetchTransceivers, listPositions, countAircraft, evaluateHelp } = require('./traffic');
const { fetchCmsPositions, buildNameIndex, applyNames } = require('./names');
const { ALERT_MODES, fetchPilots, fetchAreas, summarize, staffing, evaluateCongestion } = require('./congestion');
const { StatusBoard } = require('./status');
const { Notifications, parseRoles, parseAreas } = require('./notify');
const { IronMic } = require('./ironmicCommand');
const { saveStateFile } = require('./stateFile');
const { memberJoinHandler } = require('./botEvents');
const { cidLookup, discordLookup } = require('./cidLookup');
const { startPositionGroupList } = require('./positionGroupList');
const { positionSessionPoster } = require('./positionSessions');
const { feedWatch, watchedFeed, feedNotifier } = require('./feedWatch');

const config = {
  token: process.env.DISCORD_TOKEN,
  channelId: process.env.CHANNEL_ID,
  artccIds: (process.env.ARTCC_IDS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  pollSeconds: Math.max(15, Number(process.env.POLL_SECONDS) || 15),
  includeInactive: process.env.INCLUDE_INACTIVE === 'true',
  showNames: process.env.SHOW_NAMES !== 'false',
  plannedHours: Number(process.env.PLANNED_HOURS || 3),
  closingMinutes: Number(process.env.CLOSING_MINUTES || 15),
  reliefMinutes: Number(process.env.RELIEF_NOTICE_MINUTES || 30),
  offlineMinutes: Number(process.env.OFFLINE_MINUTES || 30),
};

if (!config.token || !config.channelId) {
  fatal('DISCORD_TOKEN and CHANNEL_ID must be set (see .env.example).'); // reported only if DISCORD_TOKEN is set
  return;
}

// Notification panels (relief/staffing roles and Iron Mic). Off unless PANEL_CHANNEL_ID is set.
const notifyConfig = {
  panelChannelId: process.env.PANEL_CHANNEL_ID,
  alertChannelId: process.env.ALERT_CHANNEL_ID || process.env.PANEL_CHANNEL_ID,
  areas: parseAreas(process.env),
  certRoles: new Map(parseRoles(process.env.CERTIFICATION_ROLES, 'CERTIFICATION_ROLES').map((r) => [r.roleId, r.label.toUpperCase()])),
  ironMicRoleId: process.env.IRON_MIC_ROLE_ID,
  helpRoleId: process.env.HELP_ROLE_ID,
  expireMinutes: Math.max(0, Number(process.env.REQUEST_EXPIRE_MINUTES || 60) || 0),
  noticeMinutes: config.reliefMinutes,
  stateFile: path.join(__dirname, '..', 'notify.json'),
  showNames: config.showNames,
  positionIndex: () => names.index,
  facilities: () => latestFacilities,
};

// The status loop deletes every other message the bot has in CHANNEL_ID, so panels and alerts need their own channel.
if ([notifyConfig.panelChannelId, notifyConfig.alertChannelId].includes(config.channelId)) {
  fatal('PANEL_CHANNEL_ID and ALERT_CHANNEL_ID must be different from CHANNEL_ID.');
  return;
}

// Aircraft-on-frequency embed in CHANNEL_ID. Off unless TRAFFIC_ENABLED=true. The busy-frequency alert
// (posted in ALERT_CHANNEL_ID) is on per area once its HELP_THRESHOLD_* is above 0, and needs the panels (PANEL_CHANNEL_ID).
const num = (value, fallback) => (value === undefined || value === '' || Number.isNaN(Number(value)) ? fallback : Number(value));
const trafficConfig = {
  enabled: process.env.TRAFFIC_ENABLED === 'true',
  radiusNm: {
    cab: num(process.env.TRAFFIC_RADIUS_CAB, undefined),
    tracon: num(process.env.TRAFFIC_RADIUS_TRACON, undefined),
    enroute: num(process.env.TRAFFIC_RADIUS_ENROUTE, undefined),
  },
  help: {
    thresholds: {
      cab: num(process.env.HELP_THRESHOLD_CAB, 0),
      tracon: num(process.env.HELP_THRESHOLD_TRACON, 0),
      enroute: num(process.env.HELP_THRESHOLD_ENROUTE, 0),
    },
    cooldownMs: num(process.env.HELP_COOLDOWN_MIN, 15) * 60_000,
    hysteresis: num(process.env.HELP_HYSTERESIS, 2),
  },
};
let notifications = null;
let latestFacilities = [];

// Airspace congestion: an embed with the airborne aircraft in each ARTCC and TRACON (CONGESTION_CHANNEL_ID, or
// CHANNEL_ID under the status board), and an alert when an area gets busy (CONGESTION_ALERT: off, uncovered,
// overloaded or both) in CONGESTION_ALERT_CHANNEL_ID, or ALERT_CHANNEL_ID. Off unless CONGESTION_ENABLED=true.
const list = (value) => (value ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const congestionConfig = {
  enabled: process.env.CONGESTION_ENABLED === 'true',
  channelId: process.env.CONGESTION_CHANNEL_ID || config.channelId,
  alertMode: (process.env.CONGESTION_ALERT || 'off').toLowerCase(),
  alertChannelId: process.env.CONGESTION_ALERT_CHANNEL_ID || process.env.ALERT_CHANNEL_ID,
  roleId: process.env.CONGESTION_ROLE_ID,
  tracons: list(process.env.CONGESTION_TRACONS), // blank = every TRACON in the ARTCC data
  lookaheadMin: Math.max(0, num(process.env.CONGESTION_LOOKAHEAD_MIN, 15)),
  alert: {
    thresholds: {
      enroute: num(process.env.CONGESTION_THRESHOLD_ENROUTE, 25),
      tracon: num(process.env.CONGESTION_THRESHOLD_TRACON, 10),
    },
    cooldownMs: num(process.env.CONGESTION_COOLDOWN_MIN, 30) * 60_000,
    hysteresis: num(process.env.CONGESTION_HYSTERESIS, 3),
  },
  stateFile: path.join(__dirname, '..', 'congestion.json'),
};
if (!ALERT_MODES.includes(congestionConfig.alertMode)) {
  console.error(`CONGESTION_ALERT must be one of ${ALERT_MODES.join(', ')}; turning the congestion alert off.`);
  congestionConfig.alertMode = 'off';
}
if (congestionConfig.alertMode !== 'off' && (!congestionConfig.alertChannelId || congestionConfig.alertChannelId === config.channelId)) {
  // The status loop deletes every other bot message in CHANNEL_ID, so the alert needs a channel of its own.
  console.error('The congestion alert needs CONGESTION_ALERT_CHANNEL_ID (or ALERT_CHANNEL_ID), different from CHANNEL_ID; turning it off.');
  congestionConfig.alertMode = 'off';
}

// /ironmic: Iron Mic leaderboard (totals from vNAS Stats). Always on; IRON_MIC_ROLE_ID (if set) is pinged when one starts.
// Its embeds go above the status embeds in CHANNEL_ID, or in IRON_MIC_CHANNEL_ID if set.
const ironMicConfig = {
  stateFile: path.join(__dirname, '..', 'ironmic.json'),
  channelId: process.env.IRON_MIC_CHANNEL_ID || config.channelId,
  statusChannelId: config.channelId,
  onPosted: () => refresh(), // a new leaderboard message in CHANNEL_ID pushes the status embeds back under it
  roleId: process.env.IRON_MIC_ROLE_ID,
  // Towers and TRACONs from the vNAS ARTCC data, for /ironmic start's facility list.
  facilities: () =>
    [...(cache.index?.facilities.values() ?? [])]
      .filter((f) => f.positionType === 'Atct' || f.positionType === 'Tracon')
      .map((f) => ({ id: f.id, name: f.name })),
  facilityIndex: () => cache.index, // which callsigns each position covers, e.g. DAY's approach is CMH's
};
let ironMic = null;

// What the bot tells larry's Worker: the join sync (someone joined, so the role sync gives them their roles
// now; it needs the Server Members intent) and the position groups' list (on start and daily).
// Both are off unless WORKER_URL and BOT_EVENTS_SECRET are both set.
const workerEvents = process.env.WORKER_URL && process.env.BOT_EVENTS_SECRET ? { workerUrl: process.env.WORKER_URL, secret: process.env.BOT_EVENTS_SECRET } : null;
notifyConfig.cidOf = workerEvents ? cidLookup(workerEvents) : null;
notifyConfig.discordIdOf = workerEvents ? discordLookup(workerEvents) : null;
if (!workerEvents && (process.env.WORKER_URL || process.env.BOT_EVENTS_SECRET)) {
  console.error('The join sync and the position groups need both WORKER_URL and BOT_EVENTS_SECRET; turning them off.');
}
// The position groups' daily run: positionGroupList?.latest() is the newest { tags, tagByPositionId }, or null.
let positionGroupList = null;
// Who is on which position group, from each feed; posted to the Worker when it changes.
const positionSessions = workerEvents ? positionSessionPoster(workerEvents) : null;
// The controller feed, read with its ETag: a 304 gives back the last feed.
// With a Worker to tell, failed reads are timed: 5 minutes sends `down`, 15 an empty session list, a good read `up`.
// While the feed is down refresh() stops at the read, so the session list isn't touched until it is back.
const fetchFeed = workerEvents
  ? watchedFeed(feedReader(), feedWatch({ notify: feedNotifier(workerEvents), clearSessions: () => positionSessions.post([]) }))
  : feedReader();

const client = new Client({ intents: [GatewayIntentBits.Guilds, ...(workerEvents ? [GatewayIntentBits.GuildMembers] : [])] });
if (workerEvents) client.on(Events.GuildMemberAdd, memberJoinHandler(workerEvents));
// discord.js reconnects on its own; these are reported (console.error) rather than left to crash the bot.
client.on(Events.Error, (err) => console.error('Discord client error:', err));
client.on(Events.ShardError, (err, shardId) => console.error(`Discord connection error (shard ${shardId}):`, err));

// facility key -> { message, signature }
const posted = new Map();

// When each controller went active (the feed only has connect time). See trackActivations().
let activeSince = new Map();
let firstRefresh = true;

// Which message belongs to which facility, so a restart edits the same messages,
// plus activation times so "on since" survives a restart.
const STATE_FILE = path.join(__dirname, '..', 'state.json');

function saveState() {
  const messages = Object.fromEntries([...posted].map(([key, { message }]) => [key, message.id]));
  const state = { channelId: config.channelId, messages, activeSince: Object.fromEntries(activeSince) };
  try {
    saveStateFile(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Could not save state.json:', err.message);
  }
}

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (state.channelId !== config.channelId) return { messages: {}, activeSince: {} };
    return { messages: state.messages ?? {}, activeSince: state.activeSince ?? {} };
  } catch {
    return { messages: {}, activeSince: {} };
  }
}
let channel;
let running = false;
let again = false; // refresh() was asked for while one was running
const board = new StatusBoard(config);

// Bookings and top-down coverage need the ARTCC's facility data, so they only work when
// ARTCC_IDS is set. Both are cached since they change slowly.
const BOOKINGS_TTL = 5 * 60_000;
const INDEX_TTL = 6 * 60 * 60_000;
const cache = { index: null, indexAt: 0, bookings: [], bookingsAt: 0 };

// Short and radio names from the Indy Center CMS (IND_E_APP -> IND E, Indianapolis Approach). Refreshed daily;
// if the CMS can't be reached the last names are kept, and with none the embeds show callsigns as before.
const NAMES_TTL = 24 * 60 * 60_000;
const names = { index: null, at: 0 };

async function getNames() {
  const now = Date.now();
  if (names.index && now - names.at < NAMES_TTL) return names.index;
  try {
    names.index = buildNameIndex(await fetchCmsPositions());
    names.at = now;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] CMS position names update failed:`, err.message);
    names.at = now - NAMES_TTL + 5 * 60_000; // try again in 5 minutes, not every poll
  }
  return names.index;
}

// Congestion boundaries: fetched daily (they rarely change), last copy kept if a fetch fails.
const AREAS_TTL = 24 * 60 * 60_000;
const areasCache = { areas: null, at: 0 };

async function getAreas() {
  const now = Date.now();
  if (areasCache.areas && now - areasCache.at < AREAS_TTL) return areasCache.areas;
  const tracons = congestionConfig.tracons.length
    ? congestionConfig.tracons
    : [...(cache.index?.facilities.values() ?? [])].filter((f) => f.positionType === 'Tracon').map((f) => f.id);
  try {
    areasCache.areas = await fetchAreas(config.artccIds, [...new Set(tracons)]);
    areasCache.at = now;
    console.log(`Congestion boundaries loaded: ${areasCache.areas.map((a) => a.key).join(', ') || 'none'}.`);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Congestion boundaries update failed:`, err.message);
    areasCache.at = now - AREAS_TTL + 15 * 60_000; // try again in 15 minutes
  }
  return areasCache.areas ?? [];
}

// The congestion embed's own message when it lives outside CHANNEL_ID, and the alert memory; kept in congestion.json.
const congestion = { state: null, channel: null, alertChannel: null, signature: null };

function congestionState() {
  if (!congestion.state) {
    try {
      congestion.state = JSON.parse(fs.readFileSync(congestionConfig.stateFile, 'utf8'));
    } catch {
      congestion.state = {};
    }
    congestion.state.memory ??= {};
  }
  return congestion.state;
}

function saveCongestionState() {
  try {
    saveStateFile(congestionConfig.stateFile, JSON.stringify(congestion.state, null, 2));
  } catch (err) {
    console.error('Could not save congestion.json:', err.message);
  }
}

/** Edits (or posts) the congestion embed in its own channel. */
async function upsertCongestionMessage(embed) {
  const signature = JSON.stringify(embed.toJSON());
  if (signature === congestion.signature) return;
  const state = congestionState();
  congestion.channel ??= await client.channels.fetch(congestionConfig.channelId);
  if (state.channelId === congestionConfig.channelId && state.messageId) {
    try {
      const msg = await congestion.channel.messages.fetch(state.messageId);
      await msg.edit({ embeds: [embed] });
      congestion.signature = signature;
      return;
    } catch (err) {
      if (err.code !== 10008) throw err; // 10008 = Unknown Message (deleted) -> post a new one
    }
  }
  const msg = await congestion.channel.send({ embeds: [embed] });
  Object.assign(state, { channelId: congestionConfig.channelId, messageId: msg.id });
  congestion.signature = signature;
  saveCongestionState();
}

/** Adds or posts the congestion embed and runs the congestion alert. Never breaks the status board. */
async function addCongestion(facilities, wanted) {
  try {
    const areas = await getAreas();
    if (!areas.length) return;
    const staffed = staffing(summarize(await fetchPilots(), areas, congestionConfig), facilities);
    const embed = congestionEmbed(staffed, congestionConfig);
    if (congestionConfig.channelId === config.channelId) wanted.set('__congestion__', embed);
    else await upsertCongestionMessage(embed);

    if (congestionConfig.alertMode === 'off') return;
    const state = congestionState();
    const { fire, changed } = evaluateCongestion(state.memory, staffed, Date.now(), {
      mode: congestionConfig.alertMode,
      ...congestionConfig.alert,
    });
    if (fire.length) congestion.alertChannel ??= await client.channels.fetch(congestionConfig.alertChannelId);
    for (const a of fire) {
      await congestion.alertChannel.send(congestionAlert(a, congestionConfig)).catch((err) => {
        console.error(`[${new Date().toISOString()}] Could not post congestion alert for ${a.key}:`, err.message);
      });
    }
    if (changed) saveCongestionState();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Congestion update failed:`, err.message);
  }
}

/** @returns {{ bookings: object[], facilityTree: Map|null }} */
async function getReferenceData() {
  if (!config.artccIds.length) return { bookings: [], facilityTree: null };
  const now = Date.now();
  try {
    if (!cache.index || now - cache.indexAt > INDEX_TTL) {
      cache.index = await fetchFacilityIndex(config.artccIds);
      cache.indexAt = now;
    }
    if (now - cache.bookingsAt > BOOKINGS_TTL) {
      cache.bookings = await fetchBookings(cache.index);
      cache.bookingsAt = now;
    }
  } catch (err) {
    // Keep going with whatever we had; online/offline still works without bookings.
    console.error(`[${new Date().toISOString()}] Bookings update failed:`, err.message);
  }
  return { bookings: cache.bookings, facilityTree: cache.index?.facilities ?? null };
}

/**
 * Re-adopt the bot's own status messages after a restart so we don't post duplicates.
 * Any other message the bot posted in the channel is stale and gets cleaned up.
 */
async function loadExistingMessages() {
  const state = readState();
  activeSince = new Map(Object.entries(state.activeSince));
  const known = new Map(Object.entries(state.messages).map(([key, id]) => [id, key]));
  const leaderboard = ironMic?.messageIn(config.channelId);
  const messages = await channel.messages.fetch({ limit: 100 });
  for (const msg of messages.values()) {
    if (msg.author.id !== client.user.id || msg.id === leaderboard) continue;
    const key = known.get(msg.id);
    if (key) posted.set(key, { message: msg, signature: null });
    else await msg.delete().catch(() => {});
  }
  console.log(`Adopted ${posted.size} existing status message(s).`);
}

async function upsert(key, embed) {
  // Only touch Discord when the embed actually changed; relative timestamps update client-side.
  const signature = JSON.stringify(embed.toJSON());
  const existing = posted.get(key);
  if (existing?.signature === signature) return;

  if (existing) {
    try {
      await existing.message.edit({ embeds: [embed] });
      existing.signature = signature;
      return;
    } catch (err) {
      if (err.code !== 10008) throw err; // 10008 = Unknown Message (someone deleted it) -> repost
    }
  }
  const message = await channel.send({ embeds: [embed] });
  posted.set(key, { message, signature });
  saveState();
  await publishIfStaffing(key, message);
}

/**
 * The status channel is an announcement channel. Only staffing embeds are published (followed servers get a copy);
 * the internal '__' keys (aircraft on frequency, congestion, none online) stay local. Edits propagate on their own,
 * so this only runs when a message is first posted. Never breaks the status board.
 */
async function publishIfStaffing(key, message) {
  if (key.startsWith('__') || !message.crosspostable) return;
  try {
    await message.crosspost();
  } catch (err) {
    console.error(`Failed to publish message for ${key}:`, err.message);
  }
}

async function remove(key) {
  const existing = posted.get(key);
  posted.delete(key);
  saveState();
  await existing?.message.delete().catch((err) => {
    if (err.code !== 10008) console.error(`Failed to delete message for ${key}:`, err.message);
  });
}

/** Adds the aircraft-on-frequency embed to `wanted` and runs the busy-frequency alert. Never breaks the status board. */
async function addTraffic(feed, facilities, wanted) {
  try {
    if (!listPositions(facilities).length) return;
    const transceivers = await fetchTransceivers();
    const positions = listPositions(facilities, transceivers);
    const atcCallsigns = new Set((feed.controllers ?? []).map((c) => c.vatsimData.callsign));
    const counted = countAircraft(positions, transceivers, { atcCallsigns, radiusNm: trafficConfig.radiusNm });
    wanted.set('__traffic__', trafficEmbed(counted));
    await notifications?.helpCheck((memory) => evaluateHelp(memory, counted, Date.now(), trafficConfig.help));
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Aircraft on frequency update failed:`, err.message);
  }
}

async function refresh() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    const feed = await fetchFeed();
    // Not awaited: it catches its own errors and sends one post at a time, so the embeds don't wait on the Worker.
    positionSessions?.update(feed, positionGroupList?.latest()?.tagByPositionId);
    if (trackActivations(feed, activeSince, new Date(), firstRefresh, config.artccIds)) saveState();
    firstRefresh = false;
    const { bookings, facilityTree } = await getReferenceData(); // first, so Iron Mic has the facility data
    await ironMic?.tick(Date.now(), feed); // catches its own errors, so the status embeds still update

    // The Iron Mic leaderboard sits on top. If it's newer than any status message (just started, reposted,
    // or the order got lost), take the status messages down so they're posted again below it.
    const top = ironMic?.messageIn(config.channelId);
    if (top && [...posted.values()].some(({ message }) => BigInt(message.id) < BigInt(top))) {
      for (const key of [...posted.keys()]) await remove(key);
    }

    const facilities = groupByFacility(feed, { ...config, activeSince });
    applyNames(await getNames(), facilities, bookings);
    const entries = board.update(facilities, bookings, new Date(), facilityTree);
    latestFacilities = facilities;
    notifications?.reliefCheck(facilities, bookings).catch((err) => console.error(`[${new Date().toISOString()}] Relief notices failed:`, err.message));

    // Order matters: messages are posted in this order. Aircraft on frequency goes above the positions.
    const traffic = new Map();
    if (trafficConfig.enabled) await addTraffic(feed, facilities, traffic);
    const statuses = new Map(entries.map((e) => [e.key, statusEmbed(e, config)]));
    if (statuses.size === 0 && traffic.size === 0) statuses.set('__none__', noneOnlineEmbed(config.artccIds));
    const wanted = new Map([...traffic, ...statuses]);

    // Same idea as Iron Mic above: if the traffic embed is missing or newer than another message, repost
    // everything in order so it sits above the positions.
    if (traffic.size) {
      const t = posted.get('__traffic__');
      const outOfOrder = [...posted].some(([key, { message }]) => key !== '__traffic__' && (!t || BigInt(message.id) < BigInt(t.message.id)));
      if (outOfOrder) for (const key of [...posted.keys()]) await remove(key);
    }

    if (congestionConfig.enabled && config.artccIds.length) await addCongestion(facilities, wanted);

    for (const key of [...posted.keys()]) {
      if (!wanted.has(key)) await remove(key);
    }
    for (const [key, embed] of wanted) await upsert(key, embed);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Refresh failed:`, err.message);
  } finally {
    running = false;
  }
  if (again) {
    again = false;
    await refresh();
  }
}

client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);
  announceUp(); // first, so the "back up" post doesn't wait on (or fail with) the first refresh
  // Not awaited: it catches its own errors, and the status board doesn't wait on vNAS's ARTCC files.
  if (workerEvents) positionGroupList = startPositionGroupList(workerEvents);
  channel = await client.channels.fetch(config.channelId);
  if (!channel?.isTextBased()) throw new Error(`Channel ${config.channelId} is not a text channel`);

  ironMic = new IronMic(client, ironMicConfig); // before loadExistingMessages, so its message isn't cleaned up
  await loadExistingMessages();
  await ironMic.start(channel.guild).catch((err) => {
    console.error('/ironmic failed to start:', err.message);
    ironMic = null;
  });
  await refresh();
  setInterval(refresh, config.pollSeconds * 1000);
  console.log(`Polling every ${config.pollSeconds}s${config.artccIds.length ? ` for ${config.artccIds.join(', ')}` : ''}.`);

  if (notifyConfig.panelChannelId) {
    notifications = new Notifications(client, notifyConfig);
    await notifications.start().catch((err) => console.error('Notification panels failed to start:', err.message));
  }
});

client.login(config.token);

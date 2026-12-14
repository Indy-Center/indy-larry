// Iron Mic: how long a facility's positions were staffed while a competition runs.
// Pure data logic only (no Discord code), so it can be tested offline. ironmicCommand.js does the Discord side.
//
// Totals come from vNAS Stats (https://vnas-stats.com, source at https://github.com/kengreim/vnas-stats).
// It groups time by callsign prefix and suffix, ignoring the middle part, so LEX_APP and LEX_N_APP are both
// "LEX APP" and two approach controllers on at once count once. Only active controllers count.

const { timedFetch } = require('./http');
const STATS_URL = 'https://api.vnas-stats.com/v1/callsigns/top';
const MINUTE = 60_000;

// Positions an Iron Mic can track, in display order (top-down). suffixes are the callsign suffixes
// vNAS Stats groups by.
const POSITIONS = {
  center: { label: 'Center', suffixes: ['CTR'] },
  approach: { label: 'Approach', suffixes: ['APP', 'DEP'] },
  local: { label: 'Local', suffixes: ['TWR'] },
  ground: { label: 'Ground', suffixes: ['GND'] },
  delivery: { label: 'Delivery', suffixes: ['DEL'] }, // no longer offered; kept so older Iron Mics still show
};

// The positions /ironmic start offers, each its own option holding the facility to track it at.
const PICKABLE = ['center', 'approach', 'local', 'ground'];

/** The position type of a key: 'local' for 'local' (older runs) and for 'SDF:local'. */
function positionOf(key) {
  return key.split(':').pop();
}

/** The facility ID in a 'SDF:local' key, or null for a plain 'local' (older runs, which use facilityId). */
function facilityOf(key) {
  return key.includes(':') ? key.split(':')[0] : null;
}

/** The ARTCC in the vNAS ARTCC data, whose center positions Center tracks: 'ZID'. Null without the data. */
function centerFacilityId(index) {
  return [...(index?.facilities?.values() ?? [])].find((f) => f.positionType === 'Artcc')?.id ?? null;
}

/**
 * { center: true, local: 'sdf', ground: 'IND', approach: '' } -> the positions picked, in POSITIONS order,
 * each as { key: 'SDF:local', facilityId: 'SDF', position: 'local' }. Center is True or False, since it is
 * always the ARTCC's (centerId); the others hold the facility to track them at.
 * Throws with a message staff can read when none is picked, or Center is picked with no ARTCC known.
 */
function pickTargets(choices, centerId = null) {
  const wanted = (position) => (position === 'center' ? choices?.center === true : String(choices?.[position] ?? '').trim());
  const picked = PICKABLE.filter(wanted).map((position) => {
    const facilityId = position === 'center' ? centerId : String(choices[position]).trim().toUpperCase();
    return { key: `${facilityId}:${position}`, facilityId, position };
  });
  if (!picked.length) throw new Error('Pick at least one position: `center:True`, or a facility for another, e.g. `local:SDF`.');
  if (picked.some((t) => !t.facilityId)) throw new Error("I don't have the vNAS ARTCC data yet, so I can't tell which center to track. Try again in a minute, or check `ARTCC_IDS`.");
  return picked;
}

/**
 * Which facility in the vNAS ARTCC data owns each position for facilityId (see resolveCallsigns()), as
 * position -> facility (undefined if there's none, like a tower with no TRACON over it). Null when
 * facilityId isn't in the data.
 */
function ownerFacilities(index, facilityId) {
  const facilities = [...(index?.facilities?.values() ?? [])];
  const facility = facilities.find((f) => f.id === facilityId);
  if (!facility) return null;

  const parentOf = (f) => facilities.find((p) => p.childKeys.includes(f.key));
  let artcc = facility;
  while (artcc && artcc.positionType !== 'Artcc') artcc = parentOf(artcc);
  const tracon = [facility, parentOf(facility)].find((f) => f?.positionType === 'Tracon');
  return (key) => (key === 'center' ? artcc : key === 'approach' ? tracon : facility);
}

/** "Lexington ATCT/TRACON" -> "Lexington", "Indianapolis ARTCC" -> "Indianapolis". */
function placeName(name) {
  return String(name ?? '').replace(/\s+(ATCT\/TRACON|ATCT|TRACON|ARTCC)$/i, '').trim();
}

/**
 * The place name for each position's title, from the facility that owns it: LEX's center is
 * "Indianapolis" and DAY's approach "Columbus". Without the data, the facility's own name or ID.
 * @returns {Record<string, string>}
 */
function resolvePlaces(index, facilityId, keys, facilityName = null) {
  const owners = ownerFacilities(index, facilityId);
  const fallback = placeName(facilityName) || facilityId;
  return Object.fromEntries(keys.map((key) => [key, placeName(owners?.(key)?.name) || fallback]));
}

/**
 * The vNAS Stats callsigns each position covers for a facility, worked out from the vNAS ARTCC data
 * (fetchFacilityIndex() in feed.js):
 *   center              the ARTCC's center positions, so LEX's center is IND_CTR
 *   approach            the TRACON over the facility: itself, or the parent of a tower under one, so
 *                       DAY's approach is CMH's (CMH_APP and DAY_APP). A tower with no TRACON has none.
 *   local/ground/delivery  the facility's own positions
 * Callsigns are cut to prefix and suffix the way vNAS Stats groups them, so IND_E_TWR and IND_W_TWR are
 * both IND_TWR. Without the data, each position is just <facility>_<suffix>.
 * @returns {Record<string, string[]>} position -> callsigns like 'CMH_APP', empty if the facility has none
 */
function resolveCallsigns(index, facilityId, keys) {
  const owners = ownerFacilities(index, facilityId);
  if (!owners) return Object.fromEntries(keys.map((k) => [k, POSITIONS[k].suffixes.slice(0, 1).map((s) => `${facilityId}_${s}`)]));

  const callsignsOf = new Map(); // facility key -> its position callsigns
  for (const [callsign, p] of index.positions ?? []) {
    if (!callsignsOf.has(p.key)) callsignsOf.set(p.key, []);
    callsignsOf.get(p.key).push(callsign);
  }

  return Object.fromEntries(
    keys.map((key) => {
      const names = new Set();
      for (const callsign of callsignsOf.get(owners(key)?.key) ?? []) {
        const parts = callsign.split('_');
        const suffix = parts[parts.length - 1];
        if (parts.length > 1 && POSITIONS[key].suffixes.includes(suffix)) names.add(`${parts[0]}_${suffix}`);
      }
      return [key, [...names].sort()];
    }),
  );
}

function statsUrl(start, end) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `${STATS_URL}?start=${encodeURIComponent(iso(start))}&end=${encodeURIComponent(iso(end))}`;
}

async function fetchStats(start, end) {
  const res = await timedFetch(statsUrl(start, end), { headers: { 'User-Agent': 'indy-larry (Indy Center Discord bot)' } });
  if (!res.ok) throw new Error(`vNAS Stats request failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Picks the tracked positions out of a vNAS Stats response, with each one's network rank.
 * A position's time is the sum of its callsigns (CMH approach = CMH_APP + DAY_APP). The response ranks
 * the network's top callsigns by time, so a listed position gets its rank among the other callsigns of
 * its kind (towers among TWR, approaches among APP and DEP) and
 * the gap to the one just above it (or, at #1, its lead over #2). Callsigns with the same time share a
 * rank and count as tied; a tie for #1 has no lead. A position with none of its callsigns
 * listed had less time than the last one listed; that's kept as "under", rather than shown as zero.
 * @param {Record<string, string[]>} callsigns  resolveCallsigns() output
 * @returns {{ elapsedMs: number, fetchedAt: number, ranked: number,
 *   positions: Record<string, {ms: number, rank?: number, tied?: number, ahead?: {callsign: string, gapMs: number}, lead?: {callsign: string, gapMs: number}}|{underMs: number}> }}
 */
function readStats(stats, callsigns) {
  const list = [...(stats.callsigns ?? [])].sort((a, b) => b.durationSeconds - a.durationSeconds);
  const floor = list.length ? list[list.length - 1].durationSeconds * 1000 : 0;
  const name = (c) => `${c.prefix}_${c.suffix}`;
  const positions = {};
  for (const [key, names] of Object.entries(callsigns)) {
    const mine = list.filter((c) => names.includes(name(c)));
    if (!mine.length) {
      positions[key] = list.length ? { underMs: floor } : { ms: 0 };
      continue;
    }
    const seconds = mine.reduce((sum, c) => sum + c.durationSeconds, 0);
    // Ranked like vnas-stats.com: against the same kind of position only, so a tower against towers.
    const others = list.filter((c) => !mine.includes(c) && POSITIONS[positionOf(key)].suffixes.includes(c.suffix));
    const above = others.filter((c) => c.durationSeconds > seconds);
    const tied = others.filter((c) => c.durationSeconds === seconds).length;
    const t = { ms: seconds * 1000, rank: above.length + 1 };
    if (tied) t.tied = tied; // everyone on since the start has the same time, so early on most are tied
    const next = above[above.length - 1];
    if (next) t.ahead = { callsign: name(next), gapMs: (next.durationSeconds - seconds) * 1000 };
    else if (others[0] && !tied) t.lead = { callsign: name(others[0]), gapMs: (seconds - others[0].durationSeconds) * 1000 };
    positions[key] = t;
  }
  return {
    elapsedMs: (stats.actualElapsedDurationSeconds ?? 0) * 1000,
    ranked: list.length,
    fetchedAt: Date.parse(stats.requestedAt) || Date.now(),
    positions,
  };
}

/**
 * The callsigns with an active (non-observer) controller on the vNAS feed, cut to prefix and suffix the way
 * vNAS Stats groups them, so LEX_N_APP is LEX_APP.
 * @returns {Set<string>}
 */
function onlineCallsigns(feed) {
  const online = new Set();
  for (const c of feed?.controllers ?? []) {
    if (c.isObserver || !c.isActive) continue;
    const parts = String(c.vatsimData?.callsign ?? '').split('_');
    if (parts.length > 1) online.add(`${parts[0]}_${parts[parts.length - 1]}`);
  }
  return online;
}

/** Midnight UTC on the 1st of the month `ms` falls in. An Iron Mic always counts from there. */
function monthStart(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Midnight UTC on the 1st of the month after the one `ms` falls in, when that month's totals stop. */
function monthEnd(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/**
 * "371h left in the month (until 0000Z Nov 1)". Whole hours only, so the leaderboard is edited once an
 * hour for it rather than every minute; the last hour reads "Under 1h".
 */
function monthRemaining(startedAt, now) {
  const end = monthEnd(startedAt);
  const hours = Math.floor(Math.max(0, end - now) / (60 * MINUTE));
  const until = `until 0000Z ${new Date(end).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} 1`;
  if (now >= end) return `Month over (${until.replace('until', 'ended')})`;
  return `${hours ? `${hours}h` : 'Under 1h'} left in the month (${until})`;
}

/** A fresh competition, saved as-is to ironmic.json. */
function newCompetition({ facilityId, facilityName = null, positions, callsigns, places, channelId, startedAt }) {
  return {
    facilityId, // 'LEX', or 'IND/SDF' when the positions are at several facilities
    facilityName,
    positions, // keys like 'SDF:local'; older runs have plain 'local' and take facilityId
    callsigns, // resolveCallsigns() output, fixed for the whole run
    places, // resolvePlaces() output, for the titles
    channelId,
    messageId: null,
    startedAt,
    endedAt: null,
    totals: null, // readStats() output, refreshed every few minutes
    final: false, // true once totals have been fetched for the whole run after it ended
  };
}

/** 151_800_000 -> "42h 10m"; under an hour -> "35m". */
function formatDuration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

// Grey: none of the status colors (green, yellow, red, blue) or the congestion and alert colors.
const NEUTRAL_COLOR = 0x95a5a6;

const MEDALS = { 1: '🥇', 2: '🥈', 3: '🥉' };

function percent(ms, elapsed) {
  if (elapsed <= 0) return 0;
  return Math.min(100, Math.round((ms / elapsed) * 100));
}

/**
 * One embed per tracked position, in POSITIONS order (Center first), as plain JSON (discord.js accepts it
 * as-is). While it runs, a 🟢 goes before the callsign ahead of or behind a position if someone is on it
 * right now (`online`, from onlineCallsigns()), and a "🟢 On frequency now" line tops our own position's embed
 * while one of its callsigns is staffed. They go out together in one message. The last one's footer credits vnas-stats.com and, while
 * it runs, counts down the Zulu hours left in the month.
 */
function competitionEmbeds(comp, now = Date.now(), online = new Set()) {
  const ended = Boolean(comp.endedAt);
  const totals = comp.totals;
  const fallback = placeName(comp.facilityName) || comp.facilityId;

  const embeds = comp.positions.map((key) => {
    const t = totals?.positions[key];
    let line;
    if (!t) line = '*Waiting for the first totals…*';
    else if (t.underMs != null) line = `**Under ${formatDuration(t.underMs)}** staffed · outside the network's top ${totals.ranked}`;
    else line = `**${formatDuration(t.ms)}** staffed · ${percent(t.ms, totals.elapsedMs)}% Uptime`;

    // Our own position: a green line while someone is on it right now (any of its callsigns).
    const mine = !ended && (comp.callsigns?.[key] ?? []).some((callsign) => online.has(callsign));
    const lines = mine ? ['🟢 **On frequency now**', line] : [line];
    if (t?.rank) {
      let rank = `${MEDALS[t.rank] ? `${MEDALS[t.rank]} ` : ''}**#${t.rank}**`;
      if (t.tied) rank += ` · tied with ${t.tied} other${t.tied === 1 ? '' : 's'}`;
      const dot = (callsign) => (!ended && online.has(callsign) ? `🟢 ${callsign}` : callsign);
      if (t.ahead) rank += ` · ${formatDuration(t.ahead.gapMs)} behind ${dot(t.ahead.callsign)}`;
      else if (t.lead) rank += ` · ${formatDuration(t.lead.gapMs)} ahead of ${dot(t.lead.callsign)}`;
      lines.push(rank);
    }
    if (ended && !comp.final) lines.push('*Fetching the final totals…*');

    const title = `${comp.places?.[key] ?? facilityOf(key) ?? fallback} ${POSITIONS[positionOf(key)].label} Iron Mic`;
    return {
      color: NEUTRAL_COLOR,
      title: ended ? `🏁 ${title}: final` : `🎙️ ${title}`,
      description: lines.join('\n'),
    };
  });

  const last = embeds[embeds.length - 1];
  if (last) {
    const credit = 'Totals from vnas-stats.com';
    last.footer = { text: ended ? credit : `${monthRemaining(comp.startedAt, now)}\n${credit}` };
  }
  return embeds;
}

module.exports = {
  STATS_URL,
  POSITIONS,
  PICKABLE,
  pickTargets,
  centerFacilityId,
  positionOf,
  facilityOf,
  resolveCallsigns,
  resolvePlaces,
  placeName,
  statsUrl,
  fetchStats,
  readStats,
  onlineCallsigns,
  monthStart,
  newCompetition,
  formatDuration,
  competitionEmbeds,
};

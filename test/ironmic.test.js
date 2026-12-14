const test = require('node:test');
const assert = require('node:assert/strict');
const { pickTargets, centerFacilityId, resolveCallsigns, resolvePlaces, statsUrl, readStats, onlineCallsigns, monthStart, newCompetition, formatDuration, competitionEmbeds } = require('../src/ironmic');

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-10-01T00:00:00Z');

/** A vNAS Stats /v1/callsigns/top response. */
const stats = (callsigns, elapsedHours = 72) => ({
  requestedAt: '2026-10-04T00:00:00.123456789Z',
  start: '2026-10-01T00:00:00Z',
  end: '2026-10-04T00:00:00Z',
  actualElapsedDurationSeconds: elapsedHours * 3600,
  callsigns: callsigns.map(([prefix, suffix, hours]) => ({ prefix, suffix, durationSeconds: hours * 3600, isActive: false })),
});

/** A fetchFacilityIndex() result shaped like a slice of ZID. */
function zid() {
  const tree = {
    ZID: { type: 'Artcc', children: ['CMH', 'LEX', 'PKB'], positions: ['IND_83_CTR', 'IND_EM_CTR', 'ZID_TMU'] },
    CMH: { type: 'Tracon', children: ['DAY'], positions: ['CMH_N_APP', 'DAY_M_APP', 'DAY_U_APP', 'CMH_E_TWR', 'CMH_W_TWR', 'CMH_GND', 'CMH_DEL'] },
    DAY: { type: 'Atct', children: [], positions: ['DAY_TWR', 'DAY_GND', 'DAY_DEL'] },
    LEX: { type: 'Tracon', children: [], positions: ['LEX_E_APP', 'LEX_TWR', 'LEX_GND', 'LEX_DEL'] },
    PKB: { type: 'Atct', children: [], positions: ['PKB_TWR', 'PKB_GND', 'PKB_EM_TWR'] },
  };
  const facilities = new Map();
  const positions = new Map();
  for (const [id, f] of Object.entries(tree)) {
    const key = `ZID:${id}`;
    facilities.set(key, { key, id, name: id, positionType: f.type, childKeys: f.children.map((c) => `ZID:${c}`) });
    for (const callsign of f.positions) positions.set(callsign, { key, facilityId: id });
  }
  return { facilities, positions };
}

test('pickTargets keeps the positions picked, top-down, with Center as True or False at the ARTCC', () => {
  const keys = (choices) => pickTargets(choices, 'ZID').map((t) => t.key);
  assert.deepEqual(keys({ local: 'lex', approach: 'LEX' }), ['LEX:approach', 'LEX:local']);
  assert.deepEqual(keys({ ground: 'IND', local: ' ', center: true }), ['ZID:center', 'IND:ground']);
  assert.deepEqual(keys({ ground: 'IND', local: 'SDF', approach: 'CVG', center: true }), ['ZID:center', 'CVG:approach', 'SDF:local', 'IND:ground']);
  assert.deepEqual(keys({ ground: 'IND', center: false }), ['IND:ground']);
  assert.deepEqual(keys({ ground: 'IND', center: null }), ['IND:ground']);
  assert.deepEqual(pickTargets({ center: true }, 'ZID'), [{ key: 'ZID:center', facilityId: 'ZID', position: 'center' }]);
  assert.throws(() => pickTargets({ center: true }), /which center/);
  assert.throws(() => pickTargets({ center: false }, 'ZID'), /at least one/);
  assert.deepEqual(pickTargets({ local: 'sdf' }), [{ key: 'SDF:local', facilityId: 'SDF', position: 'local' }]);
  assert.deepEqual(keys({ ground: 'IND', delivery: 'IND' }), ['IND:ground']); // delivery isn't offered
  assert.throws(() => pickTargets({ local: '', approach: null }), /at least one/);
  assert.throws(() => pickTargets({}), /at least one/);
});

test('Center is tracked at the ARTCC in the vNAS data: its callsigns and place come from there', () => {
  const index = zid();
  assert.equal(centerFacilityId(index), 'ZID');
  assert.equal(centerFacilityId(null), null);
  assert.deepEqual(resolveCallsigns(index, 'ZID', ['center']), { center: ['IND_CTR'] });
  const { COMMAND } = require('../src/ironmicCommand');
  const start = COMMAND.options.find((o) => o.name === 'start').options;
  assert.deepEqual(start.map((o) => [o.name, o.type, Boolean(o.autocomplete)]), [['center', 5, false], ['approach', 3, true], ['local', 3, true], ['ground', 3, true], ['ping', 5, false]]);
});

test('resolveCallsigns: center from the ARTCC, approach from the TRACON over it, the rest its own', () => {
  const all = ['center', 'approach', 'local', 'ground', 'delivery'];
  assert.deepEqual(resolveCallsigns(zid(), 'LEX', all), {
    center: ['IND_CTR'],
    approach: ['LEX_APP'],
    local: ['LEX_TWR'],
    ground: ['LEX_GND'],
    delivery: ['LEX_DEL'],
  });
  // A TRACON's approach covers every prefix it owns; its split towers are one callsign.
  assert.deepEqual(resolveCallsigns(zid(), 'CMH', ['approach', 'local']), { approach: ['CMH_APP', 'DAY_APP'], local: ['CMH_TWR'] });
  // A tower under a TRACON gets the TRACON's approach.
  assert.deepEqual(resolveCallsigns(zid(), 'DAY', ['approach', 'local']), { approach: ['CMH_APP', 'DAY_APP'], local: ['DAY_TWR'] });
  // A tower straight under the ARTCC has no approach.
  assert.deepEqual(resolveCallsigns(zid(), 'PKB', ['approach', 'local', 'delivery']), { approach: [], local: ['PKB_TWR'], delivery: [] });
  // Without the vNAS data, it's just the facility ID.
  assert.deepEqual(resolveCallsigns(null, 'LEX', ['center', 'approach']), { center: ['LEX_CTR'], approach: ['LEX_APP'] });
});

test('resolvePlaces names each position after the facility that owns it, without the facility type', () => {
  const index = zid();
  const names = { ZID: 'Indianapolis ARTCC', CMH: 'Columbus ATCT/TRACON', DAY: 'Dayton ATCT', LEX: 'Lexington ATCT/TRACON', PKB: 'Parkersburg ATCT' };
  for (const f of index.facilities.values()) f.name = names[f.id];
  assert.deepEqual(resolvePlaces(index, 'LEX', ['center', 'approach', 'local']), { center: 'Indianapolis', approach: 'Lexington', local: 'Lexington' });
  assert.deepEqual(resolvePlaces(index, 'DAY', ['approach', 'ground']), { approach: 'Columbus', ground: 'Dayton' });
  assert.deepEqual(resolvePlaces(null, 'LEX', ['local'], 'Lexington ATCT/TRACON'), { local: 'Lexington' });
  assert.deepEqual(resolvePlaces(null, 'LEX', ['local']), { local: 'LEX' });
});

test('statsUrl sends whole-second UTC times', () => {
  assert.equal(
    statsUrl(T0 + 123, T0 + 2 * HOUR),
    'https://api.vnas-stats.com/v1/callsigns/top?start=2026-10-01T00%3A00%3A00Z&end=2026-10-01T02%3A00%3A00Z',
  );
});

test('readStats picks out the callsigns, and an unlisted position is under the cut-off', () => {
  const r = readStats(stats([['SAN', 'TWR', 20], ['LEX', 'TWR', 10], ['LEX', 'GND', 4], ['SDF', 'APP', 3], ['HSV', 'APP', 2]]), {
    local: ['LEX_TWR'],
    approach: ['LEX_APP'],
  });
  assert.deepEqual(r.positions, {
    local: { ms: 10 * HOUR, rank: 2, ahead: { callsign: 'SAN_TWR', gapMs: 10 * HOUR } },
    approach: { underMs: 2 * HOUR },
  });
  assert.equal(r.ranked, 5);
  const first = readStats(stats([['SDF', 'TWR', 3], ['LEX', 'TWR', 4.5]]), { local: ['LEX_TWR'] }).positions.local;
  assert.deepEqual(first, { ms: 4.5 * HOUR, rank: 1, lead: { callsign: 'SDF_TWR', gapMs: 1.5 * HOUR } });
  assert.equal(r.elapsedMs, 72 * HOUR);
  assert.equal(r.fetchedAt, Date.parse('2026-10-04T00:00:00.123Z'));
  assert.deepEqual(readStats(stats([]), { local: ['LEX_TWR'] }).positions, { local: { ms: 0 } });
});

test('readStats adds up a position with several callsigns and ranks the total against the rest', () => {
  const r = readStats(stats([['NY', 'APP', 12], ['CMH', 'APP', 8], ['SDF', 'APP', 7], ['DAY', 'APP', 3]]), { approach: ['CMH_APP', 'DAY_APP'] });
  assert.deepEqual(r.positions.approach, { ms: 11 * HOUR, rank: 2, ahead: { callsign: 'NY_APP', gapMs: 1 * HOUR } });
});

test('readStats ranks a position against its own kind only, like vnas-stats.com', () => {
  const r = readStats(stats([['BOS', 'TWR', 18.2], ['MEM', 'GND', 13.6], ['ZTL', 'CTR', 30], ['DFW', 'TWR', 15], ['LEX', 'TWR', 13.6], ['SLC', 'TWR', 12.5]]), {
    local: ['LEX_TWR'],
  });
  assert.equal(r.positions.local.rank, 3);
  assert.equal(r.positions.local.tied, undefined);
  assert.equal(r.positions.local.ahead.callsign, 'DFW_TWR');
  assert.equal(formatDuration(r.positions.local.ahead.gapMs), '1h 24m');
});

test('callsigns with the same time are tied, and a tie for #1 has no lead', () => {
  const r = readStats(
    stats([['SEA', 'TWR', 0.5], ['ATL', 'TWR', 0.5], ['LEX', 'TWR', 0.5], ['ATL', 'GND', 0.5], ['BOS', 'GND', 0.4], ['LEX', 'GND', 0.4], ['MIA', 'TWR', 0.3]]),
    { local: ['LEX_TWR'], ground: ['LEX_GND'] },
  );
  assert.deepEqual(r.positions.local, { ms: 0.5 * HOUR, rank: 1, tied: 2 });
  assert.deepEqual(r.positions.ground, { ms: 0.4 * HOUR, rank: 2, tied: 1, ahead: { callsign: 'ATL_GND', gapMs: 0.1 * HOUR } });

  const comp = newCompetition({ facilityId: 'LEX', positions: ['local', 'ground'], callsigns: { local: ['LEX_TWR'], ground: ['LEX_GND'] }, channelId: 'c', startedAt: T0 });
  comp.totals = r;
  const [twr, gnd] = competitionEmbeds(comp);
  assert.equal(twr.description.split('\n')[1], '🥇 **#1** · tied with 2 others');
  assert.equal(gnd.description.split('\n')[1], '🥈 **#2** · tied with 1 other · 6m behind ATL_GND');
});

test('one embed per position, top-down, with totals, percentages and network rank', () => {
  const comp = newCompetition({
    facilityId: 'LEX',
    facilityName: 'Lexington ATCT/TRACON',
    positions: ['approach', 'local'],
    callsigns: { approach: ['LEX_APP'], local: ['LEX_TWR'] },
    channelId: 'c',
    startedAt: T0,
  });
  assert.match(competitionEmbeds(comp)[0].description, /Waiting for the first totals/);

  comp.totals = readStats(stats([['BOS', 'TWR', 19.25], ['LEX', 'TWR', 18], ['HSV', 'APP', 2]]), comp.callsigns);
  const [app, twr] = competitionEmbeds(comp);
  assert.equal(app.title, '🎙️ Lexington Approach Iron Mic');
  assert.equal(app.description, "**Under 2h 00m** staffed · outside the network's top 3");
  assert.equal(app.footer, undefined);
  assert.equal(twr.title, '🎙️ Lexington Local Iron Mic');
  assert.equal(twr.description, '**18h 00m** staffed · 25% Uptime\n🥈 **#2** · 1h 15m behind BOS_TWR');
  assert.equal(twr.color, 0x95a5a6);

  const cmh = newCompetition({ facilityId: 'DAY', positions: ['approach'], callsigns: { approach: ['CMH_APP', 'DAY_APP'] }, places: { approach: 'Columbus' }, channelId: 'c', startedAt: T0 });
  assert.equal(competitionEmbeds(cmh)[0].title, '🎙️ Columbus Approach Iron Mic');
});

test('an ended competition says so until its final totals are in', () => {
  const comp = newCompetition({ facilityId: 'LEX', positions: ['local'], callsigns: { local: ['LEX_TWR'] }, channelId: 'c', startedAt: T0 });
  comp.endedAt = T0 + 72 * HOUR;
  comp.totals = readStats(stats([['LEX', 'TWR', 36]]), comp.callsigns);
  let [e] = competitionEmbeds(comp);
  assert.equal(e.title, '🏁 LEX Local Iron Mic: final');
  assert.equal(e.description, '**36h 00m** staffed · 50% Uptime\n🥇 **#1**\n*Fetching the final totals…*');
  assert.equal(e.footer.text, 'Totals from vnas-stats.com');

  comp.final = true;
  [e] = competitionEmbeds(comp);
  assert.equal(e.description, '**36h 00m** staffed · 50% Uptime\n🥇 **#1**');
});

test('a running competition counts down the Zulu hours left in the month', () => {
  const comp = newCompetition({ facilityId: 'LEX', positions: ['local'], callsigns: { local: ['LEX_TWR'] }, channelId: 'c', startedAt: T0 });
  const footer = (now) => competitionEmbeds(comp, now)[0].footer.text;
  // October has 744h; 3h 30m in leaves 740h 30m, shown as whole hours.
  assert.equal(footer(T0 + 3.5 * HOUR), '740h left in the month (until 0000Z Nov 1)\nTotals from vnas-stats.com');
  assert.equal(footer(Date.parse('2026-10-31T23:15:00Z')), 'Under 1h left in the month (until 0000Z Nov 1)\nTotals from vnas-stats.com');
  assert.equal(footer(Date.parse('2026-11-01T00:05:00Z')), 'Month over (ended 0000Z Nov 1)\nTotals from vnas-stats.com');

  const dec = newCompetition({ facilityId: 'LEX', positions: ['local'], callsigns: { local: ['LEX_TWR'] }, channelId: 'c', startedAt: Date.parse('2026-12-01T00:00:00Z') });
  assert.match(competitionEmbeds(dec, Date.parse('2026-12-31T22:00:00Z'))[0].footer.text, /^2h left in the month \(until 0000Z Jan 1\)/);
});

test('a green circle marks the callsign ahead or behind while someone is on it', () => {
  const comp = newCompetition({ facilityId: 'ATL', positions: ['local'], callsigns: { local: ['ATL_TWR'] }, channelId: 'c', startedAt: T0 });
  comp.totals = readStats(stats([['BOS', 'TWR', 20], ['ATL', 'TWR', 10]]), comp.callsigns);
  const online = onlineCallsigns({
    controllers: [
      { isActive: true, isObserver: false, vatsimData: { callsign: 'BOS_E_TWR' } },
      { isActive: false, isObserver: false, vatsimData: { callsign: 'ATL_TWR' } },
    ],
  });
  assert.deepEqual([...online], ['BOS_TWR']);
  assert.match(competitionEmbeds(comp, T0 + HOUR, online)[0].description, /behind 🟢 BOS_TWR$/);
  assert.match(competitionEmbeds(comp, T0 + HOUR)[0].description, /behind BOS_TWR$/);
});

test('our own position shows a green line while one of its callsigns is staffed, and not once ended', () => {
  const comp = newCompetition({ facilityId: 'ATL', positions: ['local', 'ground'], callsigns: { local: ['ATL_TWR'], ground: ['ATL_GND'] }, channelId: 'c', startedAt: T0 });
  comp.totals = readStats(stats([['ATL', 'TWR', 10], ['ATL', 'GND', 5]]), comp.callsigns);
  const online = onlineCallsigns({ controllers: [{ isActive: true, isObserver: false, vatsimData: { callsign: 'ATL_E_TWR' } }] });
  const [twr, gnd] = competitionEmbeds(comp, T0 + HOUR, online);
  assert.match(twr.description, /^🟢 \*\*On frequency now\*\*\n/);
  assert.doesNotMatch(gnd.description, /On frequency now/);
  assert.doesNotMatch(competitionEmbeds(comp, T0 + HOUR)[0].description, /On frequency now/);
  comp.endedAt = T0 + 2 * HOUR;
  assert.doesNotMatch(competitionEmbeds(comp, T0 + 2 * HOUR, online)[0].description, /On frequency now/);
});

test('monthStart is midnight UTC on the 1st', () => {
  assert.equal(monthStart(Date.parse('2026-10-04T02:07:00Z')), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(monthStart(Date.parse('2026-10-01T00:00:00Z')), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(monthStart(Date.parse('2026-12-31T23:59:59Z')), Date.parse('2026-12-01T00:00:00Z'));
});

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0m');
  assert.equal(formatDuration(35 * MIN + 59_000), '35m');
  assert.equal(formatDuration((42 * 60 + 5) * MIN), '42h 05m');
});

test('positions at different facilities rank by their position type and are titled by their own facility', () => {
  const comp = newCompetition({
    facilityId: 'IND/SDF',
    positions: ['IND:ground', 'SDF:local'],
    callsigns: { 'IND:ground': ['IND_GND'], 'SDF:local': ['SDF_TWR'] },
    places: { 'IND:ground': 'Indianapolis', 'SDF:local': 'Louisville' },
    channelId: 'c',
    startedAt: T0,
  });
  comp.totals = readStats(stats([['BOS', 'TWR', 20], ['SDF', 'TWR', 10], ['IND', 'GND', 4]]), comp.callsigns);
  assert.equal(comp.totals.positions['IND:ground'].rank, 1);
  assert.equal(comp.totals.positions['SDF:local'].rank, 2);
  assert.deepEqual(competitionEmbeds(comp).map((e) => e.title), ['🎙️ Indianapolis Ground Iron Mic', '🎙️ Louisville Local Iron Mic']);
});

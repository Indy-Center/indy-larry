const test = require('node:test');
const assert = require('node:assert/strict');
const { positionGroups } = require('../src/positionGroups');

// Saved copies of vNAS's data API files for ZID and its neighbour ZDC (the id, lastUpdatedAt and facility tree).
const ZID = require('./fixtures/vnas-ZID.json');
const ZDC = require('./fixtures/vnas-ZDC.json');

const clone = (o) => structuredClone(o);

/** An ARTCC file with no positions or facilities, for the neighbours that have no saved copy. */
const emptyArtcc = (id) => ({ id, facility: { id, type: 'Artcc', name: id, childFacilities: [], positions: [] } });

/** A fake fetch serving the given ARTCC files by id; any other Z id gets an empty ARTCC, anything else a 404. */
function fakeFetch(files = { ZID, ZDC }, { failFor } = {}) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const id = String(url).split('/').pop();
    if (id === failFor) return new Response('boom', { status: 500 });
    const body = files[id] ?? (/^Z/.test(id) ? emptyArtcc(id) : null);
    if (!body) return new Response('"ARTCC not found."', { status: 404 });
    return new Response(JSON.stringify(body));
  };
  return { fetchImpl, urls };
}

async function run(files, opts) {
  const logs = [];
  const { fetchImpl, urls } = fakeFetch(files, opts);
  const result = await positionGroups('ZID', fetchImpl, { log: (m) => logs.push(m) });
  return { ...result, logs, urls };
}

function* facilities(f) {
  yield f;
  for (const c of f.childFacilities) yield* facilities(c);
}
const findFacility = (file, id) => [...facilities(file.facility)].find((f) => f.id === id);
const position = (file, callsign) =>
  [...facilities(file.facility)].flatMap((f) => f.positions).find((p) => p.callsign === callsign);

test('scope: the home tree, and only a neighbour\'s own center sectors and approach positions', async () => {
  const { tagByPositionId } = await run();
  const has = (file, callsign) => position(file, callsign).id in tagByPositionId;

  assert.ok(has(ZID, 'PKB_TWR'), 'a home-tree tower is in');
  assert.ok(has(ZID, 'IND_FX_RMP'), 'a home-tree ramp is in');
  assert.ok(has(ZDC, 'DC_32_CTR'), "a neighbour's center sector is in");
  assert.ok(has(ZDC, 'ROA_E_APP'), "a neighbour's APP is in");
  assert.ok(!has(ZDC, 'ROA_TWR'), "a neighbour's tower is out");
  assert.ok(!has(ZDC, 'ROA_GND'), "a neighbour's ground is out");
  // LYH is ROA's child facility; PCT is a child of ZDC, not one of ZID's neighbours.
  for (const p of findFacility(ZDC, 'LYH').positions) assert.ok(!(p.id in tagByPositionId), p.callsign);
  for (const p of findFacility(ZDC, 'PCT').positions) assert.ok(!(p.id in tagByPositionId), p.callsign);
});

test('TMU positions stay', async () => {
  const { tags, tagByPositionId } = await run();
  assert.equal(tagByPositionId[position(ZID, 'ZID_TMU').id], 'ZID 01');
  assert.equal(tagByPositionId[position(ZDC, 'DC_TMU').id], 'ZDC 99');
  assert.ok(tags.includes('ZID 01'));
});

test('a position on 121.500 gets no tag, at home or at a neighbour', async () => {
  const { tags, tagByPositionId } = await run();
  for (const [file, callsign] of [[ZID, 'IND_EM_CTR'], [ZID, 'PKB_EM_TWR'], [ZDC, 'DC_98_CTR'], [ZDC, 'ROA_GG_APP']]) {
    assert.equal(position(file, callsign).frequency, 121_500_000);
    assert.ok(!(position(file, callsign).id in tagByPositionId), callsign);
  }
  assert.ok(!tags.includes('ZID 00'));
});

test('the tag: short name trimmed, else facility and ERAM sector, else facility and callsign suffix', async () => {
  const zid = clone(ZID);
  const flm = [...facilities(zid.facility)].flatMap((f) => f.positions).find((p) => p.callsign === 'IND_83_CTR');
  flm.shortName = '  FLM 83 ';
  const pkb = [...facilities(zid.facility)].flatMap((f) => f.positions).find((p) => p.callsign === 'PKB_GND');
  pkb.shortName = '   ';

  const { tagByPositionId } = await run({ ZID: zid, ZDC });
  assert.equal(tagByPositionId[flm.id], 'FLM 83');
  assert.equal(tagByPositionId[position(ZDC, 'DC_32_CTR').id], 'ZDC 32');
  assert.equal(tagByPositionId[position(ZDC, 'ROA_E_APP').id], 'ROA APP');
  assert.equal(tagByPositionId[pkb.id], 'PKB GND', 'a blank short name falls through to the callsign');
});

test('positions sharing a tag map to it and give one entry in the list', async () => {
  const { tags, tagByPositionId } = await run();
  const roa = ['ROA_W_APP', 'ROA_Y_APP', 'ROA_E_APP', 'ROA_N_APP', 'ROA_S_APP'].map((c) => position(ZDC, c).id);
  for (const id of roa) assert.equal(tagByPositionId[id], 'ROA APP');
  assert.equal(tags.filter((t) => t === 'ROA APP').length, 1);
  assert.equal(new Set(tags).size, tags.length);
  assert.deepEqual(new Set(tags), new Set(Object.values(tagByPositionId)));
});

test('the full order: TMU block, centers A–Z, then facilities A–Z each followed by its children, by tier inside', async () => {
  const { tags } = await run();
  const firstFacilityTag = tags.indexOf('CMH FR');

  // The TMU block leads, A–Z by tag, and its tags are not among the centers.
  assert.deepEqual(tags.slice(0, 2), ['ZDC 99', 'ZID 01']);
  const centers = tags.slice(2, firstFacilityTag);

  // Centers: the home ARTCC's sectors and the neighbour's in one A–Z run.
  assert.equal(centers[0], 'ABB 18');
  assert.deepEqual(centers, [...centers].sort());
  for (const t of ['FLM 83', 'UNV 77', 'ZDC 01', 'ZDC 32']) assert.ok(centers.includes(t), t);
  assert.ok(!centers.includes('ZID 01') && !centers.includes('ZDC 99'));
  assert.ok(centers.every((t) => !/ (APP|LC|GC|CD)$/.test(t)));

  // CMH: approach tags A–Z, then tower, ground, delivery; then its children A–Z by id, each by tier.
  assert.deepEqual(tags.slice(firstFacilityTag, firstFacilityTag + 28), [
    'CMH FR', 'CMH MR', 'CMH NR', 'CMH NS', 'CMH SR', 'CMH SS', 'CMH UR', 'CMH XR', 'CMH LC', 'CMH GC', 'CMH CD',
    'DAY LC', 'DAY GC', 'DAY CD', 'FFO LC', 'FFO GC', 'ILN LC', 'ILN GC', 'ILN CD', 'LCK LC', 'LCK GC',
    'OSU LC', 'OSU GC', 'TZR LC', 'TZR GC', 'CRW BR', 'CRW NR', 'CRW SR',
  ]);

  // Ramp comes last inside a facility, before the facility's children.
  const ind = tags.indexOf('IND DRE');
  assert.deepEqual(tags.slice(ind, ind + 14), [
    'IND DRE', 'IND DRW', 'IND FNF', 'IND FNI', 'IND FRB', 'IND FRD', 'IND STN', 'IND STS', 'IND LCE', 'IND LCW',
    'IND GC', 'IND CD', 'FDX RC', 'AID LC',
  ]);

  // The neighbour's approach facility sorts among the home ARTCC's children by id: PKB, ROA, SDF.
  const tail = tags.slice(tags.indexOf('PKB LC'));
  assert.deepEqual(tail, [
    'PKB LC', 'PKB GC', 'ROA APP',
    'SDF AR1', 'SDF AR2', 'SDF DR1', 'SDF DR2', 'SDF FR1', 'SDF FR2', 'SDF LCE', 'SDF LCW', 'SDF GCE', 'SDF GCW',
    'SDF CD', 'UPC RC', 'FTK LC', 'FTK GC', 'LOU LC', 'LOU GC', 'LOU CD',
  ]);
});

test('an _FMP joins the TMU block, _FSS and _RDO close a facility, an unknown ending is left out with an error', async () => {
  const pos = (id, callsign, extra = {}) => ({ id, callsign, frequency: 120_000_000, ...extra });
  const made = {
    id: 'ZID',
    facility: {
      id: 'ZID', type: 'Artcc', name: 'ZID', neighboringFacilityIds: [],
      positions: [pos('p-ctr', 'ZID_10_CTR', { eramConfiguration: { sectorId: '10' } }), pos('p-odd', 'ZID_ABC')],
      childFacilities: [{
        id: 'QQA', type: 'Tracon', name: 'QQA', neighboringFacilityIds: [], childFacilities: [],
        positions: [
          pos('p-rdo', 'QQA_RDO'), pos('p-fss', 'QQA_FSS'), pos('p-rmp', 'QQA_RMP'), pos('p-twr', 'QQA_TWR'),
          pos('p-fmp', 'QQA_FMP'), pos('p-xyz', 'QQA_XYZ'),
        ],
      }],
    },
  };
  const errors = [];
  const { fetchImpl } = fakeFetch({ ZID: made });
  const { tags, tagByPositionId } = await positionGroups('ZID', fetchImpl, {
    log: () => {}, error: (m) => errors.push(m),
  });

  assert.deepEqual(tags, ['QQA FMP', 'ZID 10', 'QQA TWR', 'QQA RMP', 'QQA FSS', 'QQA RDO']);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((m) => m.includes('QQA_XYZ')) && errors.some((m) => m.includes('ZID_ABC')));
  assert.ok(!('p-xyz' in tagByPositionId) && !('p-odd' in tagByPositionId));
});

test('a neighbour found in no neighbouring ARTCC\'s tree is left out with a log line', async () => {
  const { logs, urls, tags } = await run();
  // ZID's other neighbours (CKB, CLE, ...) live in ARTCCs served here as empty files.
  for (const id of ['CKB', 'CLE', 'CMI', 'FWA', 'GUS', 'HOP', 'TOL', 'TRI']) {
    assert.ok(logs.some((l) => l.includes(` ${id} `)), id);
    assert.ok(!tags.some((t) => t.startsWith(`${id} `)), id);
  }
  assert.ok(!logs.some((l) => l.includes(' ROA ')));
  // Only ARTCCs are read from their own file.
  assert.ok(urls.every((u) => /\/Z[A-Z0-9]{2}$/.test(u)), urls.join(', '));
});

test('a failed vNAS read rejects the whole call', async () => {
  const { fetchImpl } = fakeFetch({ ZID, ZDC }, { failFor: 'ZDC' });
  await assert.rejects(positionGroups('ZID', fetchImpl, { log: () => {} }), /ZDC failed: HTTP 500/);

  const down = async () => { throw new Error('network down'); };
  await assert.rejects(positionGroups('ZID', down, { log: () => {} }), /network down/);
});

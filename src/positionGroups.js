// Position groups: the TeamSpeak tag for each vNAS position a member might work, and the order the tags sort in.
// Pure rule over vNAS's data API files; nothing here talks to TeamSpeak or Discord.

const { fetchArtccData } = require('./feed');

// The home ARTCC: the one setting. Another facility changes it here to use the same rule.
const HOME_ARTCC_ID = 'ZID';

const GUARD_HZ = 121_500_000;

// Inside a facility, positions sort by the last part of their callsign. A position with another ending (and no ERAM
// sector, and not TMU or FMP) is left out.
const TIERS = { APP: 0, DEP: 0, TWR: 1, GND: 2, DEL: 3, RMP: 4, FSS: 5, RDO: 6 };
// Traffic management positions (_TMU, or _FMP, the same thing) form one block above the centers.
const TMU_ENDINGS = ['TMU', 'FMP'];

// vNAS ARTCC ids (ZID, ZDC, ...) are the only facility ids that start with Z and have their own data API file.
const isArtccId = (id) => /^Z[A-Z0-9]{2}$/.test(id);

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const lastPart = (callsign) => callsign.split('_').pop();
const sectorId = (position) => position.eramConfiguration?.sectorId;

/** The position's tag: its short name, else facility and ERAM sector, else facility and the callsign's last part. */
function tagFor(position, facilityId) {
  const shortName = (position.shortName ?? '').trim();
  if (shortName) return shortName;
  if (sectorId(position)) return `${facilityId} ${sectorId(position)}`;
  return `${facilityId} ${lastPart(position.callsign)}`;
}

/** A neighbour's own positions that count: center sectors and approach or departure. */
const isNeighbourPosition = (p) => Boolean(sectorId(p)) || ['APP', 'DEP'].includes(lastPart(p.callsign));

function* descendants(facility) {
  yield facility;
  for (const child of facility.childFacilities ?? []) yield* descendants(child);
}

/**
 * Works out the position groups for a home ARTCC from vNAS's data API.
 * @param {string} homeArtccId  e.g. 'ZID'
 * @param {typeof fetch} fetchImpl  fetch, or a fake in tests
 * @param {object} [opts]
 * @param {(msg: string) => void} [opts.log]  where to note a neighbour that couldn't be found
 * @param {(msg: string) => void} [opts.error]  where to report a position left out for its callsign
 * @returns {Promise<{ tags: string[], tagByPositionId: Record<string, string> }>} every tag once, in talk-power order,
 *   and the tag of every in-scope position. Rejects if any vNAS read fails.
 */
async function positionGroups(homeArtccId, fetchImpl, { log = console.log, error = console.error } = {}) {
  const home = (await fetchArtccData(homeArtccId, { fetchImpl })).facility;
  const homeIds = new Set([...descendants(home)].map((f) => f.id));

  const neighbourIds = [
    ...new Set([home, ...(home.childFacilities ?? [])].flatMap((f) => f.neighboringFacilityIds ?? [])),
  ].filter((id) => !homeIds.has(id));

  const neighbourArtccs = await Promise.all(
    neighbourIds.filter(isArtccId).map(async (id) => (await fetchArtccData(id, { fetchImpl })).facility),
  );
  const neighbours = [];
  for (const id of neighbourIds) {
    const found = isArtccId(id)
      ? neighbourArtccs.find((f) => f.id === id)
      : neighbourArtccs.flatMap((a) => [...descendants(a)]).find((f) => f.id === id);
    if (found) neighbours.push(found);
    else log(`Position groups: neighbour ${id} is in no neighbouring ARTCC's vNAS data; left out.`);
  }

  // Every in-scope position, with the facility it belongs to and the children that follow it in the order.
  const tmus = [];
  const centers = [];
  const blocks = new Map(); // facility id -> { positions, children }
  const tagByPositionId = {};
  const add = (facility, positions, children) => {
    const block = { positions: [], children };
    for (const p of positions) {
      if (p.frequency === GUARD_HZ) continue;
      const ending = lastPart(p.callsign);
      let list;
      if (TMU_ENDINGS.includes(ending)) list = tmus;
      else if (sectorId(p)) list = centers;
      else if (ending in TIERS) list = block.positions;
      else {
        error(`Position groups: position ${p.callsign} has no known ending and no ERAM sector; left out.`);
        continue;
      }
      const entry = { tag: tagFor(p, facility.id), tier: TIERS[ending] };
      tagByPositionId[p.id] = entry.tag;
      list.push(entry);
    }
    blocks.set(facility.id, block);
  };
  for (const f of descendants(home)) {
    add(f, f.positions ?? [], f === home ? [] : f.childFacilities ?? []);
  }
  for (const f of neighbours) add(f, (f.positions ?? []).filter(isNeighbourPosition), []);

  // TMU block first, then centers, each A–Z by tag; then facilities A–Z by id, each followed by its children; inside
  // one, by tier then tag.
  const byTag = (a, b) => byText(a.tag, b.tag);
  const ordered = [...tmus.sort(byTag), ...centers.sort(byTag)].map((e) => e.tag);
  const visit = (id) => {
    const block = blocks.get(id);
    block.positions.sort((a, b) => a.tier - b.tier || byText(a.tag, b.tag)).forEach((e) => ordered.push(e.tag));
    block.children.map((c) => c.id).sort(byText).forEach(visit);
  };
  const siblings = [home.id, ...(home.childFacilities ?? []).map((f) => f.id), ...neighbours.map((f) => f.id)];
  [...new Set(siblings)].sort(byText).forEach(visit);

  return { tags: [...new Set(ordered)], tagByPositionId };
}

module.exports = { positionGroups, HOME_ARTCC_ID };

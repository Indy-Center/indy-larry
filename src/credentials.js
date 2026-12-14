const { resolvePosition } = require('./names');
const { formatFrequency } = require('./feed');

function alertRolesByCode(areas) {
  const byCode = new Map();
  for (const area of areas ?? []) {
    for (const role of area.roles) byCode.set(role.label.toUpperCase(), role.roleId);
  }
  return byCode;
}

const CREDENTIAL_NAMES = {
  'S-GC': 'Simple Ground Control',
  'A-GC': 'Advanced Ground Control',
  'S-LC': 'Simple Local Control',
  'A-LC': 'Advanced Local Control',
  'T-RC': 'TRACON Radar Control',
  'E-RC': 'Enroute Radar Control',
};

function positionLabels(position) {
  if (!position) return { name: null, line: null };
  const line = [position.radioName, position.shortName, position.name, formatFrequency(position.frequency)].filter(Boolean).join(' · ');
  return { name: position.shortName || null, line: line || null };
}

function certificationsOf(roles, certRoles) {
  const held = [...roles];
  if (certRoles?.size) return held.map((role) => certRoles.get(role.id)).filter(Boolean);
  return held.map((role) => role.name);
}

function heldCodes(roleNames, alertRoles) {
  const names = new Set([...roleNames].map((name) => name.trim().toUpperCase()));
  return [...alertRoles.keys()].filter((code) => names.has(code));
}

function optInAction(codes, roleIds, alertRoles) {
  const has = new Set(roleIds);
  const wanted = codes.map((code) => alertRoles.get(code));
  if (!wanted.length) return { action: 'none', roleIds: [] };
  const missing = wanted.filter((id) => !has.has(id));
  return missing.length ? { action: 'add', roleIds: missing } : { action: 'remove', roleIds: wanted };
}

function areaKeyFor(callsign) {
  const suffix = String(callsign ?? '').trim().toUpperCase().split('_').pop();
  if (['DEL', 'GND', 'TWR', 'RMP'].includes(suffix)) return 'cab';
  if (['APP', 'DEP'].includes(suffix)) return 'tracon';
  if (suffix === 'CTR') return 'enroute';
  return null;
}

function alertRolesFor(requiredCredentials, alertRoles) {
  const ids = new Set();
  for (const row of requiredCredentials ?? []) {
    for (const code of row.anyOf ?? []) {
      const id = alertRoles.get(String(code).toUpperCase());
      if (id) ids.add(id);
    }
  }
  return ids.size ? [...ids] : null;
}

function meetsRequirements(roleNames, requiredCredentials) {
  const names = new Set([...roleNames].map((name) => name.trim().toUpperCase()));
  return (requiredCredentials ?? []).every((row) => (row.anyOf ?? []).some((code) => names.has(String(code).toUpperCase())));
}

function requirementsText(requiredCredentials) {
  const rows = (requiredCredentials ?? []).map((row) => (row.anyOf ?? []).map((code) => `**${code}**`)).filter((row) => row.length);
  const several = rows.length > 1;
  return rows.map((row) => (row.length > 1 && several ? `either ${row.join(' or ')}` : row.join(' or '))).join(', and also ');
}

function isStaffable(position) {
  return Boolean(position?.callsign) && !position.retired && (position.requiredCredentials?.length ?? 0) > 0;
}

function sessionFor(cid, facilities) {
  if (cid == null) return null;
  for (const facility of facilities ?? []) {
    const found = facility.controllers.find((c) => String(c.cid) === String(cid));
    if (found) return found;
  }
  return null;
}

const MAX_OPTIONS = 25;

function staffingOptions(cmsPositions, facilityId, online = {}, limit = MAX_OPTIONS) {
  const parentOf = new Map();
  for (const p of cmsPositions ?? []) {
    for (let f = p?.facility; f?.id; f = f.parent) parentOf.set(f.id, f.parent?.id ?? parentOf.get(f.id) ?? null);
  }
  const chain = (id) => {
    const up = [];
    for (let at = parentOf.get(id), seen = new Set([id]); at && !seen.has(at); at = parentOf.get(at)) {
      up.push(at);
      seen.add(at);
    }
    return up;
  };

  const above = chain(facilityId);
  const rank = (id) => {
    if (id === facilityId) return 0;
    const up = above.indexOf(id);
    if (up !== -1) return 1 + up;
    const down = chain(id).indexOf(facilityId);
    return down === -1 ? null : 1 + above.length + down;
  };

  const takenIds = new Set(online.positionIds ?? []);
  const takenCallsigns = new Set([...(online.callsigns ?? [])].map((c) => c.toUpperCase()));
  const staffable = (cmsPositions ?? []).filter(isStaffable);
  const taken = (p) => takenIds.has(p.id) || takenCallsigns.has(p.callsign.toUpperCase());
  const groupOf = (p) => `${p.facility?.id}:${p.callsign.toUpperCase().split('_').pop()}`;
  const mains = new Map(staffable.filter((p) => p.starred).map((p) => [groupOf(p), p]));
  const offered = (p) => {
    const main = mains.get(groupOf(p));
    return !main || p === main || taken(main);
  };
  return staffable
    .filter((p) => !taken(p) && offered(p))
    .map((p) => ({ p, rank: rank(p.facility?.id) }))
    .filter((entry) => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank || Number(Boolean(b.p.starred)) - Number(Boolean(a.p.starred)) || a.p.callsign.localeCompare(b.p.callsign))
    .slice(0, limit)
    .map((entry) => entry.p);
}

function onlinePositions(facilities) {
  const positionIds = new Set();
  const callsigns = new Set();
  for (const facility of facilities ?? []) {
    for (const c of facility.controllers) {
      for (const p of [c, ...(c.extraPositions ?? [])]) {
        if (p.positionId) positionIds.add(p.positionId);
        if (p.callsign) callsigns.add(p.callsign);
      }
      if (c.defaultCallsign) callsigns.add(c.defaultCallsign);
    }
  }
  return { positionIds, callsigns };
}

function sessionPosition(index, session) {
  if (!index?.size || !session) return null;
  return resolvePosition(index, session.callsign, session.positionId) ?? resolvePosition(index, session.defaultCallsign);
}

function staffingOptionsFor(index, session, facilities, limit = MAX_OPTIONS) {
  const own = sessionPosition(index, session);
  if (!own?.facility?.id) return [];
  return staffingOptions([...index.byId.values()], own.facility.id, onlinePositions(facilities), limit);
}

const MINUTE = 60_000;
const SAME_SIGNOFF_MS = 10 * MINUTE;
const SIGNOFF_MEMORY_MS = 60 * MINUTE;

function signoffKey(c) {
  return `${c.cid}:${c.positionId ?? c.callsign}`;
}

function signoffsDue(facilities, memory, now, source = 'info') {
  let changed = false;
  for (const [key, at] of Object.entries(memory)) {
    if (at + SIGNOFF_MEMORY_MS <= now) {
      delete memory[key];
      changed = true;
    }
  }
  const due = [];
  for (const facility of facilities ?? []) {
    for (const c of facility.controllers) {
      if (c.relief?.source !== source || !c.relief.at) continue;
      const at = +c.relief.at;
      if (at <= now) continue;
      const known = memory[signoffKey(c)];
      if (known === at) continue;
      if (known === undefined || Math.abs(at - known) > SAME_SIGNOFF_MS) {
        due.push(c);
        continue;
      }
      memory[signoffKey(c)] = at;
      changed = true;
    }
  }
  return { due, changed };
}

function signoffDone(memory, c) {
  memory[signoffKey(c)] = +c.relief.at;
}

const HANDOVER_GAP_MS = 5 * MINUTE;

function bookedAfter(bookings, controller, at) {
  const callsigns = new Set([controller.callsign, controller.defaultCallsign].filter(Boolean).map((c) => c.toUpperCase()));
  return (bookings ?? []).some(
    (b) => String(b.cid) !== String(controller.cid) && callsigns.has(String(b.callsign).toUpperCase()) && b.start - at <= HANDOVER_GAP_MS && b.end - at > HANDOVER_GAP_MS,
  );
}

module.exports = { MAX_OPTIONS, CREDENTIAL_NAMES, positionLabels, alertRolesByCode, certificationsOf, heldCodes, optInAction, alertRolesFor, meetsRequirements, requirementsText, areaKeyFor, isStaffable, sessionFor, staffingOptions, onlinePositions, sessionPosition, staffingOptionsFor, signoffsDue, signoffDone, signoffKey, bookedAfter };

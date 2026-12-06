const test = require('node:test');
const assert = require('node:assert/strict');
const { buildNameIndex, resolvePosition } = require('../src/names');
const { MAX_OPTIONS, alertRolesByCode, heldCodes, optInAction, alertRolesFor, meetsRequirements, requirementsText, areaKeyFor, isStaffable, sessionFor, staffingOptions, onlinePositions, staffingOptionsFor, signoffsDue, signoffDone, bookedAfter, certificationsOf, positionLabels } = require('../src/credentials');

const role = (label, roleId) => ({ label, roleId });
const areas = [
  { key: 'cab', label: 'CAB', roles: [role('S-GC', '1'), role('A-GC', '2'), role('S-LC', '3'), role('A-LC', '4')] },
  { key: 'tracon', label: 'TRACON', roles: [role('T-RC', '5')] },
  { key: 'enroute', label: 'ENROUTE', roles: [role('E-RC', '6')] },
];
const alertRoles = alertRolesByCode(areas);

const ZID = { id: 'ZID', name: 'Indianapolis ARTCC', parent: null };
const IND = { id: 'IND', name: 'Indianapolis ATCT/TRACON', parent: ZID };
const AID = { id: 'AID', name: 'Anderson Muni ATCT', parent: { id: 'IND', name: 'Indianapolis ATCT/TRACON' } };
const CVG = { id: 'CVG', name: 'Cincinnati ATCT/TRACON', parent: ZID };
const req = (...codes) => codes.map((code) => ({ anyOf: [code] }));
const cms = [
  { id: 'p1', callsign: 'AID_GND', facility: AID, starred: true, requiredCredentials: req('S-GC'), retired: false },
  { id: 'p2', callsign: 'AID_TWR', facility: AID, starred: false, requiredCredentials: req('S-LC'), retired: false },
  { id: 'p3', callsign: 'IND_GND', facility: IND, starred: false, requiredCredentials: req('A-GC'), retired: false },
  { id: 'p4', callsign: 'IND_E_APP', facility: IND, starred: true, requiredCredentials: req('T-RC'), retired: false },
  { id: 'p5', callsign: 'IND_EM_APP', facility: IND, starred: false, requiredCredentials: [], retired: false },
  { id: 'p6', callsign: 'IND_83_CTR', facility: ZID, starred: true, requiredCredentials: req('E-RC', 'T2-CTR'), retired: false },
  { id: 'p7', callsign: 'ZID_TMU', facility: ZID, starred: false, requiredCredentials: [], retired: false },
  { id: 'p8', callsign: 'CVG_C_TWR', facility: CVG, starred: true, requiredCredentials: req('A-LC'), retired: false },
  { id: 'p9', callsign: 'IND_W_TWR', facility: IND, starred: true, requiredCredentials: req('A-LC'), retired: true },
];
const callsigns = (positions) => positions.map((p) => p.callsign);

test('alertRolesByCode maps each label to its role across the areas', () => {
  assert.deepEqual([...alertRoles], [['S-GC', '1'], ['A-GC', '2'], ['S-LC', '3'], ['A-LC', '4'], ['T-RC', '5'], ['E-RC', '6']]);
  assert.equal(alertRolesByCode([]).size, 0);
});

test('heldCodes reads the certification roles a member has, by exact name', () => {
  assert.deepEqual(heldCodes(['Member', 'T-RC', 'A-LC', 'S-LC', 'A-GC', 'S-GC'], alertRoles), ['S-GC', 'A-GC', 'S-LC', 'A-LC', 'T-RC']);
  assert.deepEqual(heldCodes(['S-GC', 'S-LC'], alertRoles), ['S-GC', 'S-LC']);
  assert.deepEqual(heldCodes(['s-gc '], alertRoles), ['S-GC']);
});

test('heldCodes ignores roles that only look like a code, and codes with no alert role', () => {
  assert.deepEqual(heldCodes(['🔔 S-GC', 'S-GC Mentor', 'T2-CTR', 'Member'], alertRoles), []);
});

test('optInAction adds the alert roles a member is missing', () => {
  assert.deepEqual(optInAction(['S-GC', 'A-GC'], ['99'], alertRoles), { action: 'add', roleIds: ['1', '2'] });
  assert.deepEqual(optInAction(['S-GC', 'A-GC'], ['1', '99'], alertRoles), { action: 'add', roleIds: ['2'] });
});

test('optInAction opts out a member who already has all of theirs', () => {
  assert.deepEqual(optInAction(['S-GC', 'A-GC'], ['1', '2', '99'], alertRoles), { action: 'remove', roleIds: ['1', '2'] });
});

test('optInAction does nothing for a member with no certification role', () => {
  assert.deepEqual(optInAction([], ['1'], alertRoles), { action: 'none', roleIds: [] });
});

test('alertRolesFor pings the alert role of the required credential', () => {
  assert.deepEqual(alertRolesFor(req('S-GC'), alertRoles), ['1']);
  assert.deepEqual(alertRolesFor([{ anyOf: ['S-LC', 'A-LC'] }], alertRoles), ['3', '4']);
});

test('alertRolesFor: a center position pings E-RC only, since T2-CTR has no alert role', () => {
  assert.deepEqual(alertRolesFor(req('E-RC', 'T2-CTR'), alertRoles), ['6']);
});

test('alertRolesFor returns null when there is nothing to ping', () => {
  assert.equal(alertRolesFor([], alertRoles), null);
  assert.equal(alertRolesFor(undefined, alertRoles), null);
  assert.equal(alertRolesFor(req('T2-CTR'), alertRoles), null);
});

test('alertRolesFor works from a relief callsign through resolvePosition', () => {
  const index = buildNameIndex(cms);
  assert.deepEqual(alertRolesFor(resolvePosition(index, 'IND_E1_APP')?.requiredCredentials, alertRoles), ['5']);
  assert.equal(alertRolesFor(resolvePosition(index, 'XYZ_TWR')?.requiredCredentials, alertRoles), null);
});

test('isStaffable leaves out guard, TMU and retired positions', () => {
  assert.deepEqual(callsigns(cms.filter((p) => !isStaffable(p))), ['IND_EM_APP', 'ZID_TMU', 'IND_W_TWR']);
});

test('sessionFor finds the controller with that CID', () => {
  const facilities = [
    { controllers: [{ cid: '111', callsign: 'IND_GND', positionId: 'p3' }] },
    { controllers: [{ cid: '222', callsign: 'AID_TWR', positionId: 'p2' }] },
  ];
  assert.equal(sessionFor('222', facilities).callsign, 'AID_TWR');
  assert.equal(sessionFor(111, facilities).positionId, 'p3');
  assert.equal(sessionFor('333', facilities), null);
  assert.equal(sessionFor(null, facilities), null);
});

test('staffingOptions lists own facility, then above, then below', () => {
  assert.deepEqual(callsigns(staffingOptions(cms, 'IND')), ['IND_E_APP', 'IND_GND', 'IND_83_CTR', 'AID_GND', 'AID_TWR']);
  assert.deepEqual(callsigns(staffingOptions(cms, 'AID')), ['AID_GND', 'AID_TWR', 'IND_E_APP', 'IND_GND', 'IND_83_CTR']);
  assert.deepEqual(callsigns(staffingOptions(cms, 'ZID')), ['IND_83_CTR', 'CVG_C_TWR', 'IND_E_APP', 'IND_GND', 'AID_GND', 'AID_TWR']);
});

test('staffingOptions leaves out positions someone is on', () => {
  assert.deepEqual(callsigns(staffingOptions(cms, 'AID', { positionIds: ['p1'], callsigns: ['ind_gnd'] })), ['AID_TWR', 'IND_E_APP', 'IND_83_CTR']);
});

test('staffingOptions hides the splits of a position until its main one is open', () => {
  const split = (id, callsign, starred) => ({ id, callsign, facility: CVG, starred, requiredCredentials: req('T-RC'), retired: false });
  const list = [split('a1', 'CVG_W_APP', true), split('a2', 'CVG_N_APP', false), split('a3', 'CVG_S_APP', false), split('r1', 'CVG_1_RMP', false)];
  assert.deepEqual(callsigns(staffingOptions(list, 'CVG')), ['CVG_W_APP', 'CVG_1_RMP']);
  assert.deepEqual(callsigns(staffingOptions(list, 'CVG', { callsigns: ['CVG_W_APP'] })), ['CVG_1_RMP', 'CVG_N_APP', 'CVG_S_APP']);
});

test('staffingOptions stops at the Discord limit and handles an unknown facility', () => {
  assert.equal(MAX_OPTIONS, 25);
  assert.deepEqual(callsigns(staffingOptions(cms, 'AID', {}, 2)), ['AID_GND', 'AID_TWR']);
  assert.deepEqual(staffingOptions(cms, 'NOPE'), []);
  assert.deepEqual(staffingOptions([], 'IND'), []);
});

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 4, 22, 0);
const closingAt = (cid, positionId, minutes, source = 'info') => ({ cid, positionId, callsign: positionId, closing: { at: new Date(NOW + minutes * MIN), source } });

test('signoffsDue announces an "Online until" sign-off once', () => {
  const memory = {};
  const facilities = [{ controllers: [closingAt('1', 'p1', 15), { cid: '2', positionId: 'p2', closing: null }] }];
  assert.deepEqual(signoffsDue(facilities, memory, NOW).due.map((c) => c.cid), ['1']);
  assert.deepEqual(memory, {});
  assert.deepEqual(signoffsDue(facilities, memory, NOW).due.map((c) => c.cid), ['1']);
  signoffDone(memory, facilities[0].controllers[0]);
  assert.deepEqual(memory, { '1:p1': NOW + 15 * MIN });
  assert.deepEqual(signoffsDue(facilities, memory, NOW + MIN), { due: [], changed: false });
});

test('a sign-off with no vNAS position id is remembered by its callsign', () => {
  const memory = {};
  const c = { cid: '1', callsign: 'IND_GND', closing: { at: new Date(NOW + 15 * MIN), source: 'info' } };
  signoffDone(memory, c);
  assert.deepEqual(memory, { '1:IND_GND': NOW + 15 * MIN });
  assert.deepEqual(signoffsDue([{ controllers: [c] }], memory, NOW).due, []);
});

test('signoffsDue leaves out closings from a booking, with no time, or already past', () => {
  const facilities = [{ controllers: [closingAt('1', 'p1', 10, 'booking'), closingAt('2', 'p2', -5), { cid: '3', positionId: 'p3', closing: { at: null, source: 'info' } }] }];
  assert.deepEqual(signoffsDue(facilities, {}, NOW), { due: [], changed: false });
});

test('signoffsDue follows a time that drifts, and announces a new time', () => {
  const memory = {};
  signoffDone(memory, closingAt('1', 'p1', 15));
  assert.deepEqual(signoffsDue([{ controllers: [closingAt('1', 'p1', 15.5)] }], memory, NOW), { due: [], changed: true });
  assert.deepEqual(memory, { '1:p1': NOW + 15.5 * MIN });
  assert.equal(signoffsDue([{ controllers: [closingAt('1', 'p1', 45)] }], memory, NOW).due.length, 1);
});

test('signoffsDue forgets a sign-off an hour after its time', () => {
  const memory = { '1:p1': NOW - 61 * MIN, '2:p2': NOW - 10 * MIN };
  assert.equal(signoffsDue([], memory, NOW).changed, true);
  assert.deepEqual(Object.keys(memory), ['2:p2']);
});

test('onlinePositions lists every position someone is on, covered ones included', () => {
  const facilities = [{ controllers: [{ callsign: 'IND_E1_APP', defaultCallsign: 'IND_E_APP', positionId: 'p4', extraPositions: [{ callsign: 'IND_GND', positionId: 'p3' }] }] }];
  const online = onlinePositions(facilities);
  assert.deepEqual([...online.positionIds], ['p4', 'p3']);
  assert.deepEqual([...online.callsigns], ['IND_E1_APP', 'IND_GND', 'IND_E_APP']);
});

test('staffingOptionsFor starts from the facility of the position the requester is on', () => {
  const index = buildNameIndex(cms);
  const session = { callsign: 'AID_TWR', positionId: 'p2' };
  const facilities = [{ controllers: [session, { callsign: 'IND_GND', positionId: 'p3' }] }];
  assert.deepEqual(callsigns(staffingOptionsFor(index, session, facilities)), ['AID_GND', 'IND_E_APP', 'IND_83_CTR']);
  assert.deepEqual(staffingOptionsFor(index, null, facilities), []);
  assert.deepEqual(staffingOptionsFor(index, { callsign: 'XYZ_TWR' }, facilities), []);
  assert.deepEqual(staffingOptionsFor(null, session, facilities), []);
});

test('areaKeyFor guesses the area from the callsign when the CMS has no answer', () => {
  assert.equal(areaKeyFor('ind_gnd'), 'cab');
  assert.equal(areaKeyFor('CVG_DEL'), 'cab');
  assert.equal(areaKeyFor('IND_E_APP'), 'tracon');
  assert.equal(areaKeyFor('IND_83_CTR'), 'enroute');
  assert.equal(areaKeyFor('ZID_TMU'), null);
  assert.equal(areaKeyFor(''), null);
});

test('signoffsDue can pick the closings that come from a booking instead', () => {
  const memory = {};
  const facilities = [{ controllers: [closingAt('1', 'p1', 15, 'booking'), closingAt('2', 'p2', 10)] }];
  assert.deepEqual(signoffsDue(facilities, memory, NOW, 'booking').due.map((c) => c.cid), ['1']);
  signoffDone(memory, facilities[0].controllers[0]);
  assert.deepEqual(memory, { '1:p1': NOW + 15 * MIN });
  assert.deepEqual(signoffsDue(facilities, memory, NOW + MIN, 'booking'), { due: [], changed: false });
});

test('bookedAfter is true when someone else has the position booked from that time', () => {
  const at = NOW + 15 * MIN;
  const booking = (cid, callsign, startMin, endMin) => ({ cid, callsign, start: new Date(NOW + startMin * MIN), end: new Date(NOW + endMin * MIN) });
  const controller = { cid: '1', callsign: 'IND_1_GND', defaultCallsign: 'IND_GND' };
  assert.equal(bookedAfter([booking('2', 'IND_GND', 15, 120)], controller, at), true);
  assert.equal(bookedAfter([booking('2', 'IND_GND', 18, 120)], controller, at), true);
  assert.equal(bookedAfter([booking('2', 'IND_GND', 0, 120)], controller, at), true);
  assert.equal(bookedAfter([booking('2', 'IND_GND', 40, 120)], controller, at), false);
  assert.equal(bookedAfter([booking('1', 'IND_GND', 15, 120)], controller, at), false);
  assert.equal(bookedAfter([booking('2', 'IND_E_TWR', 15, 120)], controller, at), false);
  assert.equal(bookedAfter([booking('2', 'IND_GND', -60, 15)], controller, at), false);
  assert.equal(bookedAfter([], controller, at), false);
});

test('meetsRequirements needs one role from every row of the position', () => {
  const center = req('E-RC', 'T2-CTR');
  assert.equal(meetsRequirements(['E-RC', 'T2-CTR', 'Member'], center), true);
  assert.equal(meetsRequirements(['E-RC'], center), false);
  assert.equal(meetsRequirements(['a-gc'], [{ anyOf: ['S-GC', 'A-GC'] }]), true);
  assert.equal(meetsRequirements(['S-LC'], [{ anyOf: ['S-GC', 'A-GC'] }]), false);
  assert.equal(meetsRequirements([], []), true);
  assert.equal(requirementsText(center), '**E-RC**, and also **T2-CTR**');
  assert.equal(requirementsText([{ anyOf: ['S-GC', 'A-GC'] }]), '**S-GC** or **A-GC**');
  assert.equal(requirementsText([{ anyOf: ['S-GC', 'A-GC'] }, { anyOf: ['S-LC'] }]), 'either **S-GC** or **A-GC**, and also **S-LC**');
});

test('certificationsOf reads certifications by role name, or by role ID when CERTIFICATION_ROLES is set', () => {
  const roles = [{ id: '10', name: 'S-GC' }, { id: '11', name: 'Tower Rated' }, { id: '12', name: 'Member' }];
  assert.deepEqual(certificationsOf(roles, new Map()), ['S-GC', 'Tower Rated', 'Member']);
  assert.deepEqual(certificationsOf(roles, new Map([['11', 'S-LC'], ['99', 'E-RC']])), ['S-LC']);
  assert.deepEqual(heldCodes(certificationsOf(roles, new Map([['11', 'S-LC']])), alertRoles), ['S-LC']);
});

test('positionLabels names a position the way Centerline shows it to controllers', () => {
  const center = { callsign: 'IND_83_CTR', radioName: 'Indy Center', shortName: 'FLM 83', name: 'Falmouth 83', frequency: 128225000 };
  assert.deepEqual(positionLabels(center), { name: 'FLM 83', line: 'Indy Center · FLM 83 · Falmouth 83 · 128.22' });
  assert.deepEqual(positionLabels({ callsign: 'IND_GND', name: 'Indianapolis Ground' }), { name: null, line: 'Indianapolis Ground' });
  assert.deepEqual(positionLabels(null), { name: null, line: null });
});

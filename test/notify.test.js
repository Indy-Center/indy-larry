const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRoles, parseAreas, reliefAction, expiredGrants, isPanelMessage } = require('../src/notify');
const { reliefPanel, hoursModal, allHoursModal, bookingAsk, claimMessages, choiceModal, parseHours, parseZulu, zuluNow,requestPanel, ironMicPanel, requestModal, requestAlert, reliefPing, alertStatus } = require('../src/panels');

const positions = parseRoles('S Ground:1, A Ground:2, S Local:3, A Local:4, T Radar:5, E Radar:6');
const areas = parseAreas({ CAB_ROLES: 'S-GC:1,A-GC:2,S-LC:3,A-LC:4', TRACON_ROLES: 'T-RC:5', ENROUTE_ROLES: 'E-RC:6' });

test('parseAreas keeps the areas that have roles, in order', () => {
  assert.deepEqual(areas.map((a) => [a.label, a.roles.length]), [['CAB', 4], ['TRACON', 1], ['ENROUTE', 1]]);
  assert.deepEqual(parseAreas({ TRACON_ROLES: 'T-RC:5' }).map((a) => a.key), ['tracon']);
  assert.throws(() => parseAreas({ CAB_ROLES: 'S-GC' }), /CAB_ROLES entry "S-GC"/);
});

test('parseRoles reads label:roleId pairs', () => {
  assert.deepEqual(positions[0], { label: 'S Ground', roleId: '1' });
  assert.equal(positions.length, 6);
  assert.deepEqual(parseRoles(''), []);
  assert.deepEqual(parseRoles(undefined), []);
  assert.throws(() => parseRoles('S Ground'), /S Ground/);
  assert.throws(() => parseRoles('S Ground:abc'), /S Ground:abc/);
});

test('reliefAction adds, changes and removes', () => {
  assert.equal(reliefAction(false, undefined, 'temp'), 'add');
  assert.equal(reliefAction(false, { duration: 'perm' }, 'perm'), 'add'); // role was taken off by hand
  // Permanent: Temporary switches to timed, Permanent again opts out.
  assert.equal(reliefAction(true, { duration: 'perm' }, 'temp'), 'change');
  assert.equal(reliefAction(true, { duration: 'perm' }, 'perm'), 'remove');
  // Temporary: Temporary again sets a new time, Permanent switches to it.
  assert.equal(reliefAction(true, { duration: 'temp' }, 'temp'), 'change');
  assert.equal(reliefAction(true, { duration: 'temp' }, 'perm'), 'change');
  assert.equal(reliefAction(true, { duration: '3' }, 'perm'), 'change'); // saved before custom hours
  // A role with no record counts as permanent.
  assert.equal(reliefAction(true, undefined, 'perm'), 'remove');
  assert.equal(reliefAction(true, undefined, 'temp'), 'change');
  // Opt out removes the role, or does nothing if there isn't one.
  assert.equal(reliefAction(true, { duration: 'temp' }, 'off'), 'remove');
  assert.equal(reliefAction(false, undefined, 'off'), 'none');
});

test('parseHours takes whole hours from 1 to 24', () => {
  assert.equal(parseHours('1'), 1);
  assert.equal(parseHours(' 24 '), 24);
  assert.equal(parseHours('08'), 8);
  for (const bad of ['0', '25', '-1', '1.5', '4h', '', 'abc']) assert.equal(parseHours(bad), null, bad);
});

test('expiredGrants skips permanent and future grants', () => {
  const grants = {
    a: { expiresAt: 1000 },
    b: { expiresAt: 3000 },
    c: { expiresAt: null },
  };
  assert.deepEqual(expiredGrants(grants, 2000).map(([k]) => k), ['a']);
});

test('panels and modals pass discord.js validation', () => {
  for (const panel of [reliefPanel(positions), requestPanel(), ironMicPanel()]) panel.toJSON();
  // One menu per position, named after it, with Temporary, Permanent and Opt out.
  const rows = reliefPanel(positions).toJSON().components.filter((c) => c.type === 1);
  assert.deepEqual(rows.map((r) => r.components[0].placeholder), positions.map((p) => p.label));
  assert.deepEqual(rows[0].components[0].options.map((o) => o.value), ['temp', 'perm', 'off']);
  const hours = hoursModal(positions[0]).toJSON();
  assert.equal(hours.custom_id, 'relief:hours:1');
  assert.equal(hours.components[0].component.custom_id, 'hours');
  const requestRows = requestPanel().toJSON().components.filter((c) => c.type === 1);
  assert.deepEqual(requestRows.map((r) => r.components.map((c) => c.custom_id)), [['request:break', 'request:staffing']]);
});

test('request forms ask for the position only: it decides who is notified', () => {
  const ids = (modal) => modal.toJSON().components.map((c) => c.component?.custom_id);
  assert.deepEqual(ids(requestModal('break')), ['position', 'stay']);
  assert.deepEqual(ids(requestModal('staffing')), ['position', 'reason']);
  assert.equal(requestModal('break').toJSON().custom_id, 'request:modal:break');
});

test('a request from someone online takes the position from their session or a list', () => {
  const ids = (modal) => modal.components.map((c) => c.component?.custom_id);
  const session = { callsign: 'IND_GND' };
  const brk = requestModal('break', { session }).toJSON();
  assert.equal(brk.custom_id, 'request:modal:break:s');
  assert.equal(brk.title, 'Relief request · IND_GND');
  assert.equal(requestModal('break', { session: { callsign: 'IND_1_GND', shortName: 'IND GC' } }).toJSON().title, 'Relief request · IND GC');
  assert.deepEqual(ids(brk), ['stay']);
  const options = [{ id: 'p2', callsign: 'IND_83_CTR', shortName: 'FLM 83', radioName: 'Indy Center' }, { id: 'p3', callsign: 'IND_E_APP' }];
  const staffing = requestModal('staffing', { session, options }).toJSON();
  assert.equal(staffing.custom_id, 'request:modal:staffing:s');
  assert.deepEqual(ids(staffing), ['position', 'reason']);
  assert.deepEqual(staffing.components[0].component.options.map((o) => [o.label, o.value]), [['FLM 83 · IND_83_CTR', 'p2'], ['IND_E_APP', 'p3']]);
  assert.equal(staffing.components[0].label, 'Position requested');
  assert.equal(requestModal('staffing', { session, options: [] }).toJSON().custom_id, 'request:modal:staffing');
});

test('the relief panel offers Opt in and Temporary when there are alert roles', () => {
  const rows = reliefPanel(positions, { optIn: true }).toJSON().components.filter((c) => c.type === 1);
  assert.deepEqual(rows[0].components.map((c) => c.custom_id), ['relief:optin', 'relief:choose', 'relief:temp']);
  const choose = choiceModal(['S-GC', 'A-GC', 'S-LC'], ['A-GC']).toJSON();
  assert.equal(choose.custom_id, 'relief:pick');
  const picker = choose.components[0].component;
  assert.deepEqual([picker.custom_id, picker.required, picker.min_values, picker.max_values], ['codes', false, 0, 3]);
  assert.deepEqual(picker.options.map((o) => [o.value, Boolean(o.default)]), [['S-GC', false], ['A-GC', true], ['S-LC', false]]);
  assert.deepEqual(picker.options.map((o) => o.description), ['Simple Ground Control', 'Advanced Ground Control', 'Simple Local Control']);
  assert.equal(choose.components[0].label, 'Notify me for these certifications');
  assert.deepEqual(rows.slice(1).map((r) => r.components[0].placeholder), positions.map((p) => p.label));
  const alone = reliefPanel([], { optIn: true }).toJSON();
  assert.equal(alone.components.filter((c) => c.type === 1).length, 1);
  assert.ok(isPanelMessage([alone]));
  const hours = allHoursModal(['S-GC', 'A-GC']).toJSON();
  assert.equal(hours.custom_id, 'relief:allhours');
  assert.deepEqual(hours.components.map((c) => c.component.custom_id), ['hours', 'codes']);
  assert.deepEqual(hours.components[1].component.options.map((o) => [o.value, o.default]), [['S-GC', true], ['A-GC', true]]);
  assert.deepEqual([hours.components[1].component.min_values, hours.components[1].component.max_values], [1, 2]);
  const some = allHoursModal(['S-GC', 'A-GC'], ['A-GC']).toJSON();
  assert.deepEqual(some.components[1].component.options.map((o) => [o.value, Boolean(o.default)]), [['S-GC', false], ['A-GC', true]]);
});

test('Zulu times: HHMM only, next occurrence, shown in the break form', () => {
  const now = Date.UTC(2026, 9, 9, 1, 30);
  assert.equal(zuluNow(now), '0130');
  assert.equal(parseZulu('0200', now), Date.UTC(2026, 9, 9, 2, 0));
  assert.equal(parseZulu('0100', now), Date.UTC(2026, 9, 10, 1, 0)); // already passed: tomorrow
  for (const bad of ['200', '2400', '0260', '02:00', '2pm', '0200z', '30 minutes', '']) assert.equal(parseZulu(bad, now), null, bad);
  const stay = requestModal('break').toJSON().components.find((c) => c.component?.custom_id === 'stay');
  assert.match(stay.label, /Zulu HHMM\) · now \d{4}Z/);
  assert.deepEqual([stay.component.min_length, stay.component.max_length], [4, 4]);
});

const record = (over = {}) => ({
  channelId: '9',
  type: 'staffing',
  area: 'CAB',
  userId: '42',
  fields: { position: 'IND_TWR', reason: '' },
  roleIds: ['1', '2'],
  createdAt: 1_000_000,
  expiresAt: 4_600_000,
  status: 'open',
  claimedBy: null,
  ...over,
});
const buttons = (msg) => msg.components.flatMap((row) => row.toJSON().components.map((c) => [c.custom_id, c.label]));

test('requestAlert pings only the picked roles', () => {
  const alert = requestAlert(record());
  assert.equal(alert.content, '<@&1> <@&2>');
  assert.deepEqual(alert.allowedMentions, { roles: ['1', '2'] });
  const embed = alert.embeds[0].toJSON();
  assert.equal(embed.title, 'Staffing requested · IND_TWR');
  assert.equal(embed.fields.length, 2); // blank reason left out
});

test('an open alert has Claim and Cancel and says when it expires', () => {
  const alert = requestAlert(record());
  assert.deepEqual(buttons(alert), [['alert:claim', 'Claim'], ['alert:cancel', 'Cancel']]);
  assert.match(alert.embeds[0].toJSON().description, /<t:4600:R>/);
  assert.equal(requestAlert(record({ expiresAt: null })).embeds[0].toJSON().description, undefined);
});

test('a claimed alert is green, names the claimer and offers Unclaim', () => {
  const alert = requestAlert(record({ status: 'claimed', claimedBy: '7' }));
  const embed = alert.embeds[0].toJSON();
  assert.equal(embed.color, 0x2ecc71);
  assert.equal(embed.title, '✅ Claimed · Staffing requested · IND_TWR');
  assert.deepEqual(embed.fields.at(-1), { name: 'Claimed by', value: '<@7>' });
  assert.deepEqual(buttons(alert), [['alert:claim', 'Unclaim'], ['alert:cancel', 'Cancel']]);
  assert.deepEqual(requestAlert(record({ status: 'claimed', claimedBy: '7' }), { final: true }).components, []);
});

test('cancelled and expired alerts are grey with no buttons', () => {
  for (const [status, word] of [['cancelled', 'Cancelled'], ['expired', 'Expired']]) {
    const alert = requestAlert(record({ status, type: 'break', fields: { position: 'IND_GND', stay: '30m' } }));
    const embed = alert.embeds[0].toJSON();
    assert.equal(embed.color, 0x95a5a6);
    assert.equal(embed.title, `${word} · Relief requested · IND_GND`);
    assert.deepEqual(alert.components, []);
    assert.equal(alert.content, '<@&1> <@&2>');
  }
});

test('a sign-off alert names the position the way controllers do, and only a known controller can cancel it', () => {
  const signoff = (over) => requestAlert(record({ type: 'signoff', area: null, userId: null, fields: { position: 'IND_E_APP', controller: 'Jane Doe', stay: '0200' }, ...over }));
  const embed = signoff().embeds[0].toJSON();
  assert.equal(embed.title, 'Relief wanted · IND_E_APP');
  assert.deepEqual(embed.fields.map((f) => f.value), ['Jane Doe', '`IND_E_APP`', '0200Z (<t:4600:t>)']);
  assert.deepEqual(buttons(signoff()), [['alert:claim', 'Claim']]);
  assert.deepEqual(buttons(signoff({ userId: '42' })), [['alert:claim', 'Claim'], ['alert:cancel', 'Cancel']]);
  const named = signoff({ fields: { position: 'IND_83_CTR', name: 'FLM 83', controller: 'Jane Doe', stay: '0200' } }).embeds[0].toJSON();
  assert.equal(named.title, 'Relief wanted · FLM 83');
  assert.equal(named.fields[1].value, 'FLM 83 · `IND_83_CTR`');
  const lined = signoff({ fields: { position: 'IND_83_CTR', name: 'FLM 83', line: 'Indy Center · FLM 83 · Falmouth 83 · 128.22', controller: 'Jane Doe', stay: '0200' } }).embeds[0].toJSON();
  assert.equal(lined.fields[1].value, 'Indy Center · FLM 83 · Falmouth 83 · 128.22');
});

test('alertStatus expires only open alerts past their time', () => {
  assert.equal(alertStatus(record(), 4_599_999), 'open');
  assert.equal(alertStatus(record(), 4_600_000), 'expired');
  assert.equal(alertStatus(record({ status: 'claimed', claimedBy: '7' }), 9_000_000), 'claimed');
  assert.equal(alertStatus(record({ expiresAt: null }), 9_000_000), 'open');
});

test('isPanelMessage matches the panels but not request alerts', () => {
  const json = (components) => components.map((c) => c.toJSON());
  for (const panel of [reliefPanel(positions), requestPanel(), ironMicPanel()]) assert.ok(isPanelMessage(json([panel])));
  assert.equal(isPanelMessage(json(requestAlert(record()).components)), false);
  assert.equal(isPanelMessage([]), false);
});

test('the booking question names the position and time and offers both answers', () => {
  const at = Date.UTC(2026, 11, 5, 3, 0);
  const ask = bookingAsk('IND_GND', at);
  assert.match(ask.content, /\*\*IND_GND\*\* ends at \*\*0300Z\*\*/);
  assert.deepEqual(ask.components[0].toJSON().components.map((c) => c.custom_id), ['signoff:stay', 'signoff:off']);
});

test('claim messages tell both people who has what, and the requester when it is given up', () => {
  const relief = { type: 'break', fields: { position: 'IND_GND', stay: '0300' } };
  const timed = { ...relief, expiresAt: Date.UTC(2026, 11, 6, 3, 0) };
  assert.equal(claimMessages(timed, '2', '1').claimer, 'You claimed **IND_GND** for **0300Z** (<t:1796526000:t>, <t:1796526000:R>) from <@1>.');
  assert.deepEqual(claimMessages(relief, '2', '1'), { requester: '<@2> claimed your position **IND_GND** for **0300Z**.', claimer: 'You claimed **IND_GND** for **0300Z** from <@1>.' });
  assert.deepEqual(claimMessages(relief, '2', '1', true), { requester: '<@2> is no longer taking your position **IND_GND** for **0300Z**. It is open again.', claimer: null });
  const staffing = { type: 'staffing', fields: { position: 'IND_E_TWR', reason: '' } };
  assert.deepEqual(claimMessages(staffing, '2', '1'), { requester: '<@2> claimed your staffing request for **IND_E_TWR**.', claimer: 'You claimed the staffing request for **IND_E_TWR** from <@1>.' });
  assert.equal(claimMessages({ type: 'break', fields: { position: 'IND_83_CTR', name: 'FLM 83', stay: '0300' } }, '2', '1').requester, '<@2> claimed your position **FLM 83** for **0300Z**.');
  const signoff = { type: 'signoff', fields: { position: 'CVG_W_APP', controller: 'Mike Bradley', stay: '0300' } };
  assert.equal(claimMessages(signoff, '2', null).claimer, 'You claimed **CVG_W_APP** for **0300Z** from Mike Bradley.');
});

test('an early relief request is posted without a ping, and says when the ping comes', () => {
  const early = record({ type: 'break', fields: { position: 'IND_E_APP', stay: '0200' }, pingAt: 2_800_000 });
  const quiet = requestAlert(early);
  assert.equal(quiet.content, '');
  assert.deepEqual(quiet.allowedMentions, { roles: [] });
  assert.match(quiet.embeds[0].toJSON().description, /will be notified <t:2800:R> if it is still open/);
  const loud = requestAlert(record({ type: 'break', fields: { position: 'IND_E_APP', stay: '0200' } }));
  assert.notEqual(loud.content, '');
  assert.doesNotMatch(loud.embeds[0].toJSON().description, /will be notified/);
  assert.doesNotMatch(requestAlert({ ...early, status: 'claimed', claimedBy: '9' }).embeds[0].toJSON().description ?? '', /will be notified/);
});

test('the later ping replies to the request and mentions its roles', () => {
  const alert = record({ type: 'break', fields: { position: 'IND_83_CTR', name: 'FLM 83', stay: '0200' } });
  const ping = reliefPing(alert, '555');
  assert.deepEqual(ping.reply, { messageReference: '555', failIfNotExists: false });
  assert.deepEqual(ping.allowedMentions, { roles: alert.roleIds });
  assert.match(ping.content, /Relief is still needed on \*\*FLM 83\*\* until \*\*\d{4}Z\*\*/);
  for (const id of alert.roleIds) assert.ok(ping.content.includes(`<@&${id}>`));
});

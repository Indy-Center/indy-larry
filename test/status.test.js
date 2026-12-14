const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClosing, StatusBoard } = require('../src/status');
const { groupByFacility, trackActivations } = require('../src/feed');

const at = (info, now) => parseClosing(info, new Date(now))?.at?.toISOString() ?? null;

test('parseClosing reads the SOP format, preferring zulu', () => {
  assert.equal(at('Online until 8pm ET (2400z)', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
  assert.equal(at('Online until 9:30 pm EDT (0130z)', '2026-09-27T22:00:00Z'), '2026-09-28T01:30:00.000Z');
  assert.equal(at('Welcome!\r\nOnline until 11pm ET (0300z)\r\nFeedback', '2026-09-27T22:00:00Z'), '2026-09-28T03:00:00.000Z');
});

test('parseClosing converts ET-only times with daylight saving', () => {
  assert.equal(at('Online until 8pm ET', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z'); // EDT
  assert.equal(at('Online until 8pm ET', '2026-12-01T22:00:00Z'), '2026-12-02T01:00:00.000Z'); // EST
});

test('parseClosing understands Central, Mountain and Pacific', () => {
  assert.equal(at('Online until 8pm CT', '2026-09-27T22:00:00Z'), '2026-09-28T01:00:00.000Z'); // CDT
  assert.equal(at('Online until 8pm MST (0300z)', '2026-09-27T22:00:00Z'), '2026-09-28T03:00:00.000Z');
  assert.equal(at('Online until 8pm PT', '2026-09-27T22:00:00Z'), '2026-09-28T03:00:00.000Z'); // PDT
  assert.equal(at('Online until 8pm PT', '2026-12-01T22:00:00Z'), '2026-12-02T04:00:00.000Z'); // PST
});

test('parseClosing understands Central, Mountain and Pacific', () => {
  assert.equal(at('Online until 8pm CT', '2026-09-27T22:00:00Z'), '2026-09-28T01:00:00.000Z'); // CDT
  assert.equal(at('Online until 8pm MST (0300z)', '2026-09-27T22:00:00Z'), '2026-09-28T03:00:00.000Z');
  assert.equal(at('Online until 8pm PT', '2026-09-27T22:00:00Z'), '2026-09-28T03:00:00.000Z'); // PDT
  assert.equal(at('Online until 8pm PT', '2026-12-01T22:00:00Z'), '2026-12-02T04:00:00.000Z'); // PST
});

test('parseClosing ignores the ~ character', () => {
  assert.equal(at('Online until ~8pm ET', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
  assert.equal(at('Online until 8pm~ET', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
  assert.equal(at('Online ~until ~ 8pm ET (~2400z)', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
  assert.equal(at('Online until~2400z', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
});

test('parseClosing assumes Eastern when no zone is given', () => {
  assert.equal(at('Online until ~8pm', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z'); // EDT
  assert.equal(at('Online until 8:30pm', '2026-12-01T22:00:00Z'), '2026-12-02T01:30:00.000Z'); // EST
  assert.equal(at('Online until 20:00', '2026-09-27T22:00:00Z'), '2026-09-28T00:00:00.000Z');
  assert.equal(at('Online until 8', '2026-09-27T22:00:00Z'), null);
});

test('parseClosing keeps a time up to an hour past (running over)', () => {
  assert.equal(at('Online until 8pm ET (2400z)', '2026-09-28T00:20:00Z'), '2026-09-28T00:00:00.000Z');
});

test('parseClosing still accepts the older styles', () => {
  assert.equal(at('Closing at 0200z', '2026-09-27T22:00:00Z'), '2026-09-28T02:00:00.000Z');
  assert.equal(at('Closing in 20 min', '2026-09-27T22:00:00Z'), '2026-09-27T22:20:00.000Z');
});

test('parseClosing ignores lines that only look like closing', () => {
  for (const info of [
    'Solo endorsement valid until 11/10',
    'RWY 27 closed',
    'Student Solo Valid Until 9/27',
    'Online since 6pm ET',
    'Close attention to readbacks',
    'Closing at ???',
    'Online until ???',
    'Closing soon',
    '/// OTS IN PROGRESS ///',
  ]) {
    assert.equal(parseClosing(info, new Date('2026-09-27T22:00:00Z')), null, info);
  }
});

function controller(cid, callsign, facilityType, { active = true, info = '', facilityId = 'IND' } = {}) {
  return {
    artccId: 'ZID',
    isActive: active,
    isObserver: false,
    loginTime: '2026-09-27T20:00:00Z',
    positions: [
      {
        isPrimary: true,
        facilityId,
        facilityName: `${facilityId} ATCT/TRACON`,
        positionType: 'Tracon',
        positionName: callsign,
        defaultCallsign: callsign,
        frequency: 124650000,
      },
    ],
    vatsimData: { cid, callsign, facilityType, controllerInfo: info, requestedRating: 'Controller1' },
  };
}

test('groupByFacility puts positions in one embed, TRACON first and Clearance last', () => {
  const feed = {
    controllers: [
      controller('1', 'IND_DEL', 'ClearanceDelivery'),
      controller('2', 'IND_GND', 'Ground'),
      controller('3', 'IND_S_APP', 'ApproachDeparture'),
      controller('4', 'IND_E_TWR', 'Tower'),
      controller('5', 'IND_N_APP', 'ApproachDeparture'),
    ],
  };
  const facilities = groupByFacility(feed);
  assert.equal(facilities.length, 1);
  assert.deepEqual(
    facilities[0].controllers.map((c) => c.callsign),
    ['IND_N_APP', 'IND_S_APP', 'IND_E_TWR', 'IND_GND', 'IND_DEL'],
  );
});

test('only active secondary positions count as also covering', () => {
  const center = controller('1', 'IND_83_CTR', 'Center', { facilityId: 'ZID' });
  const display = (callsign, isActive) => ({
    isPrimary: false,
    isActive,
    facilityId: callsign.split('_')[0],
    facilityName: 'TRACON',
    positionType: 'Tracon',
    positionName: callsign,
    defaultCallsign: callsign,
    frequency: 1,
  });
  // As IND_83_CTR appeared live: STARS displays open in the profile, not signed in.
  center.positions.push(display('SDF_D_APP', false), display('CVG_W_APP', false));
  let [facility] = groupByFacility({ controllers: [center] });
  assert.deepEqual(facility.controllers[0].extraPositions, []);

  center.positions.push(display('IND_E_APP', true));
  [facility] = groupByFacility({ controllers: [center] });
  assert.deepEqual(facility.controllers[0].extraPositions.map((p) => p.callsign), ['IND_E_APP']);
});

test('top-down coverage lists only unstaffed TRACONs directly underneath', () => {
  const node = (id, positionType, childIds = []) => [
    `ZID:${id}`,
    { key: `ZID:${id}`, id, name: id, positionType, childKeys: childIds.map((c) => `ZID:${c}`) },
  ];
  const tree = new Map([
    node('ZID', 'Artcc', ['SDF', 'EVV', 'HUF', 'PKB']),
    node('SDF', 'Tracon', ['LOU', 'FTK']),
    node('EVV', 'Tracon', ['OWB']),
    node('HUF', 'Tracon', ['BMG']),
    node('PKB', 'Atct'),
    node('LOU', 'Atct'),
    node('FTK', 'Atct'),
    node('OWB', 'Atct'),
    node('BMG', 'Atct'),
  ]);
  const center = controller('1', 'IND_83_CTR', 'Center', { facilityId: 'ZID' });
  center.positions[0].positionType = 'Artcc';
  const feed = {
    controllers: [
      center,
      controller('2', 'SDF_D_APP', 'ApproachDeparture', { facilityId: 'SDF' }),
      controller('3', 'EVV_TWR', 'Tower', { facilityId: 'EVV' }),
      controller('4', 'LOU_TWR', 'Tower', { facilityId: 'LOU' }),
    ],
  };
  const topDown = (f, id) =>
    new StatusBoard({}).update(groupByFacility(f, { includeInactive: true }), [], new Date(), tree)
      .find((e) => e.key === `ZID:${id}`).topDown.map((t) => t.id);

  // SDF has radar, so it's not listed. EVV has only its tower on, so center still covers its radar.
  // PKB is a tower, never listed; TRACONs never list their towers.
  assert.deepEqual(topDown(feed, 'ZID'), ['EVV', 'HUF']);
  assert.deepEqual(topDown(feed, 'SDF'), []);
  assert.deepEqual(topDown(feed, 'EVV'), []);

  // An inactive radar controller doesn't count as staffing the TRACON.
  feed.controllers[1].isActive = false;
  assert.deepEqual(topDown(feed, 'ZID'), ['EVV', 'HUF', 'SDF']);

  // An inactive center covers nothing.
  center.isActive = false;
  assert.deepEqual(topDown(feed, 'ZID'), []);

  // Without the ARTCC data (ARTCC_IDS unset) there's no top-down line.
  center.isActive = true;
  assert.deepEqual(new StatusBoard().update(groupByFacility(feed), [], new Date())[0].topDown, []);
});

test('facility only turns yellow when every controller is closing', () => {
  const now = new Date('2026-09-27T23:50:00Z');
  const feed = {
    controllers: [
      controller('1', 'IND_N_APP', 'ApproachDeparture', { info: 'Online until 8pm ET (2400z)' }),
      controller('2', 'IND_E_TWR', 'Tower'),
    ],
  };
  const [entry] = new StatusBoard().update(groupByFacility(feed), [], now);
  assert.equal(entry.status, 'online');
  assert.ok(entry.facility.controllers.find((c) => c.callsign === 'IND_N_APP').closing);

  feed.controllers[1].vatsimData.controllerInfo = 'Online until 8pm ET (2400z)';
  const [closing] = new StatusBoard().update(groupByFacility(feed), [], now);
  assert.equal(closing.status, 'closing');
});

test('the end time shows on its own line before the closing window', () => {
  const { statusEmbed } = require('../src/embeds');
  const now = new Date('2026-09-27T20:00:00Z');
  const feed = {
    controllers: [
      controller('1', 'IND_N_APP', 'ApproachDeparture', { info: 'Online until 8pm ET (2400z)' }),
      controller('2', 'IND_E_TWR', 'Tower'),
    ],
  };
  const [entry] = new StatusBoard().update(groupByFacility(feed), [], now);
  const [app, twr] = statusEmbed(entry, { showNames: false }).data.description.split('\n\n');
  const end = Date.parse('2026-09-28T00:00:00Z') / 1000;
  assert.equal(entry.status, 'online');
  assert.match(app, new RegExp(`\\n└ Online until <t:${end}:t> \\(<t:${end}:R>\\)$`));
  assert.doesNotMatch(app, /🟡/);
  assert.doesNotMatch(twr, /Online until/);
});

test('a booked position shows Booked until the end of its continuous bookings, over the remarks', () => {
  const { statusEmbed } = require('../src/embeds');
  const b = (cid, start, end) => ({
    key: 'ZID:IND', facilityName: 'IND ATCT/TRACON', positionType: 'Tracon', callsign: 'IND_E_APP', cid, type: 'booking',
    start: new Date(start), end: new Date(end),
  });
  // The live IND_E_APP chain on 2026-12-03, a 1-minute gap included, then a break.
  const bookings = [
    b('1354450', '2026-12-03T23:00Z', '2026-12-04T03:00Z'),
    b('1151389', '2026-12-04T03:00Z', '2026-12-04T04:30Z'),
    b('1814243', '2026-12-04T04:30Z', '2026-12-04T16:54Z'),
    b('1814243', '2026-12-04T16:55Z', '2026-12-04T21:59Z'),
    b('1814243', '2026-12-05T04:56Z', '2026-12-05T16:56Z'),
  ];
  const feed = { controllers: [controller('1354450', 'IND_E_APP', 'ApproachDeparture', { info: 'Online until 9pm ET (0200z)' })] };
  const line = (now) => {
    const [entry] = new StatusBoard().update(groupByFacility(feed), bookings, new Date(now));
    return statusEmbed(entry, { showNames: false }).data.description;
  };

  const end = Date.parse('2026-12-04T21:59:00Z') / 1000;
  assert.match(line('2026-12-03T23:30:00Z'), new RegExp(`\\n└ Booked until <t:${end}:t> \\(<t:${end}:R>\\)`));
  assert.doesNotMatch(line('2026-12-03T23:30:00Z'), /Online until/);

  // Leaving within the closing window per the remarks, but the position stays booked: no 🟡.
  assert.match(line('2026-12-04T01:50:00Z'), /\n└ Booked until/);
  assert.doesNotMatch(line('2026-12-04T01:50:00Z'), /🟡/);

  // Before the booking starts, the remarks still show.
  assert.match(line('2026-12-03T22:40:00Z'), /Online until/);
  assert.doesNotMatch(line('2026-12-03T22:40:00Z'), /Booked until/);
});

test('a running booking comes before the remarks: an earlier "Online until" does not mark the controller closing', () => {
  const booking = (end) => [{
    key: 'ZID:IND', facilityName: 'IND ATCT/TRACON', positionType: 'Tracon', callsign: 'IND_DEL', cid: '1', type: 'booking',
    start: new Date('2026-12-03T23:00Z'), end: new Date(end),
  }];
  const closing = (bookings, now) => {
    const feed = { controllers: [controller('1', 'IND_DEL', 'Delivery', { info: 'Online until 9pm ET (0200z)' })] };
    return new StatusBoard().update(groupByFacility(feed), bookings, new Date(now))[0].facility.controllers[0].closing;
  };
  assert.equal(closing(booking('2026-12-04T04:00Z'), '2026-12-04T01:50:00Z'), null);
  assert.deepEqual(closing(booking('2026-12-04T04:00Z'), '2026-12-04T03:50:00Z'), { at: new Date('2026-12-04T04:00Z'), source: 'booking' });
  assert.deepEqual(closing([], '2026-12-04T01:50:00Z'), { at: new Date('2026-12-04T02:00Z'), source: 'info' });
  assert.deepEqual(closing(booking('2026-12-04T01:00Z'), '2026-12-04T01:50:00Z'), { at: new Date('2026-12-04T02:00Z'), source: 'info' });
});

test('the relief window is its own: a controller can be due a relief notice before the board marks them closing', () => {
  const at = (now, options) => {
    const feed = { controllers: [controller('1', 'IND_DEL', 'Delivery', { info: 'Online until 9pm ET (0200z)' })] };
    return new StatusBoard(options).update(groupByFacility(feed), [], new Date(now))[0].facility.controllers[0];
  };
  const early = at('2026-12-04T01:35:00Z', { closingMinutes: 15, reliefMinutes: 30 });
  assert.equal(early.closing, null);
  assert.deepEqual(early.relief, { at: new Date('2026-12-04T02:00Z'), source: 'info' });
  assert.equal(at('2026-12-04T01:25:00Z', { closingMinutes: 15, reliefMinutes: 30 }).relief, null);
  assert.equal(at('2026-12-04T01:35:00Z', { closingMinutes: 15 }).relief, null);
});

test('after the booking ends, the remarks show again, or nothing without any', () => {
  const { statusEmbed } = require('../src/embeds');
  const bookings = [{
    key: 'ZID:IND', facilityName: 'IND ATCT/TRACON', positionType: 'Tracon', callsign: 'IND_DEL', cid: '1', type: 'booking',
    start: new Date('2026-12-03T23:00Z'), end: new Date('2026-12-04T01:00Z'),
  }];
  const line = (info) => {
    const feed = { controllers: [controller('1', 'IND_DEL', 'Delivery', { info })] };
    const [entry] = new StatusBoard().update(groupByFacility(feed), bookings, new Date('2026-12-04T01:21:00Z'));
    return { entry, text: statusEmbed(entry, { showNames: false }).data.description };
  };

  const remark = Date.parse('2026-12-04T02:00:00Z') / 1000;
  assert.match(line('Online until 9pm ET (0200z)').text, new RegExp(`\\n└ Online until <t:${remark}:t>`));
  assert.doesNotMatch(line('Online until 9pm ET (0200z)').text, /Booked until/);

  const bare = line('');
  assert.doesNotMatch(bare.text, /until|closing/);
  assert.equal(bare.entry.status, 'online');
});

test('a controller on one position still shows as booked for another', () => {
  const now = new Date('2026-09-27T20:00:00Z');
  const booking = (cid, callsign, startH, endH) => ({
    key: 'ZID:IND', facilityName: 'IND ATCT/TRACON', positionType: 'Tracon', callsign, cid, type: 'booking',
    start: new Date(+now + startH * 3600_000), end: new Date(+now + endH * 3600_000),
  });
  const upcoming = (bookings) => {
    const feed = { controllers: [controller('1', 'IND_N_APP', 'ApproachDeparture')] };
    return new StatusBoard().update(groupByFacility(feed), bookings, now)[0].upcoming.map((b) => b.callsign);
  };
  assert.deepEqual(upcoming([booking('1', 'IND_E_TWR', 1, 2)]), ['IND_E_TWR']);
  assert.deepEqual(upcoming([booking('1', 'IND_APP', -1, 1)]), []);
  assert.deepEqual(upcoming([booking('1', 'IND_S_APP', 1, 2)]), []);
});

test('a staffed facility lists upcoming bookings, but not its controllers\' own', () => {
  const { statusEmbed } = require('../src/embeds');
  const now = new Date('2026-09-27T20:00:00Z');
  const booking = (cid, callsign, startH, endH) => ({
    key: 'ZID:IND', facilityName: 'IND ATCT/TRACON', positionType: 'Tracon', callsign, cid, type: 'booking',
    start: new Date(+now + startH * 3600_000), end: new Date(+now + endH * 3600_000),
  });
  const bookings = [
    booking('1', 'IND_N_APP', -1, 1), // the controller on now: their own booking
    booking('9', 'IND_E_TWR', 2, 3), // someone coming next
    booking('8', 'IND_GND', 4, 5), // past the 3-hour window
    booking('7', 'IND_DEL', -3, -2), // already over
    booking('6', 'IND_N_APP', 1, 2), // next on a position that's staffed now
  ];
  const feed = { controllers: [controller('1', 'IND_N_APP', 'ApproachDeparture')] };
  const [entry] = new StatusBoard().update(groupByFacility(feed), bookings, now);
  assert.equal(entry.status, 'online');
  assert.deepEqual(entry.upcoming.map((b) => b.cid), ['9']);
  const description = statusEmbed(entry, { showNames: false }).data.description;
  assert.match(description, /\*\*Upcoming:\*\*\n`IND_E_TWR`\n└ .* · CID 9$/);
  assert.equal(entry.bookings, undefined); // not also a planned card
});

test('a center does not list also covering, but an approach does', () => {
  const { statusEmbed } = require('../src/embeds');
  const display = {
    isPrimary: false, isActive: true, facilityId: 'EVV', facilityName: 'TRACON', positionType: 'Tracon',
    positionName: 'EVV', defaultCallsign: 'EVV_APP', frequency: 1,
  };
  const feed = {
    controllers: [
      controller('1', 'IND_83_CTR', 'Center', { facilityId: 'ZID' }),
      controller('2', 'IND_N_APP', 'ApproachDeparture'),
    ],
  };
  for (const c of feed.controllers) c.positions.push(display);
  // Sorted by facility name here: IND (the approach) before ZID (the center).
  const [app, ctr] = groupByFacility(feed).map((f) => statusEmbed({ status: 'online', facilityName: f.facilityName, facility: f }, {}).data.description);
  assert.doesNotMatch(ctr, /also covering/);
  assert.match(app, /also covering `EVV_APP`/); // not in the CMS, so the callsign shows alone, in mono
});

test('formatFrequency cuts to two decimals, like Centerline', () => {
  const { formatFrequency } = require('../src/feed');
  assert.equal(formatFrequency(127350000), '127.35');
  assert.equal(formatFrequency(128225000), '128.22');
  assert.equal(formatFrequency(121900000), '121.90');
  assert.equal(formatFrequency(199998000), null);
  assert.equal(formatFrequency(0), null);
});

test('public embeds follow the Centerline pilots preset: radio name, frequency, airport', () => {
  const { statusEmbed, trafficEmbed } = require('../src/embeds');
  const feed = { controllers: [controller('1', 'IND_N_APP', 'ApproachDeparture')] };
  const [f] = groupByFacility(feed);
  Object.assign(f.controllers[0], { shortName: 'IND N', radioName: 'Indianapolis Approach', airport: 'KIND', frequency: 124650000, displayFrequency: 124700000 });
  const desc = statusEmbed({ status: 'online', facilityName: f.facilityName, facility: f }, {}).data.description;
  assert.match(desc, /^\*\*Indianapolis Approach\*\* · KIND · `124\.70`\n/);
  assert.doesNotMatch(desc, /IND N/);

  const traffic = trafficEmbed([{ count: 3, callsign: 'IND_N_APP', radioName: 'Indianapolis Approach', airport: 'KIND', frequency: 124650000 }]);
  assert.equal(traffic.data.description, '**3** · **Indianapolis Approach** · KIND · `124.65`');
});

test('a closed facility shows offline, then drops off', () => {
  const board = new StatusBoard({ offlineMinutes: 30 });
  const feed = { controllers: [controller('1', 'EVV_TWR', 'Tower', { facilityId: 'EVV' })] };
  board.update(groupByFacility(feed), [], new Date('2026-09-27T20:00:00Z'));
  const [offline] = board.update([], [], new Date('2026-09-27T20:05:00Z'));
  assert.equal(offline.status, 'offline');
  assert.deepEqual(board.update([], [], new Date('2026-09-27T20:40:00Z')), []);
});

test('trackActivations records activation, resets when inactive, and scopes to ARTCCs', () => {
  const seen = new Map();
  const a = controller('A', 'IND_N_APP', 'ApproachDeparture');
  const b = controller('B', 'IND_GND', 'Ground', { active: false });
  const other = { ...controller('C', 'CHI_APP', 'ApproachDeparture'), artccId: 'ZAU' };
  const feed = { controllers: [a, b, other] };

  trackActivations(feed, seen, new Date('2026-09-27T21:00:00Z'), true, ['ZID']);
  assert.equal(seen.get('A|2026-09-27T20:00:00Z'), '2026-09-27T20:00:00Z'); // already active at startup: connect time
  assert.equal(seen.size, 1); // B inactive, C outside ZID

  b.isActive = true;
  trackActivations(feed, seen, new Date('2026-09-27T21:05:00Z'), false, ['ZID']);
  assert.equal(seen.get('B|2026-09-27T20:00:00Z'), '2026-09-27T21:05:00.000Z');

  b.isActive = false;
  trackActivations(feed, seen, new Date('2026-09-27T21:10:00Z'), false, ['ZID']);
  assert.equal(seen.has('B|2026-09-27T20:00:00Z'), false);
});

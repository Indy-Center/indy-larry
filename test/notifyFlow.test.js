const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { Notifications, parseAreas } = require('../src/notify');

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 6, 22, 0);

function setup({ discordIdOf = async () => null, cidOf = async () => null } = {}) {
  const posted = [];
  const edits = [];
  const dms = [];
  const channel = {
    id: 'alerts',
    send: async (message) => {
      posted.push(message);
      return { id: `m${posted.length}` };
    },
    messages: { fetch: async (id) => ({ edit: async (message) => edits.push([id, message]) }) },
  };
  const client = {
    channels: { fetch: async () => channel },
    users: { fetch: async (id) => ({ send: async (message) => (dms.push([id, message]), { id: `d${dms.length}` }) }) },
  };
  const stateFile = path.join(os.tmpdir(), `larry-flow-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const notify = new Notifications(client, { areas: parseAreas({ CAB_ROLES: 'S-GC:1,A-GC:2' }), stateFile, discordIdOf, cidOf, certRoles: new Map() });
  notify.alertChannel = channel;
  notify.channel = { id: 'panel', guild: { id: 'g' } };
  notify.rolesForPosition = () => ['1'];
  notify.requiresFor = () => [{ anyOf: ['S-GC'] }];
  return { notify, posted, edits, dms };
}

const leaving = (minutes = 20, over = {}) => ({ cid: '7', callsign: 'IND_GND', positionId: 'p1', name: 'Jo', relief: { at: new Date(NOW + minutes * MIN), source: 'info' }, ...over });
const online = (...controllers) => [{ controllers }];

function press(userId, messageId, roles = ['S-GC']) {
  const replies = [];
  const cache = new Map(roles.map((name, i) => [`r${i}`, { id: `r${i}`, name }]));
  return {
    replies,
    user: { id: userId },
    member: { id: userId, roles: { cache } },
    message: { id: messageId },
    replied: false,
    deferred: false,
    reply: async (message) => replies.push(message.content),
    followUp: async (message) => replies.push(message.content),
    update: async () => {},
  };
}

test('a leaving controller Larry could not match to Discord cannot claim their own notice', async () => {
  const { notify } = setup({ cidOf: async (userId) => (userId === 'jo' ? '7' : '9') });
  await notify.reliefCheck(online(leaving()), [], NOW);
  const [messageId, alert] = Object.entries(notify.state.alerts)[0];
  assert.equal(alert.userId, null);

  const own = press('jo', messageId);
  await notify.claimAlert(own);
  assert.deepEqual(own.replies, ["You can't claim your own request."]);
  assert.equal(alert.status, 'open');

  const other = press('sam', messageId);
  await notify.claimAlert(other);
  assert.equal(alert.status, 'claimed');
  assert.equal(alert.claimedBy, 'sam');
});

test('a notice closed because the controller stayed on is posted again when the same time comes back', async () => {
  const { notify, posted } = setup();
  await notify.reliefCheck(online(leaving()), [], NOW);
  assert.equal(posted.length, 1);

  await notify.reliefCheck(online(leaving(20, { relief: null })), [], NOW + MIN);
  assert.deepEqual(notify.state.alerts, {});
  assert.deepEqual(notify.state.signoffs, {});

  await notify.reliefCheck(online(leaving()), [], NOW + 2 * MIN);
  assert.equal(posted.length, 2);
});

test('a notice held back by an open relief request goes out when that request is cancelled, not when it is left open', async () => {
  const { notify, posted } = setup();
  notify.state.alerts.req = { channelId: 'alerts', type: 'break', userId: 'jo', status: 'open', claimedBy: null, roleIds: ['1'], fields: { position: 'IND_GND', stay: '2220' }, expiresAt: NOW + 20 * MIN };

  await notify.reliefCheck(online(leaving()), [], NOW);
  await notify.reliefCheck(online(leaving()), [], NOW + MIN);
  assert.equal(posted.length, 0);

  await notify.cancelAlert(press('jo', 'req'));
  await notify.reliefCheck(online(leaving()), [], NOW + 2 * MIN);
  assert.equal(posted.length, 1);
  assert.equal(Object.values(notify.state.alerts)[0].type, 'signoff');
});

test("cancelling Larry's own notice does not post it again", async () => {
  const { notify, posted } = setup({ discordIdOf: async () => 'jo' });
  await notify.reliefCheck(online(leaving()), [], NOW);
  const messageId = Object.keys(notify.state.alerts)[0];
  await notify.cancelAlert(press('jo', messageId));
  await notify.reliefCheck(online(leaving()), [], NOW + MIN);
  assert.equal(posted.length, 1);
  assert.deepEqual(notify.state.alerts, {});
});

test('a request button says why it can not find the presser on a position', async () => {
  const cases = [
    [async () => { throw new Error('timed out'); }, /couldn't check which position/],
    [async () => null, /can't find a VATSIM account linked/],
    [async () => '9', /CID 9 doesn't appear to be online/],
  ];
  for (const [cidOf, expected] of cases) {
    const { notify } = setup({ cidOf });
    notify.facilities = online(leaving());
    const pressed = press('jo', 'panel');
    await notify.openRequest(pressed, 'break');
    assert.match(pressed.replies[0], expected);
  }
});

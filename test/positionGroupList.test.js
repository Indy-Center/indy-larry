const test = require('node:test');
const assert = require('node:assert/strict');
const { sendPositionGroupList, startPositionGroupList, DAY_MS, RETRY_MS } = require('../src/positionGroupList');

const WORKER_URL = 'https://larry.example.workers.dev';
const SECRET = 'made-up-secret';

// A home ARTCC with one sector and one tower, and no neighbours; made up, so the tags here are known.
const HOME = {
  id: 'ZQQ',
  facility: {
    id: 'ZQQ',
    type: 'Artcc',
    name: 'Made-up Center',
    neighboringFacilityIds: [],
    positions: [{ id: 'p-sector', callsign: 'QQQ_01_CTR', frequency: 133_000_000, eramConfiguration: { sectorId: '01' } }],
    childFacilities: [
      {
        id: 'QAA',
        type: 'AtctTracon',
        name: 'Made-up Tower',
        childFacilities: [],
        positions: [{ id: 'p-tower', callsign: 'QAA_TWR', frequency: 118_000_000, shortName: 'QAA TWR' }],
      },
    ],
  },
};

/** One fetch for both vNAS and the Worker: vNAS answers HOME (or `vnas` when given), the Worker `worker`. */
function fakeFetch({ vnas, worker = () => new Response(null, { status: 202 }) } = {}) {
  const posts = [];
  const fetch = async (url, init) => {
    if (String(url).startsWith(WORKER_URL)) {
      posts.push({ url, init, body: JSON.parse(init.body) });
      return worker(init);
    }
    return vnas ? vnas(url) : new Response(JSON.stringify(HOME));
  };
  return { fetch, posts };
}

function logger() {
  const lines = [];
  const add = (...args) => lines.push(args.join(' '));
  return { lines, log: add, error: add };
}

const options = (extra) => ({ homeArtccId: 'ZQQ', workerUrl: WORKER_URL, secret: SECRET, ...extra });

test('posts the ordered tags to /bot/events with the secret', async () => {
  const { fetch, posts } = fakeFetch();
  const log = logger();
  const { groups, sent } = await sendPositionGroupList(options({ fetch, log }));

  assert.equal(sent, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${WORKER_URL}/bot/events`);
  assert.equal(posts[0].init.method, 'POST');
  assert.equal(posts[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(posts[0].body, { type: 'position-group-list', tags: ['ZQQ 01', 'QAA TWR'] });
  assert.deepEqual(groups.tagByPositionId, { 'p-sector': 'ZQQ 01', 'p-tower': 'QAA TWR' });
  assert.deepEqual(log.lines, []);
});

test('a failed vNAS read posts nothing and is logged', async () => {
  const { fetch, posts } = fakeFetch({ vnas: () => new Response('boom', { status: 500 }) });
  const log = logger();
  const { groups, sent } = await sendPositionGroupList(options({ fetch, log }));

  assert.equal(sent, false);
  assert.equal(groups, null);
  assert.equal(posts.length, 0);
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /vNAS.*500/);
});

test('a refused post is logged, not thrown, and the groups are still worked out', async () => {
  const { fetch } = fakeFetch({ worker: () => new Response(null, { status: 401 }) });
  const log = logger();
  const { groups, sent } = await sendPositionGroupList(options({ fetch, log }));

  assert.equal(sent, false);
  assert.deepEqual(groups.tags, ['ZQQ 01', 'QAA TWR']);
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /401/);
});

/** A setTimeout stand-in that records each timer and lets the test fire the newest. */
function fakeTimer() {
  const timers = [];
  const setTimeout = (fn, ms) => {
    const timer = { fn, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  const clearTimeout = (timer) => {
    timer.cleared = true;
  };
  return { timers, setTimeout, clearTimeout, last: () => timers.at(-1) };
}

test('on start the list is posted and kept, then again 24 hours after each run', async () => {
  const { fetch, posts } = fakeFetch();
  const timer = fakeTimer();
  const list = startPositionGroupList(options({ fetch, log: logger(), ...timer }));
  assert.equal(list.latest(), null);

  await list.ready;
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { type: 'position-group-list', tags: ['ZQQ 01', 'QAA TWR'] });
  assert.deepEqual(list.latest().tagByPositionId, { 'p-sector': 'ZQQ 01', 'p-tower': 'QAA TWR' });

  assert.equal(timer.timers.length, 1);
  assert.equal(timer.last().ms, DAY_MS);
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
  await timer.last().fn();
  assert.equal(posts.length, 2);
  assert.equal(timer.timers.length, 2);
  assert.equal(timer.last().ms, DAY_MS);

  list.stop();
  assert.equal(timer.last().cleared, true);
});

test('a failed vNAS read on start posts nothing and is tried again a minute later; a later failure keeps the last good groups', async () => {
  let vnasUp = false;
  const { fetch, posts } = fakeFetch({
    vnas: () => (vnasUp ? new Response(JSON.stringify(HOME)) : new Response('down', { status: 503 })),
  });
  const timer = fakeTimer();
  const log = logger();
  const list = startPositionGroupList(options({ fetch, log, ...timer }));

  await list.ready;
  assert.equal(posts.length, 0);
  assert.equal(list.latest(), null);
  assert.match(log.lines[0], /503/);
  assert.equal(RETRY_MS, 60 * 1000);
  assert.equal(timer.last().ms, RETRY_MS);

  vnasUp = true;
  await timer.last().fn();
  assert.equal(posts.length, 1);
  const good = list.latest();
  assert.ok(good);
  assert.equal(timer.last().ms, DAY_MS);

  vnasUp = false;
  await timer.last().fn();
  assert.equal(posts.length, 1);
  assert.equal(list.latest(), good);
  assert.equal(timer.last().ms, RETRY_MS);
});

test('a list the Worker does not take is sent again a minute later, with the groups kept meanwhile', async () => {
  let workerUp = false;
  const { fetch, posts } = fakeFetch({ worker: () => new Response(null, { status: workerUp ? 202 : 503 }) });
  const timer = fakeTimer();
  const list = startPositionGroupList(options({ fetch, log: logger(), ...timer }));

  await list.ready;
  assert.equal(posts.length, 1);
  assert.ok(list.latest());
  assert.equal(timer.last().ms, RETRY_MS);

  workerUp = true;
  await timer.last().fn();
  assert.equal(posts.length, 2);
  assert.equal(timer.last().ms, DAY_MS);
});

test('a run that finishes after stop sets no further timer', async () => {
  const { fetch } = fakeFetch();
  const timer = fakeTimer();
  const list = startPositionGroupList(options({ fetch, log: logger(), ...timer }));
  list.stop();
  await list.ready;
  assert.equal(timer.timers.length, 0);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { feedWatch, watchedFeed, feedNotifier } = require('../src/feedWatch');
const { positionSessionPoster } = require('../src/positionSessions');
const { feedReader } = require('../src/feed');

const WORKER_URL = 'https://larry.example.workers.dev';
const FEED_URL = 'https://feed.example.test/controllers.json';
const SECRET = 'made-up-secret';
const TAGS = { 'p-ctr': 'QQ CTR' };
const POLL_MS = 15_000;
const MINUTE = 60_000;

const controller = (cid, positionId) => ({
  isActive: true,
  isObserver: false,
  vatsimData: { cid: String(cid) },
  positions: [{ positionId, isPrimary: true }],
});
const FEED = { controllers: [controller(1500001, 'p-ctr')] };

/**
 * The bot's loop with a fake clock, a scripted vNAS (`vnas.answer`: 'ok', '304', 500 or 'throw') and a
 * recording Worker. `poll()` moves the clock one poll on and does what refresh() does with the feed.
 */
function setup() {
  let clock = 0;
  const vnas = { answer: 'ok' };
  const feedFetch = async () => {
    if (vnas.answer === 'throw') throw new Error('socket hang up');
    if (vnas.answer === '304') return new Response(null, { status: 304 });
    if (vnas.answer === 'ok') return new Response(JSON.stringify(FEED), { status: 200, headers: { ETag: '"v1"' } });
    return new Response('oops', { status: vnas.answer });
  };
  const worker = { posts: [], status: 202 };
  const workerFetch = async (url, init) => {
    worker.posts.push(JSON.parse(init.body));
    return new Response(null, { status: worker.status });
  };
  const log = { error() {}, log() {} };
  const workerEvents = { workerUrl: WORKER_URL, secret: SECRET, fetch: workerFetch, log };
  const poster = positionSessionPoster(workerEvents);
  const watch = feedWatch({ notify: feedNotifier(workerEvents), clearSessions: () => poster.post([]), now: () => clock });
  const read = watchedFeed(feedReader({ url: FEED_URL, fetchImpl: feedFetch }), watch);

  const poll = async () => {
    clock += POLL_MS;
    try {
      await poster.update(await read(), TAGS);
    } catch {} // refresh() logs a failed read and carries on
  };
  const pollFor = async (ms) => {
    for (let t = 0; t < ms; t += POLL_MS) await poll();
  };
  const events = () => worker.posts.map((p) => (p.type === 'position-feed' ? `feed ${p.status}` : `sessions ${p.sessions.length}`));
  return { vnas, worker, poll, pollFor, events };
}

test('a brief failure under 5 minutes posts nothing, and a good read after it posts nothing', async () => {
  const s = setup();
  await s.poll();
  s.vnas.answer = 500;
  await s.pollFor(4 * MINUTE);
  s.vnas.answer = 'ok';
  await s.pollFor(MINUTE);
  assert.deepEqual(s.events(), ['feed up', 'sessions 1']);
});

test('a fresh watcher sends up on its first good read, once, even with no outage seen', async () => {
  const s = setup();
  await s.poll();
  await s.pollFor(MINUTE);
  assert.deepEqual(s.events(), ['feed up', 'sessions 1']);
});

test('a first up the Worker refused is sent again on the next good read', async () => {
  const s = setup();
  s.worker.status = 500;
  await s.poll();
  s.worker.status = 202;
  await s.pollFor(MINUTE);
  assert.equal(s.events().filter((e) => e === 'feed up').length, 2); // refused, then taken, then no more
});

test('after a restart mid-outage the first failures send down at 5 minutes, then up on recovery', async () => {
  const s = setup();
  s.vnas.answer = 500;
  await s.pollFor(5 * MINUTE + POLL_MS);
  assert.deepEqual(s.events(), ['feed down']);
  s.vnas.answer = 'ok';
  await s.poll();
  assert.deepEqual(s.events(), ['feed down', 'feed up', 'sessions 1']);
});

test('down is sent once at 5 minutes, the empty list once at 15, and up on the first good read', async () => {
  const s = setup();
  await s.poll();
  s.vnas.answer = 'throw';
  await s.pollFor(5 * MINUTE);
  const start = ['feed up', 'sessions 1'];
  assert.deepEqual(s.events(), start); // 4:45 of failure
  await s.poll(); // 5:00
  assert.deepEqual(s.events(), [...start, 'feed down']);
  await s.pollFor(10 * MINUTE - POLL_MS); // up to 14:45
  assert.deepEqual(s.events(), [...start, 'feed down']);
  await s.poll(); // 15:00
  assert.deepEqual(s.events(), [...start, 'feed down', 'sessions 0']);
  await s.pollFor(10 * MINUTE); // still down: nothing more, and nothing undoes the empty list
  assert.deepEqual(s.events(), [...start, 'feed down', 'sessions 0']);
  s.vnas.answer = 'ok';
  await s.poll();
  // up first, then sessions as normal: the list is back
  assert.deepEqual(s.events(), [...start, 'feed down', 'sessions 0', 'feed up', 'sessions 1']);
  await s.pollFor(MINUTE);
  assert.equal(s.events().length, 6);
});

test('a non-200 or 304 answer counts as a failure, a 304 never does', async () => {
  const s = setup();
  await s.poll();
  s.vnas.answer = '304';
  await s.pollFor(20 * MINUTE);
  assert.deepEqual(s.events(), ['feed up', 'sessions 1']);
  s.vnas.answer = 503;
  await s.pollFor(5 * MINUTE + POLL_MS);
  assert.deepEqual(s.events(), ['feed up', 'sessions 1', 'feed down']);
});

test('a good read restarts the count: two short outages never reach 5 minutes', async () => {
  const s = setup();
  await s.poll();
  for (let i = 0; i < 3; i++) {
    s.vnas.answer = 500;
    await s.pollFor(4 * MINUTE);
    s.vnas.answer = '304';
    await s.poll();
  }
  assert.deepEqual(s.events(), ['feed up', 'sessions 1']);
});

test('a 304 on recovery is a success: up is sent', async () => {
  const s = setup();
  await s.poll();
  s.vnas.answer = 500;
  await s.pollFor(5 * MINUTE + POLL_MS);
  s.vnas.answer = '304';
  await s.poll();
  assert.deepEqual(s.events(), ['feed up', 'sessions 1', 'feed down', 'feed up']);
});

test('a second outage after recovery sends down and the empty list again', async () => {
  const s = setup();
  await s.poll();
  for (let i = 0; i < 2; i++) {
    s.vnas.answer = 500;
    await s.pollFor(15 * MINUTE + POLL_MS);
    s.vnas.answer = 'ok';
    await s.poll();
  }
  assert.deepEqual(s.events(), ['feed up', 'sessions 1', 'feed down', 'sessions 0', 'feed up', 'sessions 1', 'feed down', 'sessions 0', 'feed up', 'sessions 1']);
});

test('a down or empty list the Worker refused is sent again on the next failed read, an up on the next good read', async () => {
  const s = setup();
  await s.poll();
  const count = (name) => s.events().filter((e) => e === name).length;
  s.worker.status = 500;
  s.vnas.answer = 500;
  await s.pollFor(5 * MINUTE + POLL_MS); // down refused at 5:00
  await s.poll(); // and sent again
  assert.equal(count('feed down'), 2);
  s.worker.status = 202;
  await s.poll(); // taken
  await s.poll(); // not sent a fourth time
  assert.equal(count('feed down'), 3);

  s.worker.status = 500;
  await s.pollFor(10 * MINUTE); // past 15:00, the empty list refused each failed read
  const refused = count('sessions 0');
  assert.ok(refused > 1);
  s.worker.status = 202;
  await s.poll(); // taken
  await s.poll();
  assert.equal(count('sessions 0'), refused + 1);

  s.worker.status = 500;
  s.vnas.answer = 'ok';
  await s.poll(); // up refused
  s.worker.status = 202;
  await s.poll(); // up taken
  await s.poll();
  assert.equal(count('feed up'), 3); // the first read's, the refused one, the taken one
});

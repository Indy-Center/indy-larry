const test = require('node:test');
const assert = require('node:assert/strict');
const { positionSessions, positionSessionPoster } = require('../src/positionSessions');
const { feedReader } = require('../src/feed');

const WORKER_URL = 'https://larry.example.workers.dev';
const FEED_URL = 'https://feed.example.test/controllers.json';
const SECRET = 'made-up-secret';

// Made-up position ids and tags, as the rule would give them.
const TAGS = { 'p-ctr': 'QQ CTR', 'p-twr': 'QAA TWR', 'p-app': 'QAA APP' };

/** One feed session; made-up CIDs and positions. */
function session(cid, positionId, { isActive = true, isObserver = false, extra = [] } = {}) {
  return {
    isActive,
    isObserver,
    artccId: 'ZQQ',
    loginTime: '2026-12-05T12:00:00Z',
    vatsimData: { cid: String(cid), callsign: 'QQQ_01_CTR', realName: 'Made Up', requestedRating: 'Controller1', facilityType: 'Center' },
    positions: [
      ...extra.map((id) => ({ positionId: id, isPrimary: false, isActive: true, facilityId: 'QAA', facilityName: 'x', positionName: 'x', defaultCallsign: 'x' })),
      { positionId, isPrimary: true, isActive: true, facilityId: 'QQQ', facilityName: 'Made-up Center', positionName: 'x', defaultCallsign: 'x' },
    ],
  };
}

function workerFetch(status = 202) {
  const posts = [];
  const fetch = async (url, init) => {
    posts.push({ url, init, body: JSON.parse(init.body) });
    return new Response(null, { status: typeof status === 'function' ? status() : status });
  };
  return { fetch, posts };
}

const quietLog = () => {
  const lines = [];
  return { lines, log: { error: (s) => lines.push(s), log: (s) => lines.push(s) } };
};

test('each active, non-observer session gives its CID and its primary position\'s tag', () => {
  const feed = {
    controllers: [
      session(1500002, 'p-twr', { extra: ['p-ctr'] }), // a secondary position's tag is not used
      session(1500001, 'p-ctr'),
      session(1500003, 'p-app', { isActive: false }),
      session(1500004, 'p-app', { isObserver: true }),
      session(1500005, 'p-untagged'),
    ],
  };
  assert.deepEqual(positionSessions(feed, TAGS), [
    { cid: 1500001, tag: 'QQ CTR' },
    { cid: 1500002, tag: 'QAA TWR' },
  ]);
});

test('one CID gives one tag, even with two sessions in the feed', () => {
  const feed = { controllers: [session(1500001, 'p-ctr'), session(1500001, 'p-twr')] };
  assert.deepEqual(positionSessions(feed, TAGS), [{ cid: 1500001, tag: 'QQ CTR' }]);
});

test('the list is posted on start, then only when it changes', async () => {
  const { fetch, posts } = workerFetch();
  const poster = positionSessionPoster({ workerUrl: WORKER_URL, secret: SECRET, fetch, ...quietLog() });
  const feed = { controllers: [session(1500001, 'p-ctr')] };

  await poster.update(feed, TAGS);
  await poster.update(feed, TAGS);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${WORKER_URL}/bot/events`);
  assert.equal(posts[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(posts[0].body, { type: 'position-sessions', sessions: [{ cid: 1500001, tag: 'QQ CTR' }] });

  // Position change, then sign-off: the whole list each time.
  await poster.update({ controllers: [session(1500001, 'p-twr'), session(1500002, 'p-app')] }, TAGS);
  await poster.update({ controllers: [session(1500002, 'p-app')] }, TAGS);
  await poster.update({ controllers: [session(1500002, 'p-app')] }, TAGS);
  assert.deepEqual(posts.slice(1).map((p) => p.body.sessions), [
    [{ cid: 1500001, tag: 'QAA TWR' }, { cid: 1500002, tag: 'QAA APP' }],
    [{ cid: 1500002, tag: 'QAA APP' }],
  ]);
});

test('an empty list on start is posted too', async () => {
  const { fetch, posts } = workerFetch();
  const poster = positionSessionPoster({ workerUrl: WORKER_URL, secret: SECRET, fetch, ...quietLog() });
  await poster.update({ controllers: [] }, TAGS);
  assert.deepEqual(posts.map((p) => p.body), [{ type: 'position-sessions', sessions: [] }]);
});

test('nothing is posted before the first daily rule run', async () => {
  const { fetch, posts } = workerFetch();
  const poster = positionSessionPoster({ workerUrl: WORKER_URL, secret: SECRET, fetch, ...quietLog() });
  await poster.update({ controllers: [session(1500001, 'p-ctr')] }, null);
  await poster.update({ controllers: [session(1500001, 'p-ctr')] }, undefined);
  assert.equal(posts.length, 0);
});

test('a refused post is logged and sent again on the next poll', async () => {
  let status = 500;
  const { fetch, posts } = workerFetch(() => status);
  const { lines, log } = quietLog();
  const poster = positionSessionPoster({ workerUrl: WORKER_URL, secret: SECRET, fetch, log });
  const feed = { controllers: [session(1500001, 'p-ctr')] };

  await poster.update(feed, TAGS);
  assert.match(lines.join('\n'), /Position sessions not sent: the Worker answered 500/);
  status = 202;
  await poster.update(feed, TAGS);
  await poster.update(feed, TAGS);
  assert.equal(posts.length, 2);
});

test('the feed is read with If-None-Match, and a 304 gives back the last feed', async () => {
  const calls = [];
  const feed = { controllers: [session(1500001, 'p-ctr')] };
  const answers = [
    () => new Response(JSON.stringify(feed), { status: 200, headers: { ETag: '"v1"' } }),
    () => new Response(null, { status: 304, headers: { ETag: '"v1"' } }),
    () => new Response(JSON.stringify({ controllers: [] }), { status: 200, headers: { ETag: '"v2"' } }),
    () => new Response(null, { status: 304 }),
  ];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ifNoneMatch: new Headers(init.headers).get('If-None-Match') });
    return answers[calls.length - 1]();
  };
  const read = feedReader({ url: FEED_URL, fetchImpl });

  assert.deepEqual(await read(), feed);
  assert.deepEqual(await read(), feed);
  assert.deepEqual(await read(), { controllers: [] });
  assert.deepEqual(await read(), { controllers: [] });
  assert.deepEqual(calls.map((c) => c.ifNoneMatch), [null, '"v1"', '"v1"', '"v2"']);
  assert.equal(calls[0].url, FEED_URL);
});

test('a failed feed read still throws, and keeps the last ETag', async () => {
  const seen = [];
  const answers = [
    () => new Response('{"controllers":[]}', { status: 200, headers: { ETag: '"v1"' } }),
    () => new Response('oops', { status: 502 }),
    () => new Response(null, { status: 304 }),
  ];
  const fetchImpl = async (url, init) => {
    seen.push(new Headers(init.headers).get('If-None-Match'));
    return answers[seen.length - 1]();
  };
  const read = feedReader({ url: FEED_URL, fetchImpl });
  await read();
  await assert.rejects(read(), /HTTP 502/);
  assert.deepEqual(await read(), { controllers: [] });
  assert.deepEqual(seen, [null, '"v1"', '"v1"']);
});

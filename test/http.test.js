const test = require('node:test');
const assert = require('node:assert/strict');
const { timedFetch } = require('../src/http');

// Answers only when aborted, as fetch does.
const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));

test('timedFetch reads the body and answers like a Response', async () => {
  const res = await timedFetch('https://example.test/a', {}, { fetchImpl: async () => new Response('{"x":1}', { status: 200 }) });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { x: 1 });
});

test('timedFetch gives up on a request that never answers, and logs it', async () => {
  const lines = [];
  await assert.rejects(
    timedFetch('https://example.test/feed?secret=1', {}, { timeoutMs: 20, fetchImpl: hang, log: (s) => lines.push(s) }),
    /Request timed out after 0.02s: https:\/\/example.test\/feed$/,
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Request timed out after 0.02s: https:\/\/example.test\/feed$/);
});

test('timedFetch also covers a body that stops arriving', async () => {
  const lines = [];
  const stalled = async (url, init) => ({ ok: true, status: 200, text: () => hang(url, init) });
  await assert.rejects(timedFetch('https://example.test/b', {}, { timeoutMs: 20, fetchImpl: stalled, log: (s) => lines.push(s) }), /timed out/);
  assert.equal(lines.length, 1);
});

test('timedFetch passes other failures through without logging', async () => {
  const lines = [];
  const fail = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(timedFetch('https://example.test/c', {}, { fetchImpl: fail, log: (s) => lines.push(s) }), /fetch failed/);
  assert.equal(lines.length, 0);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { cidLookup, discordLookup } = require('../src/cidLookup');

const quiet = { error() {} };
const answer = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('cidLookup asks the Worker with the secret and remembers the answer', async () => {
  const calls = [];
  const lookup = cidLookup({
    workerUrl: 'https://larry.example/',
    secret: 's3cret',
    log: quiet,
    fetch: async (url, init) => {
      calls.push([url, init.headers.Authorization, init.body]);
      return answer({ cid: '1234567' });
    },
  });
  assert.equal(await lookup('500000000000000007'), '1234567');
  assert.equal(await lookup('500000000000000007'), '1234567');
  assert.deepEqual(calls, [['https://larry.example/bot/cid', 'Bearer s3cret', '{"discordId":"500000000000000007"}']]);
});

test('cidLookup remembers an unlinked account for ten minutes, then asks again', async () => {
  let clock = 0;
  let calls = 0;
  const lookup = cidLookup({ workerUrl: 'https://larry.example', secret: 's', log: quiet, now: () => clock, fetch: async () => (calls++, answer({ cid: null })) });
  assert.equal(await lookup('1'), null);
  assert.equal(await lookup('1'), null);
  assert.equal(calls, 1);
  clock = 10 * 60_000;
  assert.equal(await lookup('1'), null);
  assert.equal(calls, 2);
});

test('cidLookup rejects, and asks again next time, when the Worker refuses or cannot be reached', async () => {
  let calls = 0;
  const refused = cidLookup({ workerUrl: 'https://larry.example', secret: 's', log: quiet, fetch: async () => (calls++, answer(null, 401)) });
  await assert.rejects(refused('1'), /answered 401/);
  await assert.rejects(refused('1'), /answered 401/);
  assert.equal(calls, 2);
  const down = cidLookup({ workerUrl: 'https://larry.example', secret: 's', log: quiet, fetch: async () => { throw new Error('network down'); } });
  await assert.rejects(down('1'), /network down/);
});

test('cidLookup gives up on a Worker that does not answer in time', async () => {
  const lookup = cidLookup({
    workerUrl: 'https://larry.example',
    secret: 's',
    log: quiet,
    timeoutMs: 20,
    fetch: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
  });
  await assert.rejects(lookup('1'), /no answer within 20 ms/);
});

test('discordLookup asks the Worker for the Discord account of a CID', async () => {
  const calls = [];
  const lookup = discordLookup({
    workerUrl: 'https://larry.example',
    secret: 's',
    log: quiet,
    fetch: async (url, init) => {
      calls.push([url, init.body]);
      return answer({ discordId: '500000000000000007' });
    },
  });
  assert.equal(await lookup('1234567'), '500000000000000007');
  assert.equal(await lookup('1234567'), '500000000000000007');
  assert.deepEqual(calls, [['https://larry.example/bot/cid', '{"cid":"1234567"}']]);
});

test('discordLookup answers null for a CID with no Discord account', async () => {
  const lookup = discordLookup({ workerUrl: 'https://larry.example', secret: 's', log: quiet, fetch: async () => answer({ discordId: null }) });
  assert.equal(await lookup('1234567'), null);
});

test('a found CID is asked for again after an hour', async () => {
  let clock = 0;
  let calls = 0;
  const lookup = cidLookup({ workerUrl: 'https://larry.example', secret: 's', log: quiet, now: () => clock, fetch: async () => (calls++, answer({ cid: '1234567' })) });
  await lookup('1');
  clock = 59 * 60_000;
  await lookup('1');
  assert.equal(calls, 1);
  clock = 61 * 60_000;
  assert.equal(await lookup('1'), '1234567');
  assert.equal(calls, 2);
});

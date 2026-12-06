// Works out the TeamSpeak position groups from vNAS and posts their list to larry's Worker, once: the
// "Position groups" GitHub Action's step, with the same rule and event as the bot's daily run.
// Needs WORKER_URL and BOT_EVENTS_SECRET. Exits 1 if vNAS can't be read or the Worker doesn't take the list.

const { sendPositionGroupList } = require('../src/positionGroupList');

async function main() {
  const { WORKER_URL: workerUrl, BOT_EVENTS_SECRET: secret } = process.env;
  if (!workerUrl || !secret) {
    console.error('WORKER_URL and BOT_EVENTS_SECRET must both be set.');
    return 1;
  }
  const { groups, sent } = await sendPositionGroupList({ workerUrl, secret });
  if (!sent) return 1;
  console.log(`Sent ${groups.tags.length} position groups to the Worker.`);
  return 0;
}

main().then((code) => {
  process.exitCode = code;
});

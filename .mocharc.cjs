const quarantine = require('./scripts/quarantine-mocha.cjs');

// Skip tests that the nightly maintenance bots quarantined as flaky.
const QUARANTINE = '.ss-bot/quarantine.json';
const { count, grep } = quarantine(QUARANTINE);
if (count > 0) console.warn(`Quarantined mocha tests excluded: ${count} (see ${QUARANTINE})`);

module.exports = {
  require: ['ts-node/register'],
  'watch-extensions': 'ts',
  recursive: true,
  reporter: 'spec',
  // Well above the slowest test, low enough that a hung test fails the run.
  timeout: 30000,
  'node-option': ['loader=ts-node/esm'],
  ...(grep && { grep }),
};

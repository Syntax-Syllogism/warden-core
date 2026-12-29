// Runs this mocha suite under node:test, which the nightly ss-maint bots use. `npm test` still runs mocha.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

// Mocha hooks read the test they run for from `this.currentTest`.
const eachHook = (hook) => (fn, options) =>
  hook((context) => fn.call({ currentTest: { title: context.name } }), options);
Object.assign(globalThis, {
  after,
  afterEach: eachHook(afterEach),
  before,
  beforeEach: eachHook(beforeEach),
  describe,
  it,
});
// Commands under test set an exit code. Mocha ignores it, but node:test would fail the file.
after(() => {
  process.exitCode = undefined;
});

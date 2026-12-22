import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';

const require = createRequire(import.meta.url);
const quarantine = require('../../scripts/quarantine-mocha.cjs') as (path: string) => { count: number; grep?: string };

describe('mocha quarantine', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'warden-quarantine-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const load = async (tests: Array<{ adapter: string; name: string }>): Promise<ReturnType<typeof quarantine>> => {
    const path = join(directory, 'quarantine.json');
    await writeFile(path, JSON.stringify({ version: 1, tests }));
    return quarantine(path);
  };

  it('excludes only the mocha entries and counts them', async () => {
    const { count, grep } = await load([
      { adapter: 'mocha', name: 'suite flaky' },
      { adapter: 'node', name: 'suite node only' },
      { adapter: 'vitest', name: 'suite other adapter' },
    ]);
    const pattern = new RegExp(grep as string);

    expect(count).to.equal(1);
    expect(pattern.test('suite flaky')).to.equal(false);
    expect(pattern.test('suite flaky too')).to.equal(true);
    expect(pattern.test('suite node only')).to.equal(true);
    expect(pattern.test('suite other adapter')).to.equal(true);
  });

  it('matches names with regular expression characters literally', async () => {
    const name = 'suite reads (a|b) [1] $x^ *+? {2} a.b \\ done';
    const pattern = new RegExp((await load([{ adapter: 'mocha', name }])).grep as string);

    expect(pattern.test(name)).to.equal(false);
    expect(pattern.test(name.replace('a.b', 'axb'))).to.equal(true);
  });

  it('sets no grep when the list is missing or has no mocha entries', async () => {
    expect(quarantine(join(directory, 'missing.json'))).to.deep.equal({ count: 0, grep: undefined });
    expect(await load([{ adapter: 'node', name: 'suite node only' }])).to.deep.equal({ count: 0, grep: undefined });
  });

  it('keeps a mocha timeout that can detect a hang', () => {
    const config = require('../../.mocharc.cjs') as { timeout: number };

    expect(config.timeout).to.be.within(1, 60000);
  });
});

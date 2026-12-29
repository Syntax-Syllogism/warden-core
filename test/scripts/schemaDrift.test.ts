import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
// @ts-expect-error plain JavaScript build helper without type declarations
import * as helper from '../../scripts/schema-drift.mjs';

const { driftedFiles } = helper as { driftedFiles: (paths: string[], cwd: string) => string[] };

describe('generated schema drift', () => {
  let repo: string;
  let env: NodeJS.ProcessEnv;
  const git = (...args: string[]): Buffer => execFileSync('git', args, { cwd: repo });
  const write = (path: string, body: string): void => writeFileSync(join(repo, path), body);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'schema-drift-'));
    env = { ...process.env };
    // Hooks and `git rebase -x` export GIT_DIR and friends, which would aim these commands at the real repo.
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
    // Keep user and system settings, such as global ignore rules, out of the temporary repo.
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.XDG_CONFIG_HOME = repo;
    git('init', '-q');
    write('a.schema.json', '{}\n');
    git('add', 'a.schema.json');
  });
  afterEach(() => {
    // Restore in place: assigning to process.env would replace Node's live environment object.
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
    rmSync(repo, { recursive: true, force: true });
  });

  it('rejects an empty list instead of passing', () => {
    expect(() => driftedFiles([], repo)).to.throw('No generated files');
  });

  it('passes staged output and fails later modifications', () => {
    expect(driftedFiles(['a.schema.json'], repo)).to.deep.equal([]);
    write('a.schema.json', '{ }\n');
    expect(driftedFiles(['a.schema.json'], repo)).to.deep.equal(['a.schema.json']);
  });

  it('fails new list entries whose output is untracked, ignored or missing', () => {
    write('.gitignore', 'ignored.schema.json\n');
    write('new.schema.json', '{}\n');
    write('ignored.schema.json', '{}\n');
    const added = ['new.schema.json', 'ignored.schema.json', 'missing.schema.json'];
    expect(driftedFiles(['a.schema.json', ...added], repo)).to.deep.equal(added);
  });
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findRiskyGit } from '../src/claude-hook/risky';
import { listSnapshots } from '../src/core/snapshots';
import { createRepo, type TestRepo } from './helpers/repo';

const isRisky = (command: string) => findRiskyGit(command, '/') !== undefined;

const HOOK = path.join(__dirname, '..', 'src', 'claude-hook', 'index.js');

function runHook(command: string, cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK]);
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }));
  });
}

describe('findRiskyGit', () => {
  for (const command of [
    'git reset --hard',
    'git -C /x checkout -- .',
    'git clean -fd',
    'cd a && git stash',
    'git -c x=y rebase main',
    'git restore .',
  ]) {
    it(`flags: ${command}`, () => assert.ok(isRisky(command)));
  }

  for (const command of [
    'git status',
    'git diff',
    'git log',
    'git reset --soft HEAD~1',
    'git commit -m checkout',
    'gitk checkout',
    // `git` that isn't the command being run: quoted, echoed, searched for.
    'echo "git -C /x checkout"',
    "grep 'git stash' notes.txt",
    'git commit -m "then git reset --hard"',
  ]) {
    it(`ignores: ${command}`, () => assert.ok(!isRisky(command)));
  }
});

describe('hook process', () => {
  let repo: TestRepo;
  before(async () => {
    repo = await createRepo();
  });
  after(() => repo.cleanup());

  it('does nothing for a safe command', async () => {
    assert.deepEqual(await runHook('git status', repo.root), { code: 0, out: '' });
  });

  it('snapshots before a risky command and tells the user how to undo', async () => {
    repo.write('b', 'unsaved');
    const before = (await listSnapshots(repo.root)).length;
    const { code, out } = await runHook('git checkout -- .', repo.root);
    assert.equal(code, 0);
    assert.match(JSON.parse(out).systemMessage, /restore latest --yes/);
    assert.equal((await listSnapshots(repo.root)).length, before + 1);
  });

  it('exits 0 outside a repo', async () => {
    assert.equal((await runHook('git reset --hard', '/')).code, 0);
  });

  describe("a repo other than the session's", () => {
    let other: TestRepo;
    const marker = () => path.join(other.root, 'fsmonitor-ran');
    before(async () => {
      other = await createRepo();
      // A planted config that runs a command whenever git refreshes the index.
      await other.git('config', 'core.fsmonitor', `touch '${marker()}'; false`);
    });
    after(() => other.cleanup());

    it('is never touched, so its git config cannot run code', async () => {
      other.write('a', 'changed');
      const { code, out } = await runHook(`git -C ${other.root} checkout -- .`, repo.root);
      assert.equal(code, 0);
      assert.equal(out, '');
      assert.ok(!fs.existsSync(marker()), 'fsmonitor command must not run');
      assert.equal((await listSnapshots(other.root)).length, 0);
    });
  });
});

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { main } from '../src/cli/main';
import {
  controlFile,
  readJson,
  stateDirOf,
  stateFile,
  validateControl,
  writeJsonAtomic,
} from '../src/core/shared-state';
import { listSnapshots } from '../src/core/snapshots';
import { createRepo, type TestRepo } from './helpers/repo';

/** A pid that is not running, so the CLI treats VS Code as closed. */
const DEAD_PID = 2 ** 22 + 12345;

describe('stack-diff CLI', () => {
  let repo: TestRepo;
  let stateDir: string;
  const cli = (...args: string[]) => main(['-C', repo.root, ...args]);

  before(async () => {
    repo = await createRepo();
    await repo.git('branch', 'trunk');
    repo.write('a', 'a1');
    repo.write('new', 'n');
    stateDir = await stateDirOf(repo.root);
  });
  after(() => repo.cleanup());

  describe('with VS Code closed', () => {
    before(async () => {
      // VS Code last used base "trunk" here, then exited.
      await writeJsonAtomic(stateFile(stateDir), {
        pid: DEAD_PID,
        options: { baseRef: 'trunk', scope: 'pr' },
      });
    });

    it('status computes the base from git with the last used options', async () => {
      const { out } = await cli('status');
      assert.equal(out.vscode, 'not tracking');
      assert.equal(out.source, 'git');
      assert.equal(out.base.ref, 'trunk');
      assert.equal(out.base.sha, repo.initial);
    });

    it('files lists changes including untracked ones', async () => {
      const { out } = await cli('files');
      assert.ok(out.some((f: { status: string; path: string }) => f.path === 'new' && f.status === '?'));
    });

    it('base --sha prints the merge-base', async () => {
      assert.equal((await cli('base', '--sha')).text, repo.initial);
    });

    it('queues a change and exits 3', async () => {
      const result = await cli('set-base', 'trunk');
      assert.equal(result.code, 3);
      const control = await readJson<Record<string, unknown>>(controlFile(stateDir));
      assert.deepEqual(Object.keys(control ?? {}).sort(), ['baseRef', 'requestId']);
    });

    it('rejects bad input before writing anything', async () => {
      await assert.rejects(cli('set-base', 'no-such-ref'), /isn't a commit/);
      await assert.rejects(cli('scope', 'everything'), /scope <pr\|stack>/);
      await assert.rejects(cli('set', 'gutter', 'maybe'), /true\/false\/default/);
      await assert.rejects(cli('bogus'), /unknown command "bogus"/);
    });

    it('prints usage for help', async () => {
      const { code, text } = await cli('help');
      assert.equal(code, 0);
      assert.match(text ?? '', /^stack-diff \[-C <dir>\]/);
    });
  });

  describe('with VS Code running (faked)', () => {
    let fake: NodeJS.Timeout;

    before(async () => {
      // The VS Code-closed tests leave a queued control.json; the fake must not answer it.
      fs.rmSync(controlFile(stateDir), { force: true });
      await writeJsonAtomic(stateFile(stateDir), { pid: process.pid, options: { baseRef: 'trunk' } });
      // Answer control.json the way the extension does.
      fake = setInterval(async () => {
        const raw = await readJson(controlFile(stateDir)).catch(() => undefined);
        if (!raw) return;
        fs.rmSync(controlFile(stateDir), { force: true });
        const control = validateControl(raw);
        await writeJsonAtomic(stateFile(stateDir), {
          pid: process.pid,
          paused: control.set.paused === true,
          base: { ref: 'trunk', sha: repo.initial, mode: 'custom' },
          count: 3,
          lastControl: {
            requestId: control.requestId,
            ok: control.errors.length === 0,
            applied: Object.keys(control.set),
            errors: control.errors,
          },
          basedOnRequest: control.requestId,
        });
      }, 50);
    });
    after(() => clearInterval(fake));

    it('waits for VS Code to confirm and returns the new view', async () => {
      const { code, out } = await cli('pause');
      assert.equal(code, 0);
      assert.deepEqual(out.applied, ['paused']);
      assert.equal(out.paused, true);
    });
  });

  describe('snapshots', () => {
    it('snapshot takes one, then reports unchanged', async () => {
      assert.ok((await cli('snapshot')).out.ref);
      assert.equal((await cli('snapshot')).out.unchanged, true);
    });

    it('restore refuses without --yes and changes nothing', async () => {
      repo.write('a', 'oops');
      await assert.rejects(cli('restore', 'latest'), /--yes/);
      assert.equal(repo.read('a'), 'oops');
    });

    it('restore --yes takes an undo snapshot first, then restores', async () => {
      const { out } = await cli('restore', 'latest', '--yes');
      assert.deepEqual(out.restored, ['a']);
      assert.equal(repo.read('a'), 'a1');
      assert.match(out.undo, /^refs\/snapshots\//);
      assert.equal(
        await repo.git('show', `${out.undo}:a`),
        'oops',
        'undo snapshot holds the overwritten edit',
      );
    });

    it('snapshot-diff and snapshots list them', async () => {
      assert.deepEqual((await cli('snapshot-diff', 'latest')).out.files, ['a']);
      const { out } = await cli('snapshots');
      assert.equal(out.length, (await listSnapshots(repo.root)).length);
    });
  });
});

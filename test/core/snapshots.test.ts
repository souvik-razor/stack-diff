import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  findSnapshot,
  listSnapshots,
  restoreSnapshot,
  snapshotDiff,
  takeSnapshot,
} from '../../src/core/snapshots';
import { createRepo, type TestRepo } from '../helpers/repo';

describe('snapshots', () => {
  let repo: TestRepo;
  let statusBefore: string;
  let first: string | undefined;

  before(async () => {
    repo = await createRepo();
    repo.write('a', 'a1');
    repo.write('staged', 's');
    await repo.git('add', 'staged');
    repo.write('new', 'n');
    repo.write('secret.env', 'x');
    statusBefore = await repo.git('status', '--porcelain');
    first = await takeSnapshot(repo.root, 3);
  });
  after(() => repo.cleanup());

  it('takes a snapshot without touching the index, the files or HEAD', async () => {
    assert.ok(first?.startsWith('refs/snapshots/'));
    assert.equal(await repo.git('status', '--porcelain'), statusBefore);
    assert.equal((await repo.git('rev-parse', 'HEAD')).trim(), repo.initial);
  });

  it('includes untracked and staged files, not ignored ones', async () => {
    const files = (await repo.git('ls-tree', '-r', '--name-only', first ?? '')).split('\n').filter(Boolean);
    assert.deepEqual(files.sort(), ['.gitignore', 'a', 'b', 'new', 'staged']);
  });

  it('skips a snapshot when nothing changed', async () => {
    assert.equal(await takeSnapshot(repo.root, 3), undefined);
  });

  it('keeps only the newest `keep` snapshots, newest first', async () => {
    for (let i = 2; i <= 5; i++) {
      repo.write('a', `a${i}`);
      await takeSnapshot(repo.root, 3);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const snaps = await listSnapshots(repo.root);
    assert.equal(snaps.length, 3);
    assert.equal(await repo.git('show', `${snaps[0]?.commit}:a`), 'a5');
    assert.match(snaps[0]?.takenAt ?? '', /^\d{4}-\d\d-\d\dT/);
    assert.equal(snaps[0]?.name, snaps[0]?.ref.split('/').pop());
  });

  it('restores everything after reset --hard and clean, including untracked files', async () => {
    const [latest] = await listSnapshots(repo.root);
    assert.ok(latest);
    await repo.git('reset', '-q', '--hard');
    await repo.git('clean', '-qfd');
    assert.ok(!repo.exists('new'));

    await restoreSnapshot(repo.root, latest.commit);
    assert.equal(repo.read('a'), 'a5');
    assert.equal(repo.read('new'), 'n');
    assert.equal(repo.read('staged'), 's');
    assert.deepEqual(await snapshotDiff(repo.root, latest.commit), []);
  });

  it('snapshotDiff sees changes to untracked files', async () => {
    const [latest] = await listSnapshots(repo.root);
    repo.write('new', 'changed');
    assert.deepEqual(await snapshotDiff(repo.root, latest?.commit ?? ''), ['new']);
  });

  it("never runs the repo's fsmonitor command", async () => {
    const marker = `${repo.root}.fsmonitor-ran`;
    await repo.git('config', 'core.fsmonitor', `touch '${marker}'; false`);
    try {
      repo.write('a', 'fsmonitor-check');
      assert.ok(await takeSnapshot(repo.root, 3));
      assert.ok(!fs.existsSync(marker), 'fsmonitor command must not run');
    } finally {
      await repo.git('config', '--unset', 'core.fsmonitor');
    }
  });

  it('works without a git identity (fresh machines, CI)', async () => {
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    await repo.git('config', 'user.useConfigOnly', 'true');
    try {
      repo.write('a', 'no-identity');
      assert.ok(await takeSnapshot(repo.root, 3));
    } finally {
      await repo.git('config', '--unset', 'user.useConfigOnly');
      for (const [key, value] of [
        ['GIT_CONFIG_GLOBAL', saved.global],
        ['GIT_CONFIG_NOSYSTEM', saved.system],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('findSnapshot resolves latest, names and commit prefixes', async () => {
    const [latest] = await listSnapshots(repo.root);
    assert.ok(latest);
    assert.equal((await findSnapshot(repo.root, 'latest')).commit, latest.commit);
    assert.equal((await findSnapshot(repo.root, latest.name)).commit, latest.commit);
    assert.equal((await findSnapshot(repo.root, latest.commit.slice(0, 8))).commit, latest.commit);
    await assert.rejects(findSnapshot(repo.root, 'nope'), /no snapshot "nope"/);
  });
});

describe('snapshots and racy git', () => {
  it('records a same-size edit made in the same tick as the last index write', async () => {
    const repo = await createRepo();
    try {
      // Pin every timestamp to one instant T so the index entry for `racy`
      // is racily clean: file mtime == entry mtime == index mtime. Only git's
      // racy-git check (entry mtime >= index mtime) makes it re-hash the file.
      const tick = new Date('2020-01-01T00:00:00Z');
      const file = path.join(repo.root, 'racy');
      await repo.git('config', 'core.trustctime', 'false');
      repo.write('racy', 'old');
      fs.utimesSync(file, tick, tick);
      await repo.git('add', 'racy');
      repo.write('racy', 'new');
      fs.utimesSync(file, tick, tick);
      const index = path.resolve(repo.root, (await repo.git('rev-parse', '--git-path', 'index')).trim());
      fs.utimesSync(index, tick, tick);
      const ref = await takeSnapshot(repo.root, 3);
      assert.equal(await repo.git('show', `${ref}:racy`), 'new');
    } finally {
      repo.cleanup();
    }
  });
});

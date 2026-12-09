import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { changesSince, parseNameStatus } from '../../src/core/changes';
import { relInside } from '../../src/core/paths';
import { createRepo, type TestRepo } from '../helpers/repo';

describe('parseNameStatus', () => {
  it('reads NUL-separated status/path pairs', () => {
    assert.deepEqual(parseNameStatus('M\0a.go\0A\0dir/b c.go\0D\0x\0'), [
      { status: 'M', path: 'a.go' },
      { status: 'A', path: 'dir/b c.go' },
      { status: 'D', path: 'x' },
    ]);
  });

  it('handles empty output', () => {
    assert.deepEqual(parseNameStatus(''), []);
  });
});

describe('relInside', () => {
  it('returns a forward-slash path inside the root', () => {
    assert.equal(relInside('/r', '/r/a/b.go'), 'a/b.go');
  });

  it('rejects the root itself and paths outside it', () => {
    assert.equal(relInside('/r', '/r'), undefined);
    assert.equal(relInside('/r', '/other/b.go'), undefined);
    assert.equal(relInside('/r', '/r2/b.go'), undefined);
  });
});

describe('changesSince', () => {
  let repo: TestRepo;
  before(async () => {
    repo = await createRepo();
  });
  after(() => repo.cleanup());

  it('lists modified, added, deleted and untracked files, but not ignored ones', async () => {
    repo.write('a', 'a1');
    await repo.git('rm', '-q', 'b');
    repo.write('added', 'x');
    await repo.git('add', 'added');
    repo.write('untracked', 'u');
    repo.write('secret.env', 's');

    const changes = await changesSince(repo.root, repo.initial);
    assert.deepEqual(
      changes.sort((x, y) => x.path.localeCompare(y.path)),
      [
        { status: 'M', path: 'a' },
        { status: 'A', path: 'added' },
        { status: 'D', path: 'b' },
        { status: '?', path: 'untracked' },
      ],
    );
  });
});

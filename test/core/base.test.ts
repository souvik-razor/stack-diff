import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { baseMode, stackCommits, verifyRef, walkStack } from '../../src/core/base';
import { createRepo, type TestRepo } from '../helpers/repo';

describe('walkStack', () => {
  // PR 2 (part-2 -> part-1), PR 1 (part-1 -> main); main has no PR.
  const bases: Record<string, string> = { 'part-1': 'main', a: 'b', b: 'a' };
  const lookup = async (branch: string) => bases[branch];

  it('follows base branches down to the trunk', async () => {
    assert.deepEqual(await walkStack('part-1', lookup), ['part-1', 'main']);
  });

  it('stops at a branch without a PR', async () => {
    assert.deepEqual(await walkStack('main', lookup), ['main']);
  });

  it('stops on a cycle', async () => {
    assert.deepEqual(await walkStack('a', lookup), ['a', 'b']);
  });
});

describe('baseMode', () => {
  it('is custom whenever a base is set, else the scope', () => {
    assert.equal(baseMode('origin/main', 'stack'), 'custom');
    assert.equal(baseMode('', 'stack'), 'stack');
    assert.equal(baseMode('', 'pr'), 'pr');
  });
});

describe('with a repo', () => {
  let repo: TestRepo;
  before(async () => {
    repo = await createRepo();
  });
  after(() => repo.cleanup());

  it('verifyRef accepts commits and refuses everything else', async () => {
    assert.equal(await verifyRef(repo.root, 'HEAD'), true);
    assert.equal(await verifyRef(repo.root, 'no-such-branch'), false);
    assert.equal(await verifyRef(repo.root, '--output=/tmp/x'), false, 'option-looking ref refused');
    assert.equal(await verifyRef(repo.root, ''), false);
  });

  it('stackCommits lists commits since the trunk, newest first', async () => {
    await repo.git('branch', 'trunk');
    repo.write('a', 'a1');
    await repo.commit('one');
    repo.write('b', 'b1');
    await repo.commit('two\twith tab');

    const { from, commits } = await stackCommits(repo.root, 'trunk');
    assert.equal(from, repo.initial);
    assert.deepEqual(
      commits.map((c) => c.subject),
      ['two\twith tab', 'one'],
    );
    assert.equal(commits[0]?.sha.length, 40);
  });
});

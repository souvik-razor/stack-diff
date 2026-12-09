const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  git, parseNameStatus, relInside, walkStack, snapshot, listSnapshots, snapshotDiff, verifyRef,
  validateControl, stateDirOf, readJson, writeJsonAtomic, stackCommits,
} = require('./lib');
const { main } = require('./cli');

assert.deepStrictEqual(parseNameStatus('M\0a.go\0A\0dir/b c.go\0D\0x\0'), [
  { status: 'M', rel: 'a.go' },
  { status: 'A', rel: 'dir/b c.go' },
  { status: 'D', rel: 'x' },
]);
assert.deepStrictEqual(parseNameStatus(''), []);

assert.strictEqual(relInside('/r', '/r/a/b.go'), 'a/b.go');
assert.strictEqual(relInside('/r', '/r'), undefined);
assert.strictEqual(relInside('/r', '/other/b.go'), undefined);
assert.strictEqual(relInside('/r', '/r2/b.go'), undefined);

(async () => {
  // walkStack: PR 2 (part-2 -> part-1), PR 1 (part-1 -> main), main has no PR.
  const bases = { 'part-1': 'main', a: 'b', b: 'a' };
  const lookup = async (b) => bases[b];
  assert.deepStrictEqual(await walkStack('part-1', lookup), ['part-1', 'main']);
  assert.deepStrictEqual(await walkStack('main', lookup), ['main']);
  assert.deepStrictEqual(await walkStack('a', lookup), ['a', 'b']); // cycle terminates

  // Snapshots, in a throwaway repo.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stack-diff-test-')));
  const w = (f, s) => fs.writeFileSync(path.join(root, f), s);
  const r = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  try {
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    await git(root, ['init', '-q']);
    w('.gitignore', 'secret.env\n'); w('a', 'a0'); w('b', 'b0');
    await git(root, ['add', '-A']);
    await git(root, [...id, 'commit', '-qm', 'init', '--no-verify']);
    const head = (await git(root, ['rev-parse', 'HEAD'])).trim();

    w('a', 'a1'); w('staged', 's'); await git(root, ['add', 'staged']);
    w('new', 'n'); w('secret.env', 'x');
    const statusBefore = await git(root, ['status', '--porcelain']);

    const ref1 = await snapshot(root, 3);
    assert.ok(ref1, 'first snapshot taken');
    assert.strictEqual(await git(root, ['status', '--porcelain']), statusBefore, 'real index/worktree untouched');
    assert.strictEqual((await git(root, ['rev-parse', 'HEAD'])).trim(), head, 'HEAD untouched');
    const files = (await git(root, ['ls-tree', '-r', '--name-only', ref1])).split('\n').filter(Boolean);
    assert.deepStrictEqual(files.sort(), ['.gitignore', 'a', 'b', 'new', 'staged'], 'untracked in, ignored out');

    assert.strictEqual(await snapshot(root, 3), undefined, 'unchanged tree is skipped');

    for (let i = 2; i <= 5; i++) { w('a', `a${i}`); await snapshot(root, 3); await new Promise((s) => setTimeout(s, 5)); }
    const snaps = await listSnapshots(root);
    assert.strictEqual(snaps.length, 3, 'pruned to keep');
    assert.strictEqual(await git(root, ['show', `${snaps[0].commit}:a`]), 'a5', 'newest first');

    // Disaster + the restore the extension runs.
    await git(root, ['reset', '-q', '--hard']); await git(root, ['clean', '-qfd']);
    assert.ok(!fs.existsSync(path.join(root, 'new')));
    await git(root, ['restore', `--source=${snaps[0].commit}`, '--worktree', '--', '.']);
    assert.strictEqual(r('a'), 'a5');
    assert.strictEqual(r('new'), 'n', 'untracked file restored');
    assert.strictEqual(r('staged'), 's');
    assert.deepStrictEqual(await snapshotDiff(root, snaps[0].commit), [], 'worktree matches snapshot');
    w('new', 'changed');
    assert.deepStrictEqual(await snapshotDiff(root, snaps[0].commit), ['new'], 'untracked change detected');

    assert.strictEqual(await verifyRef(root, 'HEAD'), true);
    assert.strictEqual(await verifyRef(root, 'no-such-branch'), false);
    assert.strictEqual(await verifyRef(root, '--output=/tmp/x'), false, 'option-looking ref refused');
    assert.strictEqual(await verifyRef(root, ''), false);

    // --- control.json validation ---
    const vc = validateControl({ baseRef: 'origin/main', scope: 'stack', gutter: null, action: 'refresh', requestId: 'r1' });
    assert.deepStrictEqual([vc.set, vc.unset, vc.action, vc.requestId, vc.errors],
      [{ baseRef: 'origin/main', scope: 'stack' }, ['gutter'], 'refresh', 'r1', []]);
    assert.strictEqual(validateControl({ scope: 'all' }).errors.length, 1);
    assert.strictEqual(validateControl({ paused: 'yes' }).errors.length, 1);
    assert.strictEqual(validateControl({ evil: 1 }).errors.length, 1);
    assert.strictEqual(validateControl({ action: 'rm' }).errors.length, 1);
    assert.strictEqual(validateControl([]).errors.length, 1);

    // --- CLI ---
    const cli = (...a) => main(['-C', root, ...a]);
    const stateDir = await stateDirOf(root);
    await git(root, ['branch', 'trunk', head]);
    // VS Code not running (dead pid), last used base "trunk": computed from git.
    await writeJsonAtomic(path.join(stateDir, 'state.json'), { pid: 2 ** 22 + 12345, options: { baseRef: 'trunk', scope: 'pr' } });
    const st = await cli('status');
    assert.strictEqual(st.out.vscode, 'not tracking');
    assert.strictEqual(st.out.source, 'git');
    assert.strictEqual(st.out.base.ref, 'trunk');
    assert.strictEqual(st.out.base.sha, head);
    assert.ok((await cli('files')).out.some((f) => f.path === 'new' && f.status === '?'));
    assert.strictEqual((await cli('base', '--sha')).text, head);

    const q = await cli('set-base', 'trunk');
    assert.strictEqual(q.code, 3, 'queued when VS Code is not tracking');
    assert.deepStrictEqual(Object.keys(await readJson(path.join(stateDir, 'control.json'))).sort(), ['baseRef', 'requestId']);
    await assert.rejects(cli('set-base', 'no-such-ref'), /isn't a commit/);
    await assert.rejects(cli('scope', 'everything'), /scope <pr\|stack>/);
    await assert.rejects(cli('set', 'gutter', 'maybe'), /true\/false\/default/);

    // Live VS Code, faked: ack control.json the way the extension does.
    await writeJsonAtomic(path.join(stateDir, 'state.json'), { pid: process.pid, head, options: { baseRef: 'trunk' } });
    const fake = setInterval(async () => {
      const c = await readJson(path.join(stateDir, 'control.json')).catch(() => undefined);
      if (!c) return;
      fs.rmSync(path.join(stateDir, 'control.json'), { force: true });
      const v = validateControl(c);
      await writeJsonAtomic(path.join(stateDir, 'state.json'), {
        pid: process.pid, head, paused: v.set.paused === true, base: { ref: 'trunk', sha: head, mode: 'custom' }, count: 3,
        lastControl: { requestId: v.requestId, ok: !v.errors.length, applied: Object.keys(v.set), errors: v.errors },
        basedOnRequest: v.requestId,
      });
    }, 50);
    try {
      const p = await cli('pause');
      assert.strictEqual(p.code, 0);
      assert.deepStrictEqual(p.out.applied, ['paused']);
      assert.strictEqual(p.out.paused, true);
    } finally {
      clearInterval(fake);
    }

    // Snapshots through the CLI.
    const s1 = await cli('snapshot');
    assert.ok(s1.out.ref);
    assert.strictEqual((await cli('snapshot')).out.unchanged, true);
    w('a', 'oops');
    await assert.rejects(cli('restore', 'latest'), /--yes/, 'restore needs --yes');
    assert.strictEqual(r('a'), 'oops', 'nothing restored without --yes');
    const rs = await cli('restore', 'latest', '--yes');
    assert.deepStrictEqual(rs.out.restored, ['a']);
    assert.strictEqual(r('a'), 'a5');
    assert.ok(rs.out.undo.includes('refs/snapshots/'), 'undo point taken before restore');
    assert.strictEqual(await git(root, ['show', `${rs.out.undo}:a`]), 'oops', 'undo point holds the overwritten edit');
    assert.deepStrictEqual((await cli('snapshot-diff', 'latest')).out.files, ['a']);

    // Commits since trunk, newest first.
    await git(root, ['add', '-A']);
    await git(root, [...id, 'commit', '-qm', 'one', '--no-verify']);
    w('b', 'b1');
    await git(root, [...id, 'commit', '-qam', 'two\twith tab', '--no-verify']);
    const sc = await stackCommits(root, 'trunk');
    assert.strictEqual(sc.from, head);
    assert.deepStrictEqual(sc.commits.map((c) => c.subject), ['two\twith tab', 'one']);

    // Claude Code hook: snapshot before risky git commands only.
    const { RISKY } = require('./claude/hooks/snapshot-before-git');
    for (const c of ['git reset --hard', 'git -C /x checkout -- .', 'git clean -fd', 'cd a && git stash', 'git -c x=y rebase main', 'git restore .'])
      assert.ok(RISKY.test(c), `risky: ${c}`);
    for (const c of ['git status', 'git diff', 'git log', 'git reset --soft HEAD~1', 'git commit -m checkout', 'gitk checkout'])
      assert.ok(!RISKY.test(c), `not risky: ${c}`);
    const hook = (command, cwd) => new Promise((resolve) => {
      const p = require('child_process').spawn(process.execPath, [path.join(__dirname, 'claude/hooks/snapshot-before-git.js')]);
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('close', (code) => resolve({ code, out }));
      p.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }));
    });
    const before = (await listSnapshots(root)).length;
    assert.deepStrictEqual(await hook('git status', root), { code: 0, out: '' }, 'safe command: no snapshot');
    w('b', 'b2-unsaved');
    const hr = await hook('git checkout -- .', root);
    assert.strictEqual(hr.code, 0);
    assert.match(JSON.parse(hr.out).systemMessage, /restore latest --yes/);
    assert.strictEqual((await listSnapshots(root)).length, before + 1, 'risky command: snapshot taken');
    assert.strictEqual((await hook('git reset --hard', '/')).code, 0, 'not a repo: still exits 0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('ok');
})().catch((e) => { console.error(e); process.exit(1); });

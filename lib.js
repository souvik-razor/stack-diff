// Pure helpers, no vscode import, so test.js can run them under plain node.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function run(cmd, cwd, args, env) {
  return new Promise((resolve, reject) =>
    cp.execFile(cmd, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      err ? reject(err) : resolve(out)));
}

const git = (cwd, args, env) => run('git', cwd, args, env);

// Base branch of the PR whose head is `branch` (current branch when omitted).
// openOnly: ignore merged/closed PRs, so an old PR from a long-lived branch
// (e.g. develop -> master years ago) can't drag the stack walk too far.
async function prBase(root, branch, openOnly) {
  const args = ['pr', 'view', ...(branch ? [branch] : []), '--json', 'baseRefName,state', '-q', '.state + " " + .baseRefName'];
  try {
    const [state, base] = (await run('gh', root, args)).trim().split(' ');
    if (!base || (openOnly && state !== 'OPEN')) return undefined;
    return base;
  } catch {
    return undefined; // no gh, not logged in, or no PR for this branch
  }
}

// Stacked PRs: while the base branch is itself some PR's head, step down
// to that PR's base. Stops at the trunk (a branch with no PR) or a cycle.
// Returns the chain, nearest base first: ['feat/part-1', 'main'].
async function walkStack(base, lookup) {
  const chain = [base];
  for (let next; (next = await lookup(chain[chain.length - 1])) && !chain.includes(next);) chain.push(next);
  return chain;
}

// Bases of the current branch's PR stack, nearest first; [] without a PR.
async function stackChain(root) {
  const first = await prBase(root);
  return first ? walkStack(first, (b) => prBase(root, b, true)) : [];
}

// Base ref to diff against: the configured one, else the open PR's base (gh;
// scope "stack" follows stacked PRs down to the trunk), else origin/HEAD,
// else origin/master.
async function resolveBaseRef(root, configured, scope) {
  if (configured) return configured;
  const chain = scope === 'stack' ? await stackChain(root) : [await prBase(root)].filter(Boolean);
  if (chain.length) return `origin/${chain[chain.length - 1]}`;
  try {
    return (await git(root, ['rev-parse', '--abbrev-ref', 'origin/HEAD'])).trim();
  } catch {
    return 'origin/master';
  }
}

// Remote branches, most recently committed first (for the base picker).
async function remoteBranches(root, count = 50) {
  const out = await git(root, ['for-each-ref', '--sort=-committerdate', `--count=${count}`,
    '--format=%(refname:short)', 'refs/remotes']);
  return out.split('\n').filter((r) => r && !r.endsWith('/HEAD') && r.includes('/'));
}

// Commits on this branch since it left `trunkRef`, newest first, capped.
// For the base picker: choosing one shows everything after it.
async function stackCommits(root, trunkRef, max = 200) {
  const from = (await git(root, ['merge-base', 'HEAD', trunkRef])).trim();
  const out = await git(root, ['log', '--first-parent', `--max-count=${max}`,
    '--format=%H%x09%h%x09%cr%x09%s', `${from}..HEAD`]);
  const commits = out.split('\n').filter(Boolean).map((line) => {
    const [sha, short, when, ...subject] = line.split('\t');
    return { sha, short, when, subject: subject.join('\t') };
  });
  return { from, commits };
}

// True when `ref` names a commit here. Refuses option-looking input.
async function verifyRef(root, ref) {
  if (!ref || ref.startsWith('-')) return false;
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

// `git diff --name-status -z --no-renames` output: "M\0path\0A\0path\0..."
function parseNameStatus(out) {
  const parts = out.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) entries.push({ status: parts[i], rel: parts[i + 1] });
  return entries;
}

// Repo-relative path with forward slashes, or undefined when outside root.
function relInside(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

// --- Snapshots ---------------------------------------------------------------
// A snapshot is a commit of the whole working tree (tracked + untracked,
// minus .gitignore'd) parented on HEAD, kept under refs/snapshots/<ns>/.
// Built through a throwaway index, so the real index, HEAD and files are
// never touched. Refs are shared by every worktree of a repo, hence a
// per-worktree namespace.

const snapNs = (root) => 'refs/snapshots/' + crypto.createHash('sha1').update(root).digest('hex').slice(0, 8);

// Newest first: [{ ref, commit, tree, subject }]
async function listSnapshots(root) {
  const out = await git(root, ['for-each-ref', '--sort=-refname',
    '--format=%(refname)%09%(objectname)%09%(tree)%09%(contents:subject)', snapNs(root) + '/']);
  return out.split('\n').filter(Boolean).map((line) => {
    const [ref, commit, tree, subject] = line.split('\t');
    return { ref, commit, tree, subject };
  });
}

// Tree object of the working tree as it is now (tracked + untracked, minus
// ignored), via a throwaway copy of the index.
async function worktreeTree(root) {
  const tmp = path.join(os.tmpdir(), `stack-diff-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmp };
  try {
    const index = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim());
    // Start from the real index so `add -A` only re-hashes changed files.
    await fs.promises.copyFile(index, tmp).catch(() => {});
    await git(root, ['add', '-A'], env);
    return (await git(root, ['write-tree'], env)).trim();
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

// Returns the new ref, or undefined when nothing changed since the last one.
async function snapshot(root, keep) {
  const tree = await worktreeTree(root);
  const existing = await listSnapshots(root);
  if (existing[0]?.tree === tree) return undefined;

  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const now = new Date();
  const commit = (await git(root, ['commit-tree', tree, '-p', head, '-m', `snapshot ${now.toISOString()}`])).trim();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '');
  const ref = `${snapNs(root)}/${stamp}`;
  await git(root, ['update-ref', ref, commit]);
  for (const old of existing.slice(Math.max(keep - 1, 0))) await git(root, ['update-ref', '-d', old.ref]);
  return ref;
}

// Paths that differ between a snapshot and the working tree now. Plain
// `git diff <commit>` would miss untracked files, so diff two full trees.
async function snapshotDiff(root, commit) {
  const now = await worktreeTree(root);
  const out = await git(root, ['diff', '--name-only', '-z', '--no-renames', commit, now]);
  return out.split('\0').filter(Boolean);
}

// --- Shared state for agents -------------------------------------------------
// <git-dir>/stack-diff/state.json   written by the extension: what it shows
// <git-dir>/stack-diff/control.json written by agents/CLI: what to change
// The git dir is per worktree and never shows in `git status`.

async function stateDirOf(root) {
  const gitDir = (await git(root, ['rev-parse', '--absolute-git-dir'])).trim();
  return path.join(gitDir, 'stack-diff');
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
}

// Readers never see a half-written file.
async function writeJsonAtomic(file, obj) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(obj, null, 2) + '\n');
  await fs.promises.rename(tmp, file);
}

// What control.json may set. null as a value = back to the user's setting.
const CONTROL_KEYS = {
  baseRef: 'string',
  scope: ['pr', 'stack'],
  paused: 'boolean',
  gutter: 'boolean',
  explorerDecorations: 'boolean',
  'snapshot.enabled': 'boolean',
};
const CONTROL_ACTIONS = ['refresh', 'snapshot'];

// -> { set: {k: v}, unset: [k], action, requestId, errors: [] }
function validateControl(raw) {
  const out = { set: {}, unset: [], action: undefined, requestId: undefined, errors: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    out.errors.push('control must be a JSON object');
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'requestId') { out.requestId = String(v); continue; }
    if (k === 'action') {
      if (CONTROL_ACTIONS.includes(v)) out.action = v;
      else out.errors.push(`action must be one of ${CONTROL_ACTIONS.join(', ')}`);
      continue;
    }
    const type = CONTROL_KEYS[k];
    if (!type) { out.errors.push(`unknown key "${k}"`); continue; }
    if (v === null) { out.unset.push(k); continue; }
    const ok = Array.isArray(type) ? type.includes(v) : typeof v === type;
    if (!ok) out.errors.push(`${k} must be ${Array.isArray(type) ? type.join(' or ') : `a ${type}`} (or null)`);
    else out.set[k] = v;
  }
  return out;
}

module.exports = {
  git, resolveBaseRef, walkStack, stackChain, remoteBranches, verifyRef, stackCommits,
  parseNameStatus, relInside, snapshot, listSnapshots, snapshotDiff,
  stateDirOf, readJson, writeJsonAtomic, validateControl, CONTROL_KEYS,
};

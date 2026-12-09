#!/usr/bin/env node
// stack-diff: read and drive the Stack Diff VS Code extension from a
// terminal or an agent. Talks to it through <git-dir>/stack-diff/
// (state.json in, control.json out). Snapshot commands use git directly and
// work with VS Code closed.
const crypto = require('crypto');
const path = require('path');
const lib = require('./lib');

const { git } = lib;

const USAGE = `stack-diff [-C <dir>] <command> [--json]

Read (what VS Code shows; computed from git when VS Code isn't tracking the repo)
  status                      base, mode, changed-file count, options, latest snapshot
  files                       changed files vs the base: "<status>\\t<path>" (? = untracked)
  base [--sha]                base ref, or with --sha the merge-base commit to diff against

Change VS Code live (waits up to 10 s for it to confirm)
  set-base <ref|auto>         compare against <ref>; auto = follow the PR via gh
  scope <pr|stack>            this PR only, or the whole PR stack
  pause | resume              turn the extension off/on for this repo
  set <key> <value|default>   gutter, explorerDecorations, snapshot.enabled (true/false)
  refresh                     re-check the PR base on GitHub

Snapshots (git only)
  snapshot                    snapshot the working tree now
  snapshots                   list snapshots, newest first
  snapshot-diff <snap>        files that differ between <snap> and the working tree
  restore <snap> --yes        overwrite the working tree with <snap> (snapshots the
                              current state first; staged changes and HEAD untouched)
  <snap> = latest | a name from "snapshots" | a commit

Options
  -C <dir>    repo to act on (default: current directory)
  --json      machine-readable output
  --no-wait   don't wait for VS Code to confirm a change

Exit codes: 0 ok, 1 error, 3 queued (VS Code not tracking this repo; applied when it does)`;

function parseArgs(argv) {
  const opts = { dir: process.cwd(), json: false, yes: false, sha: false, wait: true };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--sha') opts.sha = true;
    else if (a === '--no-wait') opts.wait = false;
    else if (a === '-C') opts.dir = argv[++i];
    else if (a === '-h' || a === '--help') pos.unshift('help');
    else pos.push(a);
  }
  return { opts, pos };
}

class CliError extends Error {}
const fail = (msg) => { throw new CliError(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

async function context(dir) {
  const root = (await git(dir, ['rev-parse', '--show-toplevel']).catch(() => fail(`not a git repo: ${dir}`))).trim();
  const stateDir = await lib.stateDirOf(root);
  const state = await lib.readJson(path.join(stateDir, 'state.json')).catch(() => undefined);
  const head = (await git(root, ['rev-parse', 'HEAD']).catch(() => '')).trim();
  const live = !!state && alive(state.pid);
  return { root, stateDir, state, head, live };
}

// Base + changed files. VS Code's own view when it's tracking the repo and
// current (same HEAD); otherwise the same computation from git, with the
// options VS Code last used for this repo.
async function view(ctx) {
  const s = ctx.state;
  if (ctx.live && s && !s.paused && s.base && s.head === ctx.head) {
    return { source: 'vscode', base: s.base, count: s.count, files: s.files };
  }
  const o = s?.options ?? {};
  const ref = await lib.resolveBaseRef(ctx.root, o.baseRef || '', o.scope || 'pr');
  const sha = (await git(ctx.root, ['merge-base', 'HEAD', ref]).catch(() => fail(`no merge-base with ${ref} (fetch it first?)`))).trim();
  const [diff, untracked] = await Promise.all([
    git(ctx.root, ['diff', '--name-status', '-z', '--no-renames', sha]),
    git(ctx.root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const files = lib.parseNameStatus(diff).map(({ status, rel }) => ({ status, path: rel }))
    .concat(untracked.split('\0').filter(Boolean).map((p) => ({ status: '?', path: p })));
  return { source: 'git', base: { ref, sha, mode: o.baseRef ? 'custom' : o.scope === 'stack' ? 'stack' : 'pr' }, count: files.length, files };
}

// Write control.json, then wait until VS Code acks it (lastControl) and has
// published a view computed after it (basedOnRequest).
async function control(ctx, opts, body) {
  const requestId = crypto.randomUUID();
  await lib.writeJsonAtomic(path.join(ctx.stateDir, 'control.json'), { ...body, requestId });
  if (!ctx.live) {
    return { code: 3, out: { queued: true, requestId, message: "VS Code isn't tracking this repo right now. It applies this when it next opens the repo." } };
  }
  if (!opts.wait) return { code: 0, out: { queued: true, requestId } };

  const file = path.join(ctx.stateDir, 'state.json');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await sleep(150);
    const s = await lib.readJson(file).catch(() => undefined);
    const ack = s?.lastControl?.requestId === requestId ? s.lastControl : undefined;
    if (ack && !ack.ok) fail(`VS Code rejected the change: ${ack.errors.join('; ')}`);
    if (ack && s.basedOnRequest === requestId) {
      return { code: 0, out: { applied: ack.applied, action: ack.action, warnings: ack.errors, ...summary({ ...ctx, state: s }) } };
    }
  }
  return { code: 3, out: { queued: true, requestId, message: 'VS Code did not confirm within 10 s; it may still apply it.' } };
}

function summary(ctx) {
  const s = ctx.state;
  return {
    paused: !!s?.paused,
    base: s?.base ?? null,
    count: s?.count ?? null,
    error: s?.error ?? null,
    options: s?.options ?? null,
    latestSnapshot: s?.latestSnapshot ?? null,
  };
}

async function resolveSnap(root, name) {
  if (!name) fail('which snapshot? (latest, a name from "snapshots", or a commit)');
  const snaps = await lib.listSnapshots(root);
  if (name === 'latest') return snaps[0] ?? fail('no snapshots yet');
  const hit = snaps.find((s) => s.ref === name || s.ref.endsWith('/' + name) || s.commit.startsWith(name));
  if (hit) return hit;
  if (await lib.verifyRef(root, name)) return { ref: name, commit: (await git(root, ['rev-parse', `${name}^{commit}`])).trim() };
  fail(`no snapshot "${name}"`);
}

const toBool = (v) => {
  if (v === 'default') return null;
  if (['true', 'on', '1', 'yes'].includes(v)) return true;
  if (['false', 'off', '0', 'no'].includes(v)) return false;
  fail(`expected true/false/default, got "${v}"`);
};

async function main(argv) {
  const { opts, pos } = parseArgs(argv);
  const [cmd, ...args] = pos;
  if (!cmd || cmd === 'help') return { code: 0, text: USAGE };
  const ctx = await context(opts.dir);

  switch (cmd) {
    case 'status': {
      const v = await view(ctx);
      const out = {
        root: ctx.root,
        vscode: ctx.live ? (ctx.state.paused ? 'paused' : 'tracking') : 'not tracking',
        source: v.source,
        ...summary(ctx),
        base: v.base,
        count: v.count,
      };
      const o = out.options;
      const text = [
        `repo     ${out.root}`,
        `vscode   ${out.vscode}${v.source === 'git' ? ' (base computed from git)' : ''}`,
        `base     ${v.base.ref} @ ${v.base.sha.slice(0, 7)} (${v.base.mode})`,
        `changed  ${v.count} file(s)`,
        o ? `options  gutter=${o.gutter} badges=${o.explorerDecorations} snapshots=${o['snapshot.enabled']}${o.setHere?.length ? ` (set here: ${o.setHere.join(', ')})` : ''}` : null,
        out.latestSnapshot ? `snapshot ${out.latestSnapshot.ref.split('/').pop()} (${out.latestSnapshot.commit.slice(0, 7)})` : 'snapshot none',
        out.error ? `error    ${out.error}` : null,
      ].filter(Boolean).join('\n');
      return { code: 0, out, text };
    }
    case 'files': {
      const v = await view(ctx);
      return { code: 0, out: v.files, text: v.files.map((f) => `${f.status}\t${f.path}`).join('\n') };
    }
    case 'base': {
      const v = await view(ctx);
      return { code: 0, out: v.base, text: opts.sha ? v.base.sha : v.base.ref };
    }
    case 'set-base': {
      const ref = args[0] ?? fail('set-base <ref|auto>');
      if (ref !== 'auto' && !(await lib.verifyRef(ctx.root, ref))) fail(`"${ref}" isn't a commit in this repo (fetch it first?)`);
      return control(ctx, opts, { baseRef: ref === 'auto' ? null : ref });
    }
    case 'scope': {
      const s = args[0];
      if (!['pr', 'stack'].includes(s)) fail('scope <pr|stack>');
      return control(ctx, opts, { scope: s });
    }
    case 'pause': return control(ctx, opts, { paused: true });
    case 'resume': return control(ctx, opts, { paused: null });
    case 'set': {
      const [key, value] = args;
      if (!['gutter', 'explorerDecorations', 'snapshot.enabled'].includes(key)) fail('set <gutter|explorerDecorations|snapshot.enabled> <true|false|default>');
      return control(ctx, opts, { [key]: toBool(value) });
    }
    case 'refresh': return control(ctx, opts, { action: 'refresh' });

    case 'snapshot': {
      const keep = ctx.state?.options?.['snapshot.keep'] ?? 50;
      const ref = await lib.snapshot(ctx.root, keep);
      return { code: 0, out: { ref: ref ?? null, unchanged: !ref }, text: ref ?? 'nothing changed since the last snapshot' };
    }
    case 'snapshots': {
      const snaps = await lib.listSnapshots(ctx.root);
      return {
        code: 0,
        out: snaps.map((s) => ({ name: s.ref.split('/').pop(), ref: s.ref, commit: s.commit, at: s.subject.replace('snapshot ', '') })),
        text: snaps.map((s) => `${s.ref.split('/').pop()}\t${s.commit.slice(0, 7)}\t${s.subject.replace('snapshot ', '')}`).join('\n') || 'no snapshots',
      };
    }
    case 'snapshot-diff': {
      const snap = await resolveSnap(ctx.root, args[0]);
      const files = await lib.snapshotDiff(ctx.root, snap.commit);
      return { code: 0, out: { snapshot: snap.ref, files }, text: files.join('\n') || 'working tree matches the snapshot' };
    }
    case 'restore': {
      const snap = await resolveSnap(ctx.root, args[0]);
      const files = await lib.snapshotDiff(ctx.root, snap.commit);
      if (!files.length) return { code: 0, out: { snapshot: snap.ref, restored: [] }, text: 'working tree already matches the snapshot' };
      if (!opts.yes) {
        fail(`would overwrite ${files.length} file(s) with ${snap.ref}:\n${files.join('\n')}\nre-run with --yes to restore`);
      }
      const undo = await lib.snapshot(ctx.root, ctx.state?.options?.['snapshot.keep'] ?? 50);
      await git(ctx.root, ['restore', `--source=${snap.commit}`, '--worktree', '--', '.']);
      return {
        code: 0,
        out: { snapshot: snap.ref, restored: files, undo: undo ?? 'latest' },
        text: `restored ${files.length} file(s) from ${snap.ref}\nundo: stack-diff restore ${undo ? undo.split('/').pop() : 'latest'} --yes`,
      };
    }
    default:
      fail(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

if (require.main === module) {
  const json = process.argv.includes('--json');
  main(process.argv.slice(2)).then(({ code, out, text }) => {
    if (json && out !== undefined) console.log(JSON.stringify(out, null, 2));
    else console.log(text ?? (typeof out === 'object' ? Object.entries(out).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n') : out));
    process.exitCode = code;
  }, (e) => {
    const msg = e instanceof CliError ? e.message : e.stack;
    if (json) console.log(JSON.stringify({ error: e.message }));
    else console.error(`stack-diff: ${msg}`);
    process.exitCode = 1;
  });
}

module.exports = { main };

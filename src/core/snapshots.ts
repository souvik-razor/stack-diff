// A snapshot is a commit of the whole working tree (tracked + untracked,
// minus .gitignore'd), parented on HEAD, kept under
// refs/snapshots/<worktree>/<time>. It is built through a throwaway index,
// so the real index, HEAD and files are never touched. Refs are shared by
// every worktree of a repo, hence the per-worktree namespace.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveCommit } from './base';
import { CommandError, UserError } from './errors';
import { git, gitValue, splitNul } from './git';

const REF_PREFIX = 'refs/snapshots';
const SUBJECT_PREFIX = 'snapshot ';

export interface Snapshot {
  ref: string;
  /** Last ref segment, e.g. "20261209-101500-123". */
  name: string;
  commit: string;
  tree: string;
  /** ISO time it was taken. */
  takenAt: string;
}

/** The ref folder for this worktree's snapshots. */
function snapshotNamespace(root: string): string {
  return `${REF_PREFIX}/${createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
}

/** A snapshot ref's short name, its last segment: "20261209-101500-123". */
export function snapshotName(ref: string): string {
  return ref.split('/').pop() ?? ref;
}

/** This worktree's snapshots, newest first. */
export async function listSnapshots(root: string): Promise<Snapshot[]> {
  const output = await git(root, [
    'for-each-ref',
    '--sort=-refname',
    '--format=%(refname)%09%(objectname)%09%(tree)%09%(contents:subject)',
    `${snapshotNamespace(root)}/`,
  ]);
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref = '', commit = '', tree = '', subject = ''] = line.split('\t');
      return {
        ref,
        name: snapshotName(ref),
        commit,
        tree,
        takenAt: subject.startsWith(SUBJECT_PREFIX) ? subject.slice(SUBJECT_PREFIX.length) : subject,
      };
    });
}

/** Tree object of the working tree as it is now, via a throwaway copy of the index. */
async function worktreeTree(root: string): Promise<string> {
  const tempIndex = path.join(
    os.tmpdir(),
    `stack-diff-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  try {
    const realIndex = path.resolve(root, await gitValue(root, ['rev-parse', '--git-path', 'index']));
    // Starting from the real index means `add -A` only re-hashes changed files.
    // Keep the real index's mtime on the copy: git only re-hashes "racily clean"
    // entries (mtime >= the index's), so a fresh mtime would hide a same-size
    // edit made in the same tick as the last index write (racy git).
    const copied = await fs.promises.copyFile(realIndex, tempIndex).then(
      () => true,
      () => false,
    );
    if (copied) {
      const st = await fs.promises.stat(realIndex);
      await fs.promises.utimes(tempIndex, st.atime, st.mtime);
    }
    // fsmonitor off: a repo's config must not get to run a command just because we looked.
    await git(root, ['-c', 'core.fsmonitor=false', 'add', '-A'], env);
    return (await git(root, ['-c', 'core.fsmonitor=false', 'write-tree'], env)).trim();
  } finally {
    await fs.promises.rm(tempIndex, { force: true });
  }
}

/** "2026-12-09T10:15:00.123Z" -> "20261209-101500-123": sorts by time as a ref name. */
function refStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '');
}

/** Used only when git has no user identity configured (fresh machines, CI). */
const FALLBACK_IDENTITY = ['-c', 'user.name=stack-diff', '-c', 'user.email=stack-diff@localhost'];

/**
 * `git commit-tree`, with the user's identity when they have one. Snapshot
 * commits are local and never pushed, so a fallback author is fine.
 */
async function commitTree(root: string, tree: string, parent: string, message: string): Promise<string> {
  const args = ['commit-tree', tree, '-p', parent, '-m', message];
  try {
    return await gitValue(root, args);
  } catch (error) {
    if (!(error instanceof CommandError) || !/identity|who you are/i.test(error.stderr)) throw error;
    return gitValue(root, [...FALLBACK_IDENTITY, '-c', 'user.useConfigOnly=false', ...args]);
  }
}

/**
 * Snapshots the working tree and keeps the newest `keep`. Returns the new
 * ref, or undefined when nothing changed since the last snapshot.
 */
export async function takeSnapshot(root: string, keep: number): Promise<string | undefined> {
  // Independent lookups; this runs before every risky git command in the Claude hook.
  const [tree, existing, head] = await Promise.all([
    worktreeTree(root),
    listSnapshots(root),
    gitValue(root, ['rev-parse', 'HEAD']),
  ]);
  if (existing[0]?.tree === tree) return undefined;

  const now = new Date();
  const commit = await commitTree(root, tree, head, `${SUBJECT_PREFIX}${now.toISOString()}`);
  const ref = `${snapshotNamespace(root)}/${refStamp(now)}`;
  await git(root, ['update-ref', ref, commit]);
  for (const old of existing.slice(Math.max(keep - 1, 0))) {
    await git(root, ['update-ref', '-d', old.ref]);
  }
  return ref;
}

/**
 * Paths that differ between a snapshot and the working tree now. Plain
 * `git diff <commit>` would miss untracked files, so two full trees are compared.
 */
export async function snapshotDiff(root: string, commit: string): Promise<string[]> {
  const now = await worktreeTree(root);
  return splitNul(await git(root, ['diff', '--name-only', '-z', '--no-renames', commit, now]));
}

/** Puts the snapshot's files back. Only the working tree: the index and HEAD stay. */
export async function restoreSnapshot(root: string, commit: string): Promise<void> {
  await git(root, ['restore', `--source=${commit}`, '--worktree', '--', '.']);
}

/** Finds a snapshot by `latest`, its name or full ref, or a commit (prefix). */
export async function findSnapshot(root: string, name: string): Promise<{ ref: string; commit: string }> {
  if (!name) throw new UserError('which snapshot? (latest, a name from "snapshots", or a commit)');
  const snapshots = await listSnapshots(root);
  if (name === 'latest') {
    const [latest] = snapshots;
    if (!latest) throw new UserError('no snapshots yet');
    return latest;
  }
  const match = snapshots.find((s) => s.ref === name || s.name === name || s.commit.startsWith(name));
  if (match) return match;
  const commit = await resolveCommit(root, name);
  if (commit) return { ref: name, commit };
  throw new UserError(`no snapshot "${name}"`);
}

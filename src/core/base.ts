import { git, gitValue, run } from './git';
import type { Scope } from './options';

/** How the base was chosen, as shown to users and agents. */
export type BaseMode = 'pr' | 'stack' | 'custom';

export function baseMode(baseRef: string, scope: Scope): BaseMode {
  if (baseRef) return 'custom';
  return scope === 'stack' ? 'stack' : 'pr';
}

/**
 * Base branch of the PR whose head is `branch` (the current branch when
 * omitted), via `gh`. Undefined when there's no PR, or gh is missing or
 * logged out. `openOnly` ignores merged/closed PRs, so an old PR from a
 * long-lived branch can't drag the stack walk too far.
 */
export async function prBase(root: string, branch?: string, openOnly = false): Promise<string | undefined> {
  const args = ['pr', 'view', ...(branch ? [branch] : []), '--json', 'baseRefName,state'];
  try {
    const { state, baseRefName } = JSON.parse(await run('gh', root, args)) as {
      state?: string;
      baseRefName?: string;
    };
    if (!baseRefName || (openOnly && state !== 'OPEN')) return undefined;
    return baseRefName;
  } catch {
    return undefined;
  }
}

/**
 * Follows stacked PRs: while the base branch is itself some PR's head, step
 * down to that PR's base. Stops at a branch with no PR, or on a cycle.
 * Returns the chain nearest first, e.g. ['feat/part-1', 'main'].
 */
export async function walkStack(
  first: string,
  baseOf: (branch: string) => Promise<string | undefined>,
): Promise<string[]> {
  const chain = [first];
  let branch = first;
  for (;;) {
    const next = await baseOf(branch);
    if (!next || chain.includes(next)) return chain;
    chain.push(next);
    branch = next;
  }
}

/** Base branches of the current branch's PR stack, nearest first; [] without a PR. */
export async function stackChain(root: string): Promise<string[]> {
  const first = await prBase(root);
  return first ? walkStack(first, (branch) => prBase(root, branch, true)) : [];
}

/**
 * The ref to diff against: `configured` when set; else the PR's base (the
 * bottom of the stack for scope "stack"); else origin/HEAD; else
 * origin/master.
 */
export async function resolveBaseRef(root: string, configured: string, scope: Scope): Promise<string> {
  if (configured) return configured;
  const chain =
    scope === 'stack' ? await stackChain(root) : [await prBase(root)].filter((b) => b !== undefined);
  const last = chain[chain.length - 1];
  if (last) return `origin/${last}`;
  try {
    return await gitValue(root, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
  } catch {
    return 'origin/master';
  }
}

/** Where HEAD left `ref`: the commit the diff starts from. */
export function mergeBase(root: string, ref: string): Promise<string> {
  return gitValue(root, ['merge-base', 'HEAD', ref]);
}

/** The commit `ref` names here, or undefined. Refuses anything that looks like an option. */
export async function resolveCommit(root: string, ref: string): Promise<string | undefined> {
  if (!ref || ref.startsWith('-')) return undefined;
  return gitValue(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => undefined);
}

/** True when `ref` names a commit here. */
export async function verifyRef(root: string, ref: string): Promise<boolean> {
  return (await resolveCommit(root, ref)) !== undefined;
}

/** Remote branches, most recently committed first. */
export async function remoteBranches(root: string, count = 50): Promise<string[]> {
  const output = await git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    `--count=${count}`,
    '--format=%(refname:short)',
    'refs/remotes',
  ]);
  return output.split('\n').filter((ref) => ref && !ref.endsWith('/HEAD') && ref.includes('/'));
}

export interface StackCommit {
  sha: string;
  short: string;
  /** Relative commit time, e.g. "2 hours ago". */
  when: string;
  subject: string;
}

/** Commits on this branch since it left `trunkRef`, newest first, at most `max`. */
export async function stackCommits(
  root: string,
  trunkRef: string,
  max = 200,
): Promise<{ from: string; commits: StackCommit[] }> {
  const from = await mergeBase(root, trunkRef);
  const output = await git(root, [
    'log',
    '--first-parent',
    `--max-count=${max}`,
    '--format=%H%x09%h%x09%cr%x09%s',
    `${from}..HEAD`,
  ]);
  const commits = output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', short = '', when = '', ...subject] = line.split('\t');
      return { sha, short, when, subject: subject.join('\t') };
    });
  return { from, commits };
}

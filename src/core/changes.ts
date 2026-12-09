import { git, splitNul } from './git';

/** git's name-status letter (M, A, D, T, U), or `?` for an untracked file. */
export type ChangeStatus = string;

export const UNTRACKED: ChangeStatus = '?';

export interface Change {
  status: ChangeStatus;
  /** Repo-relative, forward slashes. */
  path: string;
}

/** Parses `git diff --name-status -z --no-renames`: "M\0path\0A\0path\0…". */
export function parseNameStatus(output: string): Change[] {
  const parts = splitNul(output);
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    changes.push({ status: parts[i] as string, path: parts[i + 1] as string });
  }
  return changes;
}

/** Tracked files in the working tree that differ from `sha`. Renames show as a delete plus an add. */
export async function diffSince(root: string, sha: string): Promise<Change[]> {
  return parseNameStatus(await git(root, ['diff', '--name-status', '-z', '--no-renames', sha]));
}

/** Untracked files, minus ignored ones. Independent of any base, so callers can start it early. */
export async function untrackedFiles(root: string): Promise<Change[]> {
  const output = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  return splitNul(output).map((path) => ({ status: UNTRACKED, path }));
}

/** Files in the working tree that differ from `sha`, plus untracked files. */
export async function changesSince(root: string, sha: string): Promise<Change[]> {
  const [tracked, untracked] = await Promise.all([diffSince(root, sha), untrackedFiles(root)]);
  return tracked.concat(untracked);
}

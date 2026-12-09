import * as path from 'node:path';

/**
 * `git [global options] <subcommand>` where the subcommand can overwrite or
 * drop working-tree changes. Only where a command starts (line start, or after
 * `;`, `&`, `|`, `(`), so `git` inside an echo, a grep pattern or a commit
 * message doesn't count. Group 1: the global options; group 2: the subcommand.
 */
const RISKY_GIT =
  /(?:^|[;&|(\n])\s*git((?:\s+-[cC]\s+\S+|\s+--[\w-]+(?:=\S+)?)*)\s+(reset\b[^;&|]*--hard|reset\b[^;&|]*--merge|checkout|switch|clean|stash|restore|rebase|merge|pull|cherry-pick|revert|am)\b/;

export interface RiskyGit {
  /** The git subcommand, e.g. "checkout". */
  subcommand: string;
  /** The directory git acts on: `-C <dir>` resolved against `cwd`, else `cwd`. */
  dir: string;
}

/** The risky git command in a shell command line, if any. */
export function findRiskyGit(command: string, cwd: string): RiskyGit | undefined {
  const match = RISKY_GIT.exec(command);
  if (!match) return undefined;
  const dashC = /\s-C\s+("[^"]+"|'[^']+'|\S+)/.exec(match[1] ?? '');
  const target = dashC?.[1]?.replace(/^["']|["']$/g, '');
  return {
    subcommand: (match[2] ?? '').split(/\s/)[0] ?? '',
    dir: target ? path.resolve(cwd, target) : cwd,
  };
}

import { type BaseMode, baseMode, mergeBase, resolveBaseRef } from '../core/base';
import { type Change, changesSince } from '../core/changes';
import { UserError } from '../core/errors';
import { gitValue } from '../core/git';
import { readJson, type SharedState, stateDirOf, stateFile } from '../core/shared-state';

export interface CliOptions {
  dir: string;
  json: boolean;
  yes: boolean;
  sha: boolean;
  wait: boolean;
}

/** What a command prints: `out` for --json, `text` otherwise. */
export interface CommandResult {
  code: number;
  // biome-ignore lint/suspicious/noExplicitAny: JSON output; its shape differs per command.
  out?: any;
  text?: string;
}

/** The repo a command acts on, and what VS Code last published for it. */
export interface CliContext {
  root: string;
  stateDir: string;
  /** state.json as found on disk; partial or missing when VS Code never wrote it. */
  state: Partial<SharedState> | undefined;
  head: string;
  /** VS Code (the extension host that wrote state.json) is running. */
  live: boolean;
}

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function loadContext(dir: string): Promise<CliContext> {
  const root = await gitValue(dir, ['rev-parse', '--show-toplevel']).catch(() => {
    throw new UserError(`not a git repo: ${dir}`);
  });
  const [stateDir, head] = await Promise.all([
    stateDirOf(root),
    gitValue(root, ['rev-parse', 'HEAD']).catch(() => ''),
  ]);
  const state = await readJson<Partial<SharedState>>(stateFile(stateDir)).catch(() => undefined);
  return { root, stateDir, state, head, live: isAlive(state?.pid) };
}

export interface View {
  source: 'vscode' | 'git';
  base: { ref: string; sha: string; mode: BaseMode };
  count: number;
  files: Change[];
}

/**
 * Base and changed files. VS Code's own view when it is tracking the repo
 * and current (same HEAD); otherwise the same computation from git, with the
 * options VS Code last used here.
 */
export async function currentView(ctx: CliContext): Promise<View> {
  const { state } = ctx;
  if (ctx.live && state && !state.paused && state.base && state.head === ctx.head) {
    return { source: 'vscode', base: state.base, count: state.count ?? 0, files: state.files ?? [] };
  }
  const baseRef = state?.options?.baseRef ?? '';
  const scope = state?.options?.scope ?? 'pr';
  const ref = await resolveBaseRef(ctx.root, baseRef, scope);
  const sha = await mergeBase(ctx.root, ref).catch(() => {
    throw new UserError(`no merge-base with ${ref} (fetch it first?)`);
  });
  const files = await changesSince(ctx.root, sha);
  return { source: 'git', base: { ref, sha, mode: baseMode(baseRef, scope) }, count: files.length, files };
}

/** The parts of state.json worth printing. */
export function summary(state: Partial<SharedState> | undefined) {
  return {
    paused: !!state?.paused,
    base: state?.base ?? null,
    count: state?.count ?? null,
    error: state?.error ?? null,
    options: state?.options ?? null,
    latestSnapshot: state?.latestSnapshot ?? null,
  };
}

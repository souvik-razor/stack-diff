// How agents talk to the extension, through files in the git dir (per
// worktree, never in `git status`):
//   <git-dir>/stack-diff/state.json    the extension writes what it shows
//   <git-dir>/stack-diff/control.json  agents write what to change
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BaseMode } from './base';
import type { Change } from './changes';
import { gitValue } from './git';
import { type ControlKey, isControlKey, type Options, SCOPES } from './options';

export async function stateDirOf(root: string): Promise<string> {
  return path.join(await gitValue(root, ['rev-parse', '--absolute-git-dir']), 'stack-diff');
}

export const stateFile = (stateDir: string): string => path.join(stateDir, 'state.json');
export const controlFile = (stateDir: string): string => path.join(stateDir, 'control.json');

/** Parsed JSON, or undefined when the file doesn't exist. Throws on invalid JSON. */
export async function readJson<T = unknown>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Writes through a temp file and a rename, so readers never see a half-written file. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.promises.rename(temp, file);
}

// --- control.json ------------------------------------------------------------

const CONTROL_ACTIONS = ['refresh', 'snapshot'] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

type ControlValues = Partial<Pick<Options, ControlKey>>;

export interface ControlRequest {
  set: ControlValues;
  /** Keys to reset to the user's setting (null in control.json). */
  unset: ControlKey[];
  action: ControlAction | undefined;
  requestId: string | undefined;
  errors: string[];
}

/** What each control key accepts. */
const ACCEPTS: Record<ControlKey, 'string' | 'boolean' | readonly string[]> = {
  baseRef: 'string',
  scope: SCOPES,
  paused: 'boolean',
  gutter: 'boolean',
  explorerDecorations: 'boolean',
  'snapshot.enabled': 'boolean',
};

function describe(accepts: (typeof ACCEPTS)[ControlKey]): string {
  return typeof accepts === 'string' ? `a ${accepts}` : accepts.join(' or ');
}

/** A request with nothing to apply, optionally already failed with `error`. */
export function emptyControlRequest(error?: string): ControlRequest {
  return { set: {}, unset: [], action: undefined, requestId: undefined, errors: error ? [error] : [] };
}

/** Checks a control.json body key by key. Any error means nothing is applied. */
export function validateControl(raw: unknown): ControlRequest {
  const request = emptyControlRequest();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    request.errors.push('control must be a JSON object');
    return request;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'requestId') {
      request.requestId = String(value);
    } else if (key === 'action') {
      if ((CONTROL_ACTIONS as readonly unknown[]).includes(value)) request.action = value as ControlAction;
      else request.errors.push(`action must be one of ${CONTROL_ACTIONS.join(', ')}`);
    } else if (!isControlKey(key)) {
      request.errors.push(`unknown key "${key}"`);
    } else if (value === null) {
      request.unset.push(key);
    } else {
      const accepts = ACCEPTS[key];
      const valid =
        typeof accepts === 'string' ? typeof value === accepts : accepts.includes(value as string);
      if (valid) (request.set as Record<ControlKey, unknown>)[key] = value;
      else request.errors.push(`${key} must be ${describe(accepts)} (or null)`);
    }
  }
  return request;
}

// --- state.json --------------------------------------------------------------

export interface ControlOutcome {
  requestId: string | null;
  appliedAt: string;
  ok: boolean;
  applied: string[];
  action: ControlAction | null;
  errors: string[];
}

export interface SharedState {
  version: 1;
  root: string;
  /** Extension host pid; alive means VS Code is tracking this repo. */
  pid: number;
  updatedAt: string;
  head: string | null;
  branch: string | null;
  paused: boolean;
  base: { ref: string; sha: string; mode: BaseMode } | null;
  error: string | null;
  count: number;
  files: Change[];
  options: Omit<Options, 'paused'> & { setHere: string[] };
  latestSnapshot: { ref: string; commit: string; at: string } | null;
  lastControl: ControlOutcome | null;
  /** The last control request applied before this view was computed. */
  basedOnRequest: string | null;
}

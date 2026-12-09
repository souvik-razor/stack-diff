import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { verifyRef } from '../../core/base';
import { UserError } from '../../core/errors';
import { isScope, isToggleKey, TOGGLE_KEYS } from '../../core/options';
import { controlFile, readJson, type SharedState, stateFile, writeJsonAtomic } from '../../core/shared-state';
import type { CliContext, CliOptions, CommandResult } from '../context';
import { summary } from '../context';

const CONFIRM_TIMEOUT_MS = 10_000;
const POLL_MS = 150;

/**
 * Writes control.json, then waits until VS Code has acked the request
 * (lastControl) and published a view computed after it (basedOnRequest).
 * Exit code 3 when VS Code isn't tracking the repo or doesn't answer in time.
 */
async function sendControl(
  ctx: CliContext,
  opts: CliOptions,
  body: Record<string, unknown>,
): Promise<CommandResult> {
  const requestId = randomUUID();
  await writeJsonAtomic(controlFile(ctx.stateDir), { ...body, requestId });
  if (!ctx.live) {
    return {
      code: 3,
      out: {
        queued: true,
        requestId,
        message: "VS Code isn't tracking this repo right now. It applies this when it next opens the repo.",
      },
    };
  }
  if (!opts.wait) return { code: 0, out: { queued: true, requestId } };

  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const state = await readJson<Partial<SharedState>>(stateFile(ctx.stateDir)).catch(() => undefined);
    const ack = state?.lastControl?.requestId === requestId ? state.lastControl : undefined;
    if (ack && !ack.ok) throw new UserError(`VS Code rejected the change: ${ack.errors.join('; ')}`);
    if (ack && state?.basedOnRequest === requestId) {
      return {
        code: 0,
        out: { applied: ack.applied, action: ack.action, warnings: ack.errors, ...summary(state) },
      };
    }
  }
  return {
    code: 3,
    out: { queued: true, requestId, message: 'VS Code did not confirm within 10 s; it may still apply it.' },
  };
}

function parseBoolean(value: string | undefined): boolean | null {
  if (value === 'default') return null;
  if (value && ['true', 'on', '1', 'yes'].includes(value)) return true;
  if (value && ['false', 'off', '0', 'no'].includes(value)) return false;
  throw new UserError(`expected true/false/default, got "${value}"`);
}

export async function setBase(ctx: CliContext, args: string[], opts: CliOptions): Promise<CommandResult> {
  const [ref] = args;
  if (!ref) throw new UserError('set-base <ref|auto>');
  if (ref !== 'auto' && !(await verifyRef(ctx.root, ref))) {
    throw new UserError(`"${ref}" isn't a commit in this repo (fetch it first?)`);
  }
  return sendControl(ctx, opts, { baseRef: ref === 'auto' ? null : ref });
}

export function scope(ctx: CliContext, args: string[], opts: CliOptions): Promise<CommandResult> {
  const [value] = args;
  if (!isScope(value)) throw new UserError('scope <pr|stack>');
  return sendControl(ctx, opts, { scope: value });
}

export function pause(ctx: CliContext, _args: string[], opts: CliOptions): Promise<CommandResult> {
  return sendControl(ctx, opts, { paused: true });
}

export function resume(ctx: CliContext, _args: string[], opts: CliOptions): Promise<CommandResult> {
  return sendControl(ctx, opts, { paused: null });
}

export function set(ctx: CliContext, args: string[], opts: CliOptions): Promise<CommandResult> {
  const [key, value] = args;
  if (!key || !isToggleKey(key)) {
    throw new UserError(`set <${TOGGLE_KEYS.join('|')}> <true|false|default>`);
  }
  return sendControl(ctx, opts, { [key]: parseBoolean(value) });
}

export function refresh(ctx: CliContext, _args: string[], opts: CliOptions): Promise<CommandResult> {
  return sendControl(ctx, opts, { action: 'refresh' });
}

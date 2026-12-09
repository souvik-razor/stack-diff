import { UserError } from '../../core/errors';
import { DEFAULT_OPTIONS } from '../../core/options';
import {
  findSnapshot,
  listSnapshots,
  restoreSnapshot,
  snapshotDiff,
  snapshotName,
  takeSnapshot,
} from '../../core/snapshots';
import type { CliContext, CliOptions, CommandResult } from '../context';

/** How many snapshots to keep: what VS Code last used here, else the default. */
const keepFor = (ctx: CliContext) =>
  ctx.state?.options?.['snapshot.keep'] ?? DEFAULT_OPTIONS['snapshot.keep'];

export async function snapshot(ctx: CliContext): Promise<CommandResult> {
  const ref = await takeSnapshot(ctx.root, keepFor(ctx));
  return {
    code: 0,
    out: { ref: ref ?? null, unchanged: !ref },
    text: ref ?? 'nothing changed since the last snapshot',
  };
}

export async function snapshots(ctx: CliContext): Promise<CommandResult> {
  const list = await listSnapshots(ctx.root);
  return {
    code: 0,
    out: list.map(({ name, ref, commit, takenAt }) => ({ name, ref, commit, at: takenAt })),
    text: list.map((s) => `${s.name}\t${s.commit.slice(0, 7)}\t${s.takenAt}`).join('\n') || 'no snapshots',
  };
}

export async function snapshotDiffCommand(ctx: CliContext, args: string[]): Promise<CommandResult> {
  const snap = await findSnapshot(ctx.root, args[0] ?? '');
  const files = await snapshotDiff(ctx.root, snap.commit);
  return {
    code: 0,
    out: { snapshot: snap.ref, files },
    text: files.join('\n') || 'working tree matches the snapshot',
  };
}

/** Without --yes: refuses and lists what would be overwritten. With it: undo snapshot, then restore. */
export async function restore(ctx: CliContext, args: string[], opts: CliOptions): Promise<CommandResult> {
  const snap = await findSnapshot(ctx.root, args[0] ?? '');
  const files = await snapshotDiff(ctx.root, snap.commit);
  if (!files.length) {
    return {
      code: 0,
      out: { snapshot: snap.ref, restored: [] },
      text: 'working tree already matches the snapshot',
    };
  }
  if (!opts.yes) {
    throw new UserError(
      `would overwrite ${files.length} file(s) with ${snap.ref}:\n${files.join('\n')}\nre-run with --yes to restore`,
    );
  }
  const undo = await takeSnapshot(ctx.root, keepFor(ctx));
  await restoreSnapshot(ctx.root, snap.commit);
  const undoName = undo ? snapshotName(undo) : 'latest';
  return {
    code: 0,
    out: { snapshot: snap.ref, restored: files, undo: undo ?? 'latest' },
    text: `restored ${files.length} file(s) from ${snap.ref}\nundo: stack-diff restore ${undoName} --yes`,
  };
}

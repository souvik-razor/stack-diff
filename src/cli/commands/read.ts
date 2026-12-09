import { snapshotName } from '../../core/snapshots';
import type { CliContext, CliOptions, CommandResult } from '../context';
import { currentView, summary } from '../context';

export async function status(ctx: CliContext): Promise<CommandResult> {
  const view = await currentView(ctx);
  const vscode = ctx.live ? (ctx.state?.paused ? 'paused' : 'tracking') : 'not tracking';
  const out = {
    root: ctx.root,
    vscode,
    source: view.source,
    ...summary(ctx.state),
    base: view.base,
    count: view.count,
  };
  const options = out.options;
  const snapshot = out.latestSnapshot;
  const text = [
    `repo     ${out.root}`,
    `vscode   ${vscode}${view.source === 'git' ? ' (base computed from git)' : ''}`,
    `base     ${view.base.ref} @ ${view.base.sha.slice(0, 7)} (${view.base.mode})`,
    `changed  ${view.count} file(s)`,
    options &&
      `options  gutter=${options.gutter} badges=${options.explorerDecorations} snapshots=${options['snapshot.enabled']}` +
        (options.setHere?.length ? ` (set here: ${options.setHere.join(', ')})` : ''),
    snapshot ? `snapshot ${snapshotName(snapshot.ref)} (${snapshot.commit.slice(0, 7)})` : 'snapshot none',
    out.error && `error    ${out.error}`,
  ]
    .filter(Boolean)
    .join('\n');
  return { code: 0, out, text };
}

export async function files(ctx: CliContext): Promise<CommandResult> {
  const { files } = await currentView(ctx);
  return { code: 0, out: files, text: files.map((f) => `${f.status}\t${f.path}`).join('\n') };
}

export async function base(ctx: CliContext, _args: string[], opts: CliOptions): Promise<CommandResult> {
  const { base } = await currentView(ctx);
  return { code: 0, out: base, text: opts.sha ? base.sha : base.ref };
}

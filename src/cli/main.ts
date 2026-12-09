import { UserError } from '../core/errors';
import * as control from './commands/control';
import * as read from './commands/read';
import * as snapshots from './commands/snapshots';
import { type CliContext, type CliOptions, type CommandResult, loadContext } from './context';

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

type Command = (ctx: CliContext, args: string[], opts: CliOptions) => Promise<CommandResult>;

const COMMANDS: Record<string, Command> = {
  status: read.status,
  files: read.files,
  base: read.base,
  'set-base': control.setBase,
  scope: control.scope,
  pause: control.pause,
  resume: control.resume,
  set: control.set,
  refresh: control.refresh,
  snapshot: snapshots.snapshot,
  snapshots: snapshots.snapshots,
  'snapshot-diff': snapshots.snapshotDiffCommand,
  restore: snapshots.restore,
};

function parseArgs(argv: readonly string[]): { opts: CliOptions; positional: string[] } {
  const opts: CliOptions = { dir: process.cwd(), json: false, yes: false, sha: false, wait: true };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--json') opts.json = true;
    else if (arg === '--yes' || arg === '-y') opts.yes = true;
    else if (arg === '--sha') opts.sha = true;
    else if (arg === '--no-wait') opts.wait = false;
    else if (arg === '-C') opts.dir = argv[++i] ?? opts.dir;
    else if (arg === '-h' || arg === '--help') positional.unshift('help');
    else positional.push(arg);
  }
  return { opts, positional };
}

/** Runs one CLI invocation. Throws UserError for bad input; the caller prints it. */
export async function main(argv: readonly string[]): Promise<CommandResult> {
  const { opts, positional } = parseArgs(argv);
  const [name, ...args] = positional;
  if (!name || name === 'help') return { code: 0, text: USAGE };
  const command = COMMANDS[name];
  if (!command) throw new UserError(`unknown command "${name}"\n\n${USAGE}`);
  return command(await loadContext(opts.dir), args, opts);
}

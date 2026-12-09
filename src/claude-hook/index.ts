#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher: Bash). Before a git command that can
// overwrite or drop working-tree changes, snapshot the working tree so it can
// be undone with `stack-diff restore latest --yes`.
//
// Never blocks the command: every failure is ignored and the hook exits 0.

import { text } from 'node:stream/consumers';
import { gitValue } from '../core/git';
import { DEFAULT_OPTIONS } from '../core/options';
import { relInside } from '../core/paths';
import { snapshotName, takeSnapshot } from '../core/snapshots';
import { findRiskyGit } from './risky';

interface HookInput {
  tool_input?: { command?: string };
  cwd?: string;
}

async function main(): Promise<void> {
  const { tool_input: toolInput, cwd = process.cwd() } = JSON.parse(
    (await text(process.stdin)) || '{}',
  ) as HookInput;
  const risky = findRiskyGit(toolInput?.command ?? '', cwd);
  if (!risky) return;

  // Only snapshot the repo this session works in. The target folder comes from
  // the command text, which may be prompt-injected: running git there would
  // honour that repo's config (core.fsmonitor, filters) before the user has
  // even approved the command.
  const root = await gitValue(cwd, ['rev-parse', '--show-toplevel']);
  if (risky.dir !== root && !relInside(root, risky.dir)) return;
  if ((await gitValue(risky.dir, ['rev-parse', '--show-toplevel'])) !== root) return;
  const ref = await takeSnapshot(root, DEFAULT_OPTIONS['snapshot.keep']);
  if (!ref) return;
  // Claude Code shows systemMessage to the user.
  process.stdout.write(
    JSON.stringify({
      systemMessage: `stack-diff: snapshot before "${risky.subcommand}" (${snapshotName(ref)}). Undo: stack-diff -C ${root} restore latest --yes`,
    }),
  );
}

main()
  .catch(() => undefined)
  .finally(() => process.exit(0));

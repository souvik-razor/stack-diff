#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher: Bash). Before a git command that can
// overwrite or drop working-tree changes, snapshot the working tree with
// stack-diff, so it can be undone with `stack-diff restore latest --yes`.
//
// Never blocks the command: any failure is ignored and the hook exits 0.
const path = require('path');
const lib = require(path.join(__dirname, '..', '..', 'lib.js'));

// git [global options] <risky subcommand>
const RISKY = /\bgit((?:\s+-[cC]\s+\S+|\s+--[\w-]+(?:=\S+)?)*)\s+(reset\b[^;&|]*--hard|reset\b[^;&|]*--merge|checkout|switch|clean|stash|restore|rebase|merge|pull|cherry-pick|revert|am)\b/;

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { tool_input: toolInput, cwd } = JSON.parse(input || '{}');
  const command = toolInput?.command ?? '';
  const m = RISKY.exec(command);
  if (!m) return;

  // `git -C <dir> ...` acts on <dir>, not the session's cwd.
  const dashC = /\s-C\s+("[^"]+"|'[^']+'|\S+)/.exec(m[1] ?? '');
  const dir = dashC ? path.resolve(cwd || process.cwd(), dashC[1].replace(/^["']|["']$/g, '')) : (cwd || process.cwd());

  const root = (await lib.git(dir, ['rev-parse', '--show-toplevel'])).trim();
  const ref = await lib.snapshot(root, 50);
  if (ref) {
    // Shown to the user; tells them how to undo.
    process.stdout.write(JSON.stringify({
      systemMessage: `stack-diff: snapshot before "${m[2].split(/\s/)[0]}" (${ref.split('/').pop()}). Undo: stack-diff -C ${root} restore latest --yes`,
    }));
  }
}

module.exports = { RISKY };

if (require.main === module) main().catch(() => {}).finally(() => process.exit(0));

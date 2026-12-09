#!/usr/bin/env node
// stack-diff: read and drive the Stack Diff VS Code extension from a terminal
// or an agent. See `stack-diff help`.
import { UserError } from '../core/errors';
import type { CommandResult } from './context';
import { main } from './main';

function formatPlain(result: CommandResult): string {
  if (result.text !== undefined) return result.text;
  if (result.out && typeof result.out === 'object') {
    return Object.entries(result.out)
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
      .join('\n');
  }
  return String(result.out ?? '');
}

const json = process.argv.includes('--json');

main(process.argv.slice(2)).then(
  (result) => {
    console.log(json && result.out !== undefined ? JSON.stringify(result.out, null, 2) : formatPlain(result));
    process.exitCode = result.code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ error: message }));
    else
      console.error(
        `stack-diff: ${error instanceof Error && !(error instanceof UserError) ? (error.stack ?? message) : message}`,
      );
    process.exitCode = 1;
  },
);

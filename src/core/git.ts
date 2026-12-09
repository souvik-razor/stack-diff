import { execFile } from 'node:child_process';
import { CommandError } from './errors';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Runs a program with arguments as a list (no shell), so paths and refs
 * can't be misread as shell syntax. Resolves with stdout.
 */
export function run(
  command: string,
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env, maxBuffer: MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
      if (error) reject(new CommandError(command, args, stderr, { cause: error }));
      else resolve(stdout);
    });
  });
}

export function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return run('git', cwd, args, env);
}

/** `git` output with surrounding whitespace removed, for single-value commands. */
export async function gitValue(cwd: string, args: readonly string[]): Promise<string> {
  return (await git(cwd, args)).trim();
}

/** Splits NUL-terminated `-z` output. */
export function splitNul(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

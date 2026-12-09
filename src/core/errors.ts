/** The first non-empty line of a message: what users see in popups and CLI output. */
function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

/** A problem the user can fix (bad input, missing ref); shown without a stack trace. */
export class UserError extends Error {
  override readonly name = 'UserError';
}

/** A git or gh invocation that exited non-zero. */
export class CommandError extends Error {
  override readonly name = 'CommandError';

  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly stderr: string,
    options?: ErrorOptions,
  ) {
    super(`${command} ${args[0] ?? ''}: ${firstLine(stderr) || 'failed'}`, options);
  }
}

export function errorMessage(error: unknown): string {
  return firstLine(error instanceof Error ? error.message : String(error));
}

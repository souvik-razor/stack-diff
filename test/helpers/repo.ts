import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { git } from '../../src/core/git';

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

/** A throwaway git repo with one commit. Call `cleanup()` when done. */
export interface TestRepo {
  readonly root: string;
  /** The first commit. */
  readonly initial: string;
  write(file: string, content: string): void;
  read(file: string): string;
  exists(file: string): boolean;
  git(...args: string[]): Promise<string>;
  commit(message: string): Promise<string>;
  cleanup(): void;
}

export async function createRepo(): Promise<TestRepo> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stack-diff-test-')));
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const run = (...args: string[]) => git(root, args);

  await run('init', '-q', '-b', 'main');
  write('.gitignore', 'secret.env\n');
  write('a', 'a0');
  write('b', 'b0');
  await run('add', '-A');
  await run(...IDENTITY, 'commit', '-qm', 'init', '--no-verify');
  const initial = (await run('rev-parse', 'HEAD')).trim();

  return {
    root,
    initial,
    write,
    read: (file) => fs.readFileSync(path.join(root, file), 'utf8'),
    exists: (file) => fs.existsSync(path.join(root, file)),
    git: run,
    async commit(message) {
      await run('add', '-A');
      await run(...IDENTITY, 'commit', '-qm', message, '--no-verify');
      return (await run('rev-parse', 'HEAD')).trim();
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

import * as path from 'node:path';

/** `file` relative to `root` with forward slashes, or undefined when it isn't inside `root`. */
export function relInside(root: string, file: string): string | undefined {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

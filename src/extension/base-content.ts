import * as vscode from 'vscode';
import { git } from '../core/git';

interface BaseFile {
  root: string;
  sha: string;
  /** Repo-relative path, forward slashes. */
  rel: string;
}

/**
 * Serves a file as it was at a commit, for the gutter and the diff editor.
 * A file that didn't exist then is served as empty, so it shows as all added.
 */
export class BaseContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'stack-diff-base';

  static uri(root: string, sha: string, rel: string): vscode.Uri {
    const file: BaseFile = { root, sha, rel };
    return vscode.Uri.from({
      scheme: BaseContentProvider.scheme,
      path: `/${rel}`,
      query: JSON.stringify(file),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, sha, rel } = JSON.parse(uri.query) as BaseFile;
    // Only ever a commit id we produced; refuse anything else a crafted link might carry.
    if (!/^[0-9a-f]{40,64}$/.test(sha)) return '';
    return git(root, ['show', `${sha}:${rel}`]).catch(() => '');
  }
}

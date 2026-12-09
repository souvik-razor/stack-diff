// The slice of the built-in Git extension's API (vscode.git, API version 1)
// that Stack Diff uses. Full types: microsoft/vscode extensions/git/src/api/git.d.ts
import * as vscode from 'vscode';

export interface GitHead {
  readonly name?: string;
  readonly commit?: string;
}

export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly state: {
    readonly HEAD: GitHead | undefined;
    readonly onDidChange: vscode.Event<void>;
  };
}

export interface GitApi {
  readonly repositories: readonly GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
}

interface GitExtension {
  getAPI(version: 1): GitApi;
}

export async function getGitApi(): Promise<GitApi> {
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) throw new Error('the built-in Git extension is disabled');
  return (await extension.activate()).getAPI(1);
}

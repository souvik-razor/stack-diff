import * as vscode from 'vscode';

/** A separator line with a label, for QuickPick lists. */
export function separator<T extends vscode.QuickPickItem>(label: string): T {
  return { label, kind: vscode.QuickPickItemKind.Separator } as T;
}

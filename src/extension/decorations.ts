import * as vscode from 'vscode';
import type { ChangeStatus } from '../core/changes';
import type { Prefs } from './prefs';
import type { RepoRegistry } from './repo-registry';
import type { RepoTracker } from './repo-tracker';

interface Badge {
  letter: string;
  color: string;
  what: string;
}

/** git's own Explorer letters and theme colors. */
const MODIFIED: Badge = { letter: 'M', color: 'gitDecoration.modifiedResourceForeground', what: 'modified' };
const BADGES: Record<string, Badge> = {
  M: MODIFIED,
  A: { letter: 'A', color: 'gitDecoration.addedResourceForeground', what: 'added' },
  D: { letter: 'D', color: 'gitDecoration.deletedResourceForeground', what: 'deleted' },
  '?': { letter: 'U', color: 'gitDecoration.untrackedResourceForeground', what: 'untracked' },
};

/** Explorer badges and colors for files changed since the base; parent folders are tinted like git does. */
export class ChangeDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;
  /** What each repo showed last time, to tell VS Code only about files that changed. */
  private readonly shown = new WeakMap<RepoTracker, ReadonlyMap<string, ChangeStatus>>();
  private readonly subscriptions: vscode.Disposable;

  constructor(
    private readonly registry: RepoRegistry,
    private readonly prefs: Prefs,
  ) {
    this.subscriptions = vscode.Disposable.from(
      vscode.window.registerFileDecorationProvider(this),
      registry.onDidSettle((tracker) => this.refresh(tracker, tracker.statusByPath)),
      registry.onDidRemove((tracker) => this.refresh(tracker, new Map())),
      prefs.onDidChange(({ keys }) => {
        if (keys.includes('explorerDecorations') || keys.includes('paused')) this.changed.fire(undefined);
      }),
    );
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    // Runs for every file the Explorer shows; most aren't changed, so look the path up first.
    const tracker = this.registry.all().find((t) => t.statusByPath.has(uri.fsPath));
    const status = tracker?.statusByPath.get(uri.fsPath);
    if (!tracker || status === undefined || !this.prefs.get(tracker.root, 'explorerDecorations'))
      return undefined;
    const badge = BADGES[status] ?? MODIFIED;
    const decoration = new vscode.FileDecoration(
      badge.letter,
      `PR: ${badge.what} since ${tracker.ref}`,
      new vscode.ThemeColor(badge.color),
    );
    decoration.propagate = true;
    return decoration;
  }

  dispose(): void {
    this.subscriptions.dispose();
    this.changed.dispose();
  }

  private refresh(tracker: RepoTracker, next: ReadonlyMap<string, ChangeStatus>): void {
    const previous = this.shown.get(tracker) ?? new Map<string, ChangeStatus>();
    const changedPaths = [
      ...[...next].filter(([file, status]) => previous.get(file) !== status).map(([file]) => file),
      ...[...previous.keys()].filter((file) => !next.has(file)),
    ];
    this.shown.set(tracker, next);
    if (changedPaths.length) this.changed.fire(changedPaths.map((file) => vscode.Uri.file(file)));
  }
}

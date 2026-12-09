import * as vscode from 'vscode';
import { takeSnapshot } from '../core/snapshots';
import type { Prefs } from './prefs';
import type { RepoRegistry } from './repo-registry';
import type { RepoTracker } from './repo-tracker';

const AUTO_SNAPSHOT_DELAY_MS = 30_000;

/** Takes snapshots: 30 s after the last save in a repo, and on request. */
export class Snapshotter implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** One snapshot at a time per repo: overlapping runs would race on pruning. */
  private readonly running = new Map<string, Promise<string | undefined>>();
  private readonly taken = new vscode.EventEmitter<RepoTracker>();
  readonly onDidSnapshot = this.taken.event;
  private readonly subscriptions: vscode.Disposable;

  constructor(
    registry: RepoRegistry,
    private readonly prefs: Prefs,
  ) {
    this.subscriptions = vscode.Disposable.from(
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme !== 'file') return;
        const tracker = registry.ownerOf(document.uri.fsPath);
        if (tracker) this.schedule(tracker);
      }),
      registry.onDidRemove((tracker) => this.cancel(tracker)),
      prefs.onDidChange(({ root, keys }) => {
        if (!keys.includes('snapshot.enabled') && !keys.includes('paused')) return;
        for (const [timerRoot, timer] of this.timers) {
          if (root === undefined || root === timerRoot) clearTimeout(timer);
        }
      }),
    );
  }

  /** Snapshots now. Resolves with the new ref, or undefined when nothing changed. */
  take(tracker: RepoTracker): Promise<string | undefined> {
    this.cancel(tracker);
    const running = this.running.get(tracker.root);
    if (running) return running;
    const snapshot = takeSnapshot(tracker.root, this.prefs.get(tracker.root, 'snapshot.keep'))
      .then((ref) => {
        if (ref) {
          vscode.window.setStatusBarMessage('$(history) Snapshot saved', 2000);
          this.taken.fire(tracker);
        }
        return ref;
      })
      .finally(() => this.running.delete(tracker.root));
    this.running.set(tracker.root, snapshot);
    return snapshot;
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.subscriptions.dispose();
    this.taken.dispose();
  }

  private schedule(tracker: RepoTracker): void {
    if (!this.prefs.get(tracker.root, 'snapshot.enabled') || tracker.paused) return;
    this.cancel(tracker);
    const timer = setTimeout(() => {
      this.take(tracker).catch((error) => console.error('[stack-diff] snapshot', tracker.root, error));
    }, AUTO_SNAPSHOT_DELAY_MS);
    this.timers.set(tracker.root, timer);
  }

  private cancel(tracker: RepoTracker): void {
    clearTimeout(this.timers.get(tracker.root));
    this.timers.delete(tracker.root);
  }
}

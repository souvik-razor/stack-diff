import * as path from 'node:path';
import * as vscode from 'vscode';
import { mergeBase, resolveBaseRef } from '../core/base';
import { type Change, type ChangeStatus, diffSince, untrackedFiles } from '../core/changes';
import { errorMessage } from '../core/errors';
import { BASE_KEYS } from '../core/options';
import type { GitRepository } from './git-api';
import type { Prefs } from './prefs';

const UPDATE_DELAY_MS = 300;

/**
 * One per git repo. Works out the base and the changed files, and keeps them
 * current as the repo and the options change. Other parts render from it.
 *
 * - `onDidChange`: anything visible changed, including "finding the base".
 * - `onDidSettle`: an update finished (successfully, paused, or failed).
 */
export class RepoTracker implements vscode.Disposable {
  readonly root: string;

  /** The base ref, e.g. origin/main; undefined until found, or while paused. */
  ref: string | undefined;
  /** merge-base(HEAD, ref): where the diff starts. */
  sha: string | undefined;
  changes: readonly Change[] = [];
  /** Absolute path -> status, for lookups by file. */
  statusByPath: ReadonlyMap<string, ChangeStatus> = new Map();
  resolving = false;
  lastError: string | undefined;
  /** The last agent request applied before the current view was computed. */
  basedOnRequest: string | null = null;

  private readonly changed = new vscode.EventEmitter<RepoTracker>();
  readonly onDidChange = this.changed.event;
  private readonly settled = new vscode.EventEmitter<RepoTracker>();
  readonly onDidSettle = this.settled.event;

  private readonly subscriptions: vscode.Disposable[];
  private timer: NodeJS.Timeout | undefined;
  /** Bumped per update; a slower, older update must not overwrite a newer one. */
  private generation = 0;
  /** Cache key for the resolved ref: branch + base options. gh is slow, so only re-resolve when it changes. */
  private refKey: string | undefined;
  private latestRequest: string | null = null;
  /** The request the update in progress started from; a failure reports against it. */
  private pendingRequest: string | null = null;
  private warned = false;
  private disposed = false;

  constructor(
    readonly repo: GitRepository,
    private readonly prefs: Prefs,
  ) {
    this.root = repo.rootUri.fsPath;
    this.subscriptions = [
      repo.state.onDidChange(() => this.schedule()),
      prefs.onDidChange(({ root, keys }) => {
        if (root !== undefined && root !== this.root) return;
        if (root && keys.some((key) => BASE_KEYS.has(key))) this.invalidate();
        else this.schedule();
      }),
    ];
    this.schedule();
  }

  get paused(): boolean {
    return this.prefs.get(this.root, 'paused');
  }

  get count(): number {
    return this.changes.length;
  }

  /** Update soon, coalescing bursts (saves, git operations). */
  schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const generation = this.generation + 1; // the one update() claims before its first await
      this.update().catch((error) => {
        // A failure from an update that a newer one replaced says nothing about the current view.
        if (generation === this.generation) this.fail(error);
        else console.error('[stack-diff] superseded update failed', this.root, error);
      });
    }, UPDATE_DELAY_MS);
  }

  /** Re-resolve the base on the next update, even if nothing seems to have changed (asks gh again). */
  invalidate(): void {
    this.generation++; // an update already running must not write the old base back
    this.refKey = undefined;
    this.sha = undefined;
    this.schedule();
  }

  /** An agent request is being applied; the next update's view reflects it. */
  noteRequest(requestId: string | null): void {
    this.latestRequest = requestId;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.changed.dispose();
    this.settled.dispose();
  }

  private async update(): Promise<void> {
    const generation = ++this.generation;
    const isStale = () => generation !== this.generation || this.disposed;
    const request = this.latestRequest;
    this.pendingRequest = request;

    if (this.paused) {
      this.ref = this.sha = this.refKey = this.lastError = undefined;
      this.setChanges([]);
      return this.settle(request);
    }

    const head = this.repo.state.HEAD;
    const baseRef = this.prefs.get(this.root, 'baseRef');
    const scope = this.prefs.get(this.root, 'scope');
    const refKey = [head?.name ?? head?.commit, baseRef, scope].join('|');
    let ref = this.ref;
    if (refKey !== this.refKey || !ref) {
      this.resolving = true;
      this.changed.fire(this);
      ref = await resolveBaseRef(this.root, baseRef, scope);
      if (isStale()) return;
    }

    // Untracked files don't depend on the base, so list them while merge-base runs.
    const [sha, untracked] = await Promise.all([mergeBase(this.root, ref), untrackedFiles(this.root)]);
    if (isStale()) return;
    const changes = (await diffSince(this.root, sha)).concat(untracked);
    if (isStale()) return;

    this.refKey = refKey;
    this.ref = ref;
    this.sha = sha;
    this.resolving = false;
    this.lastError = undefined;
    this.warned = false;
    this.setChanges(changes);
    this.settle(request);
  }

  /** Keeps the same array when nothing changed, so renderers can skip work by identity. */
  private setChanges(changes: Change[]): void {
    if (sameChanges(this.changes, changes)) return;
    this.changes = changes;
    this.statusByPath = new Map(changes.map((change) => [path.join(this.root, change.path), change.status]));
  }

  private settle(request: string | null): void {
    this.basedOnRequest = request;
    this.changed.fire(this);
    this.settled.fire(this);
  }

  private fail(error: unknown): void {
    if (this.disposed) return;
    console.error('[stack-diff]', this.root, error);
    this.resolving = false;
    this.lastError = errorMessage(error);
    if (!this.warned) {
      this.warned = true;
      vscode.window.showWarningMessage(`Stack Diff: ${this.lastError}`);
    }
    this.settle(this.pendingRequest);
  }
}

function sameChanges(a: readonly Change[], b: readonly Change[]): boolean {
  return (
    a.length === b.length &&
    a.every((change, i) => change.status === b[i]?.status && change.path === b[i]?.path)
  );
}

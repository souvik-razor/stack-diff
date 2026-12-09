import * as path from 'node:path';
import * as vscode from 'vscode';
import { relInside } from '../core/paths';
import type { GitApi, GitRepository } from './git-api';
import type { Prefs } from './prefs';
import { RepoTracker } from './repo-tracker';
import { StackSourceControl } from './source-control';

interface Entry {
  tracker: RepoTracker;
  sourceControl: StackSourceControl;
  forwarders: vscode.Disposable[];
}

/**
 * One RepoTracker (and its Source Control entry) per repo the Git extension
 * has open. Forwards every tracker's events, so consumers subscribe once.
 */
export class RepoRegistry implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  private readonly subscriptions: vscode.Disposable;

  private readonly added = new vscode.EventEmitter<RepoTracker>();
  readonly onDidAdd = this.added.event;
  private readonly removed = new vscode.EventEmitter<RepoTracker>();
  readonly onDidRemove = this.removed.event;
  private readonly changed = new vscode.EventEmitter<RepoTracker>();
  readonly onDidChange = this.changed.event;
  private readonly settled = new vscode.EventEmitter<RepoTracker>();
  readonly onDidSettle = this.settled.event;

  constructor(
    private readonly git: GitApi,
    private readonly prefs: Prefs,
  ) {
    this.subscriptions = vscode.Disposable.from(
      git.onDidOpenRepository((repo) => this.open(repo)),
      git.onDidCloseRepository((repo) => this.close(repo)),
    );
  }

  /** Starts tracking the repos already open. Call after subscribing to onDidAdd. */
  start(): void {
    for (const repo of this.git.repositories) this.open(repo);
  }

  all(): RepoTracker[] {
    return [...this.entries.values()].map((entry) => entry.tracker);
  }

  /** The deepest tracked repo containing `fsPath`, so nested repos and submodules win over their parent. */
  ownerOf(fsPath: string): RepoTracker | undefined {
    let owner: RepoTracker | undefined;
    for (const tracker of this.all()) {
      if (relInside(tracker.root, fsPath) && (!owner || tracker.root.length > owner.root.length))
        owner = tracker;
    }
    return owner;
  }

  /** The repo the user is looking at: the active editor's, else the first. */
  active(): RepoTracker | undefined {
    return this.editorOwner() ?? this.all()[0];
  }

  /** The repo a command should act on: the active editor's, else the only one, else ask. */
  async pick(): Promise<RepoTracker | undefined> {
    const owner = this.editorOwner();
    if (owner) return owner;
    const trackers = this.all();
    if (trackers.length <= 1) return trackers[0];
    const choice = await vscode.window.showQuickPick(
      trackers.map((tracker) => ({ label: path.basename(tracker.root), description: tracker.root, tracker })),
    );
    return choice?.tracker;
  }

  dispose(): void {
    for (const repo of [...this.entries.values()].map((entry) => entry.tracker.repo)) this.close(repo);
    this.subscriptions.dispose();
    for (const emitter of [this.added, this.removed, this.changed, this.settled]) emitter.dispose();
  }

  private editorOwner(): RepoTracker | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' ? this.ownerOf(uri.fsPath) : undefined;
  }

  private open(repo: GitRepository): void {
    const key = repo.rootUri.toString();
    if (this.entries.has(key)) return;
    const tracker = new RepoTracker(repo, this.prefs);
    const sourceControl = new StackSourceControl(
      tracker,
      this.prefs,
      (fsPath) => this.ownerOf(fsPath) === tracker,
    );
    const forwarders = [
      tracker.onDidChange((t) => this.changed.fire(t)),
      tracker.onDidSettle((t) => this.settled.fire(t)),
    ];
    this.entries.set(key, { tracker, sourceControl, forwarders });
    this.added.fire(tracker);
  }

  private close(repo: GitRepository): void {
    const key = repo.rootUri.toString();
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.removed.fire(entry.tracker);
    for (const forwarder of entry.forwarders) forwarder.dispose();
    entry.sourceControl.dispose();
    entry.tracker.dispose();
  }
}

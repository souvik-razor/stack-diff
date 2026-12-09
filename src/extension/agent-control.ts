import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { baseMode, verifyRef } from '../core/base';
import { errorMessage } from '../core/errors';
import type { Options } from '../core/options';
import {
  type ControlOutcome,
  type ControlRequest,
  controlFile,
  emptyControlRequest,
  readJson,
  type SharedState,
  stateDirOf,
  stateFile,
  validateControl,
  writeJsonAtomic,
} from '../core/shared-state';
import { listSnapshots } from '../core/snapshots';
import type { Prefs } from './prefs';
import type { RepoRegistry } from './repo-registry';
import type { RepoTracker } from './repo-tracker';
import type { Snapshotter } from './snapshotter';

const CONTROL_DEBOUNCE_MS = 100;

/**
 * Lets agents read and drive the extension through <git-dir>/stack-diff/:
 * publishes state.json for every repo, and applies control.json when an
 * agent (or the stack-diff CLI) writes it.
 */
export class AgentControl implements vscode.Disposable {
  private readonly links = new Map<RepoTracker, AgentLink>();
  private readonly subscriptions: vscode.Disposable;

  constructor(registry: RepoRegistry, prefs: Prefs, snapshotter: Snapshotter) {
    this.subscriptions = vscode.Disposable.from(
      registry.onDidAdd((tracker) => this.links.set(tracker, new AgentLink(tracker, prefs, snapshotter))),
      registry.onDidRemove((tracker) => {
        this.links.get(tracker)?.dispose();
        this.links.delete(tracker);
      }),
      registry.onDidSettle((tracker) => this.links.get(tracker)?.publish()),
      snapshotter.onDidSnapshot((tracker) => this.links.get(tracker)?.publish()),
    );
  }

  dispose(): void {
    this.subscriptions.dispose();
    for (const link of this.links.values()) link.dispose();
  }
}

/** The shared files for one repo. */
class AgentLink implements vscode.Disposable {
  private stateDir: string | undefined;
  private watcher: fs.FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastControl: ControlOutcome | null = null;
  /** The last state written, minus updatedAt: most updates change nothing, so skip those writes. */
  private lastWritten: string | undefined;
  private disposed = false;

  constructor(
    private readonly tracker: RepoTracker,
    private readonly prefs: Prefs,
    private readonly snapshotter: Snapshotter,
  ) {
    this.start().catch((error) => console.error('[stack-diff] state dir', tracker.root, error));
  }

  /** Writes what VS Code shows to state.json. */
  async publish(): Promise<void> {
    if (!this.stateDir || this.disposed) return;
    try {
      const state = await this.buildState();
      const content = JSON.stringify({ ...state, updatedAt: undefined });
      if (content === this.lastWritten) return;
      await writeJsonAtomic(stateFile(this.stateDir), state);
      this.lastWritten = content;
    } catch (error) {
      console.error('[stack-diff] state', this.tracker.root, error);
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.watcher?.close();
  }

  private async start(): Promise<void> {
    this.stateDir = await stateDirOf(this.tracker.root);
    await fs.promises.mkdir(this.stateDir, { recursive: true });
    if (this.disposed) return;
    this.watcher = fs.watch(this.stateDir, (_event, name) => {
      if (name !== 'control.json') return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.applyControl().catch((error) => console.error('[stack-diff] control', this.tracker.root, error));
      }, CONTROL_DEBOUNCE_MS);
    });
    // A request may have been queued while VS Code was closed.
    await this.applyControl();
  }

  /** Applies control.json all-or-nothing, consumes it, and acks in state.json. */
  private async applyControl(): Promise<void> {
    if (!this.stateDir || this.disposed) return;
    const file = controlFile(this.stateDir);
    let request: ControlRequest;
    try {
      const raw = await readJson(file);
      if (raw === undefined) return;
      request = validateControl(raw);
    } catch (error) {
      request = emptyControlRequest(`control.json is not valid JSON: ${errorMessage(error)}`);
    }
    await fs.promises.rm(file, { force: true });

    const { root } = this.tracker;
    if (request.set.baseRef && !(await verifyRef(root, request.set.baseRef))) {
      request.errors.push(`baseRef "${request.set.baseRef}" is not a commit in this repo (fetch it first?)`);
    }
    const ok = request.errors.length === 0;
    const keys = [...Object.keys(request.set), ...request.unset];
    this.lastControl = {
      requestId: request.requestId ?? null,
      appliedAt: new Date().toISOString(),
      ok,
      applied: ok ? keys : [],
      action: ok ? (request.action ?? null) : null,
      errors: request.errors,
    };

    if (ok) {
      // Before changing anything, so the update it triggers reports this request.
      this.tracker.noteRequest(request.requestId ?? null);
      if (request.unset.length) await this.prefs.unset(root, request.unset);
      if (Object.keys(request.set).length) await this.prefs.set(root, request.set);
      if (request.action === 'refresh') this.tracker.invalidate();
      else this.tracker.schedule();
      if (request.action === 'snapshot') {
        await this.snapshotter.take(this.tracker).catch((error) => {
          this.lastControl?.errors.push(`snapshot: ${errorMessage(error)}`);
        });
      }
    }
    // The ack; the update scheduled above publishes the resulting view after.
    await this.publish();
  }

  private async buildState(): Promise<SharedState> {
    const { tracker, prefs } = this;
    const { root } = tracker;
    const options: Options = prefs.all(root);
    const [latest] = await listSnapshots(root).catch(() => []);
    const head = tracker.repo.state.HEAD;
    const { paused, ...shownOptions } = options;
    return {
      version: 1,
      root,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      head: head?.commit ?? null,
      branch: head?.name ?? null,
      paused,
      base:
        tracker.ref && tracker.sha
          ? { ref: tracker.ref, sha: tracker.sha, mode: baseMode(options.baseRef, options.scope) }
          : null,
      error: tracker.lastError ?? null,
      count: tracker.count,
      files: [...tracker.changes],
      options: { ...shownOptions, setHere: Object.keys(prefs.overrides(root)) },
      latestSnapshot: latest ? { ref: latest.ref, commit: latest.commit, at: latest.takenAt } : null,
      lastControl: this.lastControl,
      basedOnRequest: tracker.basedOnRequest,
    };
  }
}

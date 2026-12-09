import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { AgentControl } from './agent-control';
import { BaseContentProvider } from './base-content';
import { pickBase } from './base-picker';
import { ChangeDecorations } from './decorations';
import { getGitApi } from './git-api';
import { showMenu } from './menu';
import { Prefs } from './prefs';
import { RepoRegistry } from './repo-registry';
import type { RepoTracker } from './repo-tracker';
import { compareOrRestoreSnapshot, snapshotNow } from './snapshot-ui';
import { Snapshotter } from './snapshotter';
import { StatusBar } from './status-bar';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const prefs = new Prefs(context.workspaceState);
  const registry = new RepoRegistry(await getGitApi(), prefs);
  const snapshotter = new Snapshotter(registry, prefs);
  // Created before registry.start(), so they see the repos already open.
  const parts = [
    new ChangeDecorations(registry, prefs),
    new StatusBar(registry, prefs),
    new AgentControl(registry, prefs, snapshotter),
  ];
  registry.start();

  /** Runs `action` on the repo in view (asking when unclear); shows failures as an error message. */
  const onRepo = (action: (tracker: RepoTracker) => unknown) => async () => {
    try {
      const tracker = await registry.pick();
      if (tracker) await action(tracker);
    } catch (error) {
      vscode.window.showErrorMessage(`Stack Diff: ${errorMessage(error)}`);
    }
  };
  const deps = { prefs, snapshotter };

  context.subscriptions.push(
    prefs,
    registry,
    snapshotter,
    ...parts,
    vscode.workspace.registerTextDocumentContentProvider(
      BaseContentProvider.scheme,
      new BaseContentProvider(),
    ),
    vscode.commands.registerCommand(
      'stackDiff.menu',
      onRepo((tracker) => showMenu(tracker, deps)),
    ),
    vscode.commands.registerCommand(
      'stackDiff.setBase',
      onRepo((tracker) => pickBase(tracker, prefs)),
    ),
    vscode.commands.registerCommand(
      'stackDiff.toggleScope',
      onRepo((tracker) =>
        prefs.set(tracker.root, { scope: prefs.get(tracker.root, 'scope') === 'stack' ? 'pr' : 'stack' }),
      ),
    ),
    vscode.commands.registerCommand(
      'stackDiff.togglePause',
      onRepo((tracker) => prefs.set(tracker.root, { paused: !tracker.paused })),
    ),
    vscode.commands.registerCommand('stackDiff.refresh', () => {
      for (const tracker of registry.all()) tracker.invalidate();
    }),
    vscode.commands.registerCommand(
      'stackDiff.snapshotNow',
      onRepo((tracker) => snapshotNow(snapshotter, tracker)),
    ),
    vscode.commands.registerCommand(
      'stackDiff.restoreSnapshot',
      onRepo((tracker) => compareOrRestoreSnapshot(snapshotter, tracker)),
    ),
  );
}

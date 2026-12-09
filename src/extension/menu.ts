import * as path from 'node:path';
import * as vscode from 'vscode';
import type { OptionKey, ToggleKey } from '../core/options';
import { pickBase } from './base-picker';
import type { Prefs } from './prefs';
import { separator } from './quick-pick';
import type { RepoTracker } from './repo-tracker';
import { compareOrRestoreSnapshot, snapshotNow } from './snapshot-ui';
import type { Snapshotter } from './snapshotter';

interface MenuItem extends vscode.QuickPickItem {
  run?: () => unknown;
  /** Show the menu again afterwards, so the user sees the new state of a toggle. */
  reopen?: boolean;
}

interface MenuDeps {
  prefs: Prefs;
  snapshotter: Snapshotter;
}

const onOff = (on: boolean) => (on ? 'On' : 'Off');

function buildItems(tracker: RepoTracker, { prefs, snapshotter }: MenuDeps): MenuItem[] {
  const { root } = tracker;
  const source = (key: OptionKey) => (key in prefs.overrides(root) ? 'this workspace' : 'from settings');
  const toggle = (key: 'paused' | ToggleKey): Pick<MenuItem, 'run' | 'reopen'> => ({
    run: () => prefs.set(root, { [key]: !prefs.get(root, key) }),
    reopen: true,
  });
  const paused = prefs.get(root, 'paused');
  const custom = prefs.get(root, 'baseRef');
  const scope = prefs.get(root, 'scope');

  return [
    paused
      ? { label: '$(play) Resume', description: 'turn Stack Diff back on here', ...toggle('paused') }
      : { label: '$(debug-pause) Pause', description: 'turn Stack Diff off here', ...toggle('paused') },
    separator<MenuItem>('Base'),
    {
      label: `$(git-compare) Base: ${tracker.ref ?? (paused ? '(paused)' : '…')}`,
      description: custom ? 'custom' : 'auto',
      detail: 'Change base…',
      run: () => pickBase(tracker, prefs),
    },
    {
      label: `$(layers) Scope: ${scope === 'stack' ? 'whole PR stack' : 'this PR only'}`,
      description: custom ? 'not used while a custom base is set' : source('scope'),
      detail: `Switch to ${scope === 'stack' ? 'this PR only' : 'the whole PR stack'}`,
      run: () => prefs.set(root, { scope: scope === 'stack' ? 'pr' : 'stack' }),
      reopen: true,
    },
    separator<MenuItem>('Show'),
    {
      label: `$(diff) Gutter markers: ${onOff(prefs.get(root, 'gutter'))}`,
      description: source('gutter'),
      ...toggle('gutter'),
    },
    {
      label: `$(files) Explorer badges: ${onOff(prefs.get(root, 'explorerDecorations'))}`,
      description: source('explorerDecorations'),
      ...toggle('explorerDecorations'),
    },
    separator<MenuItem>('Snapshots'),
    {
      label: `$(history) Auto-snapshot: ${onOff(prefs.get(root, 'snapshot.enabled'))}`,
      description: `30 s after a save · ${source('snapshot.enabled')}`,
      ...toggle('snapshot.enabled'),
    },
    { label: '$(save) Snapshot now', run: () => snapshotNow(snapshotter, tracker) },
    {
      label: '$(versions) Compare / restore snapshot…',
      run: () => compareOrRestoreSnapshot(snapshotter, tracker),
    },
    separator<MenuItem>(''),
    {
      label: '$(refresh) Refresh',
      description: 're-check the PR base on GitHub',
      run: () => tracker.invalidate(),
    },
    ...(Object.keys(prefs.overrides(root)).length
      ? [
          {
            label: '$(discard) Reset this workspace to settings',
            description: 'drop choices made here',
            run: async () => {
              await prefs.clear(root);
              tracker.invalidate();
            },
            reopen: true,
          },
        ]
      : []),
    {
      label: '$(gear) Settings (defaults for all workspaces)',
      run: () => vscode.commands.executeCommand('workbench.action.openSettings', 'stackDiff'),
    },
  ];
}

/** The status bar menu: every option, applied as soon as it is picked. */
export async function showMenu(tracker: RepoTracker, deps: MenuDeps): Promise<void> {
  const paused = deps.prefs.get(tracker.root, 'paused');
  const picked = await vscode.window.showQuickPick(buildItems(tracker, deps), {
    title: `Stack Diff · ${path.basename(tracker.root)}`,
    placeHolder: paused ? 'Paused' : `${tracker.ref ?? '…'} · ${tracker.count} changed file(s)`,
  });
  if (!picked?.run) return;
  await picked.run();
  if (picked.reopen) await showMenu(tracker, deps);
}

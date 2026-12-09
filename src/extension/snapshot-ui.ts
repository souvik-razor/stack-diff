import * as path from 'node:path';
import * as vscode from 'vscode';
import { listSnapshots, restoreSnapshot, snapshotDiff } from '../core/snapshots';
import { BaseContentProvider } from './base-content';
import type { RepoTracker } from './repo-tracker';
import type { Snapshotter } from './snapshotter';

export async function snapshotNow(snapshotter: Snapshotter, tracker: RepoTracker): Promise<void> {
  const ref = await snapshotter.take(tracker);
  if (!ref) vscode.window.setStatusBarMessage('Snapshot: nothing changed since the last one', 2000);
}

/** Pick a snapshot, then compare it with the working tree or restore it (after an undo snapshot). */
export async function compareOrRestoreSnapshot(
  snapshotter: Snapshotter,
  tracker: RepoTracker,
): Promise<void> {
  const { root } = tracker;
  const snapshots = await listSnapshots(root);
  if (!snapshots.length) {
    vscode.window.showInformationMessage('Stack Diff: no snapshots yet.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    snapshots.map((snapshot) => ({
      label: new Date(snapshot.takenAt).toLocaleString(),
      description: snapshot.commit.slice(0, 7),
      snapshot,
    })),
    { placeHolder: 'Snapshot to compare or restore' },
  );
  if (!picked) return;

  await vscode.workspace.saveAll(false); // compare what's on disk with what's in the editors
  const files = await snapshotDiff(root, picked.snapshot.commit);
  if (!files.length) {
    vscode.window.showInformationMessage('Stack Diff: working tree already matches this snapshot.');
    return;
  }

  const action = await vscode.window.showQuickPick(
    [
      { label: 'Compare', detail: `Open ${files.length} changed file(s): snapshot ↔ working tree` },
      {
        label: 'Restore all files',
        detail: 'Overwrite working tree with the snapshot (staged changes and HEAD untouched)',
      },
    ],
    { placeHolder: `${picked.label}: ${files.length} file(s) differ` },
  );
  if (!action) return;

  const { commit } = picked.snapshot;
  if (action.label === 'Compare') {
    const fileUri = (rel: string) => vscode.Uri.file(path.join(root, rel));
    await vscode.commands.executeCommand(
      'vscode.changes',
      `Snapshot ${picked.label} ↔ working tree`,
      files.map((rel) => [fileUri(rel), BaseContentProvider.uri(root, commit, rel), fileUri(rel)]),
    );
    return;
  }

  const confirmed = await vscode.window.showWarningMessage(
    `Overwrite ${files.length} file(s) with the snapshot from ${picked.label}? Your current state is snapshotted first, so this can be undone.`,
    { modal: true },
    'Restore',
  );
  if (confirmed !== 'Restore') return;
  await snapshotter.take(tracker); // undo point
  await restoreSnapshot(root, commit);
  vscode.window.showInformationMessage(`Stack Diff: restored ${files.length} file(s) from ${picked.label}.`);
}

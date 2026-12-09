import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Change, UNTRACKED } from '../core/changes';
import { relInside } from '../core/paths';
import { BaseContentProvider } from './base-content';
import type { Prefs } from './prefs';
import type { RepoTracker } from './repo-tracker';

interface Built {
  sourceControl: vscode.SourceControl;
  group: vscode.SourceControlResourceGroup;
  /** base ref + sha + gutter on/off. VS Code caches gutter originals, so a change needs a new SourceControl. */
  key: string;
  /** The change list last shown; the tracker keeps the same array while nothing changes. */
  shown: readonly Change[] | undefined;
}

/**
 * The "Stack Diff: <base>" entry in the Source Control panel: the changed
 * files, each opening a diff against the base, and the gutter (quick diff)
 * against the base. View-only: no staging or committing.
 */
export class StackSourceControl implements vscode.Disposable {
  private built: Built | undefined;
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly tracker: RepoTracker,
    private readonly prefs: Prefs,
    /** False for files that belong to a nested repo, which its own tracker handles. */
    private readonly owns: (fsPath: string) => boolean,
  ) {
    this.subscription = tracker.onDidSettle(() => this.render());
  }

  dispose(): void {
    this.subscription.dispose();
    this.built?.sourceControl.dispose();
  }

  private render(): void {
    const { ref, sha, root, changes } = this.tracker;
    if (!ref || !sha) {
      this.built?.sourceControl.dispose();
      this.built = undefined;
      return;
    }
    const gutter = this.prefs.get(root, 'gutter');
    const key = `${sha}|${ref}|${gutter}`;
    if (this.built?.key !== key) {
      this.built?.sourceControl.dispose();
      this.built = this.create(ref, sha, gutter, key);
    }
    const built = this.built;
    if (built.shown === changes) return;

    built.group.resourceStates = changes.map(({ status, path: rel }) =>
      this.resourceState(status, rel, ref, sha),
    );
    built.sourceControl.count = changes.length;
    built.shown = changes;
  }

  private resourceState(
    status: string,
    rel: string,
    ref: string,
    sha: string,
  ): vscode.SourceControlResourceState {
    const fileUri = vscode.Uri.file(path.join(this.tracker.root, rel));
    const baseUri = BaseContentProvider.uri(this.tracker.root, sha, rel);
    const deleted = status === 'D';
    return {
      resourceUri: fileUri,
      command: deleted
        ? { command: 'vscode.open', title: 'Open base', arguments: [baseUri] }
        : {
            command: 'vscode.diff',
            title: 'Diff',
            arguments: [baseUri, fileUri, `${path.basename(rel)} (${ref} ↔ working tree)`],
          },
      decorations: {
        strikeThrough: deleted,
        faded: deleted,
        tooltip: status === UNTRACKED ? 'untracked' : `${status} since ${ref}`,
      },
    };
  }

  private create(ref: string, sha: string, gutter: boolean, key: string): Built {
    const { root } = this.tracker;
    const sourceControl = vscode.scm.createSourceControl(
      'stackDiff',
      `Stack Diff: ${ref} @ ${sha.slice(0, 7)}`,
      this.tracker.repo.rootUri,
    );
    const group = sourceControl.createResourceGroup('changes', 'Changes since PR base');
    group.hideWhenEmpty = false;
    if (gutter) {
      sourceControl.quickDiffProvider = {
        provideOriginalResource: (uri) => {
          if (uri.scheme !== 'file' || !this.owns(uri.fsPath)) return undefined;
          const rel = relInside(root, uri.fsPath);
          return rel ? BaseContentProvider.uri(root, sha, rel) : undefined;
        },
      };
    }
    return { sourceControl, group, key, shown: undefined };
  }
}

import * as vscode from 'vscode';
import { type BaseMode, baseMode } from '../core/base';
import type { Prefs } from './prefs';
import type { RepoRegistry } from './repo-registry';
import type { RepoTracker } from './repo-tracker';

const MAX_NAME = 12;
const MODE_ICON: Record<BaseMode, string> = { pr: '$(git-compare)', stack: '$(layers)', custom: '$(pin)' };
const MODE_LABEL: Record<BaseMode, string> = {
  pr: 'auto, this PR',
  stack: 'auto, whole PR stack',
  custom: 'custom',
};

/**
 * Bottom-left item for the repo in view: an icon for the mode and the number
 * of changed files (`⇄ 56`, `☰ 58`, `📌 main 12`). Details on hover; click
 * for the menu.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(
    'stackDiff.status',
    vscode.StatusBarAlignment.Left,
    100,
  );
  private readonly subscriptions: vscode.Disposable;

  constructor(
    private readonly registry: RepoRegistry,
    private readonly prefs: Prefs,
  ) {
    this.item.name = 'Stack Diff';
    this.item.command = 'stackDiff.menu';
    const render = () => this.render();
    this.subscriptions = vscode.Disposable.from(
      registry.onDidAdd(render),
      registry.onDidRemove(render),
      registry.onDidChange((tracker) => {
        if (tracker === registry.active()) render();
      }),
      prefs.onDidChange(render),
      vscode.window.onDidChangeActiveTextEditor(render),
    );
  }

  dispose(): void {
    this.subscriptions.dispose();
    this.item.dispose();
  }

  private render(): void {
    const tracker = this.registry.active();
    if (!tracker) {
      this.item.hide();
      return;
    }
    const { text, tooltip } = this.describe(tracker);
    this.item.text = text;
    this.item.tooltip = new vscode.MarkdownString(tooltip, true);
    this.item.show();
  }

  private describe(tracker: RepoTracker): { text: string; tooltip: string } {
    if (tracker.paused) {
      return {
        text: '$(circle-slash)',
        tooltip: '**Stack Diff is paused** in this workspace.\n\nClick to resume or change options.',
      };
    }
    if (tracker.lastError) {
      return {
        text: '$(git-compare) $(warning)',
        tooltip: `**Stack Diff:** ${tracker.lastError}\n\nClick to pick another base or refresh.`,
      };
    }
    if (!tracker.ref || !tracker.sha || tracker.resolving) {
      return { text: '$(git-compare) $(sync~spin)', tooltip: 'Finding the PR base…' };
    }
    const mode = baseMode(this.prefs.get(tracker.root, 'baseRef'), this.prefs.get(tracker.root, 'scope'));
    const text = `${MODE_ICON[mode]}${mode === 'custom' ? ` ${shortName(tracker.ref)}` : ''} ${tracker.count}`;
    const tooltip = [
      `**Comparing against** \`${tracker.ref}\` @ \`${tracker.sha.slice(0, 7)}\``,
      `**Base:** ${MODE_LABEL[mode]}`,
      `**Changed files:** ${tracker.count}`,
      'Click for options.',
    ].join('\n\n');
    return { text, tooltip };
  }
}

/** A short label for a custom base: a commit's first 7 characters, else the last ref segment. */
function shortName(ref: string): string {
  const name = /^[0-9a-f]{40}$/.test(ref)
    ? ref.slice(0, 7)
    : (ref
        .replace(/^origin\//, '')
        .split('/')
        .pop() ?? ref);
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name;
}

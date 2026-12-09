import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  remoteBranches,
  resolveBaseRef,
  resolveCommit,
  type StackCommit,
  stackChain,
  stackCommits,
  verifyRef,
} from '../core/base';
import type { Prefs } from './prefs';
import { separator } from './quick-pick';
import type { RepoTracker } from './repo-tracker';

interface BaseItem extends vscode.QuickPickItem {
  /** The base to use; '' = auto. Undefined for separators. */
  ref?: string;
}

/** What the picker lists; filled in as the slow parts (gh, git log) arrive. */
interface Choices {
  stack: string[];
  commits: StackCommit[];
  /** Commit sha -> the stack branch whose tip it is (a PR boundary). */
  tips: Map<string, string>;
  remotes: string[];
}

function buildItems(choices: Choices, typed: string, current: string): BaseItem[] {
  const { stack, commits, tips, remotes } = choices;
  const items: BaseItem[] = [
    {
      label: '$(sparkle) Auto',
      description: 'PR base via gh, else origin/HEAD, else origin/master',
      ref: '',
    },
  ];
  if (stack.length) {
    items.push(
      separator<BaseItem>('This PR stack, nearest first'),
      ...stack.map((branch, i) => ({
        label: `origin/${branch}`,
        description:
          i === 0 ? "this PR's base" : i === stack.length - 1 ? 'bottom of the stack' : 'in the stack',
        ref: `origin/${branch}`,
      })),
    );
  }
  if (commits.length) {
    items.push(
      separator<BaseItem>('Commits in this stack, newest first: shows what comes after'),
      ...commits.map((commit, i) => ({
        label: `$(git-commit) ${commit.short}  ${commit.subject}`,
        description: [
          i === 0 ? 'HEAD: uncommitted edits only' : '',
          tips.has(commit.sha) ? `tip of ${tips.get(commit.sha)}` : '',
          commit.when,
        ]
          .filter(Boolean)
          .join(' · '),
        ref: commit.sha,
      })),
    );
  }
  const inStack = new Set(stack.map((branch) => `origin/${branch}`));
  const otherRemotes = remotes.filter((remote) => !inStack.has(remote));
  if (otherRemotes.length) {
    items.push(
      separator<BaseItem>('Remote branches, most recent first'),
      ...otherRemotes.map((remote) => ({ label: remote, ref: remote })),
    );
  }
  if (typed && !items.some((item) => item.ref === typed)) {
    items.push(separator<BaseItem>('Custom'), {
      label: `$(edit) Use "${typed}"`,
      ref: typed,
      alwaysShow: true,
    });
  }
  for (const item of items) {
    if (item.ref === current && item.kind !== vscode.QuickPickItemKind.Separator) {
      item.description = `$(check) current${item.description ? ` · ${item.description}` : ''}`;
    }
  }
  return items;
}

async function loadStackCommits(root: string, choices: Choices): Promise<void> {
  const { stack } = choices;
  const trunk = stack.length ? `origin/${stack[stack.length - 1]}` : await resolveBaseRef(root, '', 'stack');
  choices.commits = (await stackCommits(root, trunk)).commits;
  for (const branch of stack.slice(0, -1)) {
    const sha = await resolveCommit(root, `origin/${branch}`);
    if (sha) choices.tips.set(sha, `origin/${branch}`);
  }
}

/**
 * "Change base…": auto, the PR stack's branches, the stack's commits, recent
 * remote branches, or anything typed. Applies the choice to this workspace.
 */
export async function pickBase(tracker: RepoTracker, prefs: Prefs): Promise<void> {
  const { root } = tracker;
  const current = prefs.get(root, 'baseRef');
  const choices: Choices = { stack: [], commits: [], tips: new Map(), remotes: [] };

  const quickPick = vscode.window.createQuickPick<BaseItem>();
  quickPick.title = `Compare ${path.basename(root)} against…`;
  quickPick.placeholder = 'Pick a base, or type any branch, tag or commit';
  quickPick.matchOnDescription = true;
  quickPick.busy = true;
  const render = () => {
    quickPick.items = buildItems(choices, quickPick.value.trim(), current);
  };
  render();
  quickPick.onDidChangeValue(render);
  quickPick.show();

  const loadStack = async () => {
    choices.stack = await stackChain(root).catch(() => []);
    render();
    await loadStackCommits(root, choices);
  };
  Promise.all([
    loadStack().catch(() => undefined),
    remoteBranches(root).then(
      (remotes) => {
        choices.remotes = remotes;
      },
      () => undefined,
    ),
  ]).finally(() => {
    quickPick.busy = false;
    render();
  });

  const choice = await new Promise<BaseItem | undefined>((resolve) => {
    quickPick.onDidAccept(() => resolve(quickPick.selectedItems[0]));
    quickPick.onDidHide(() => resolve(undefined));
  });
  quickPick.dispose();
  if (choice?.ref === undefined) return;
  if (choice.ref && !(await verifyRef(root, choice.ref))) {
    vscode.window.showErrorMessage(
      `Stack Diff: "${choice.ref}" isn't a commit in this repo. Fetch it first?`,
    );
    return;
  }
  await prefs.set(root, { baseRef: choice.ref });
}

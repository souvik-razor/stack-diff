---
name: stack-diff
description: Use when reviewing what a branch, PR or PR stack changes, when the user asks what their VS Code diff view shows, or before and after a git operation that could overwrite uncommitted work. Reads and drives the Stack Diff VS Code extension through the stack-diff CLI, and takes and restores working-tree snapshots.
---

# stack-diff

The user runs the **Stack Diff** VS Code extension. It shows changes against
the PR's base (the merge-base), not HEAD: gutter markers, a Source Control
list and Explorer badges. It follows stacked PRs and can take any branch or
commit as the base. The `stack-diff` CLI reads what it shows and changes it
live. Every command takes `-C <dir>` and `--json`.

## Read (safe, use freely)

```sh
stack-diff status --json        # base ref + sha, mode (pr|stack|custom), count, options
stack-diff files                # "<status>\t<path>"; ? = untracked
git diff $(stack-diff base --sha) -- <path>   # the PR's diff as the user sees it
```

`status` says `vscode: tracking` when the extension has the repo open, and
`not tracking` when the answer was computed from git instead.

## Snapshots (safe, use before risky work)

```sh
stack-diff snapshot             # undo point; "nothing changed" if identical to the last
stack-diff snapshots            # list, newest first
stack-diff snapshot-diff latest # files that differ from the snapshot
```

Take a snapshot before any git command that can overwrite or drop working-tree
changes (`reset --hard`, `checkout`, `switch`, `clean`, `stash`, `restore`,
`rebase`, `merge`, `pull`). The optional hook in this repo does it
automatically.

## Changes the user will see: say what you are doing first

These change the user's VS Code view live. Tell the user before running them.

```sh
stack-diff set-base <ref|auto>  # compare against a branch or commit; auto = follow the PR
stack-diff scope <pr|stack>     # this PR only, or the whole stack
stack-diff pause | resume
stack-diff set <gutter|explorerDecorations|snapshot.enabled> <true|false|default>
stack-diff refresh              # re-check the PR base on GitHub
```

Exit code 3 means VS Code isn't tracking the repo: the change is queued and
applies when it next opens the repo.

## Restore: only with the user's go-ahead

```sh
stack-diff restore latest       # dry run: lists the files it would overwrite
stack-diff restore latest --yes # overwrites the working tree from the snapshot
```

Run the dry run, show the user the file list, and pass `--yes` only after they
agree. `--yes` snapshots the current state first and prints the undo command:
relay it to the user. Staged changes and HEAD are not touched.

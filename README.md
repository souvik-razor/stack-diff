# Stack Diff

Diff against the PR's base (merge-base) instead of HEAD: gutter markers, a
Source Control list and Explorer badges. Follows stacked PRs, takes a custom
base, and keeps working-tree snapshots under `refs/snapshots/`.

Click the status bar item (`⇄ 56`) for options. Choices apply instantly, per
workspace, and are never written into the repo. `stackDiff.*` settings are
the defaults.

## For agents: `stack-diff` CLI

The extension publishes what it shows to `<git-dir>/stack-diff/state.json`
and applies changes written to `<git-dir>/stack-diff/control.json`. Both
live in the git dir (per worktree), so they never show in `git status`. The
CLI wraps them:

```sh
stack-diff status                 # base, mode, changed-file count, options
stack-diff files                  # "<status>\t<path>" vs the base
git diff $(stack-diff base --sha) # the PR's full diff, as VS Code shows it
stack-diff set-base origin/main   # VS Code switches live; "auto" = follow the PR
stack-diff scope stack            # whole PR stack
stack-diff snapshot               # undo point before something risky
stack-diff restore latest --yes   # put it back (snapshots the current state first)
```

Every command takes `--json` and `-C <dir>`. Run `stack-diff help` for all
of them. Exit code 3 means VS Code isn't tracking the repo: the change is
queued and applied when VS Code next opens it. Read commands and snapshots
work without VS Code.

`control.json` by hand: `{"baseRef": "origin/main", "requestId": "x"}`.
Keys: `baseRef`, `scope` (`pr`|`stack`), `paused`, `gutter`,
`explorerDecorations`, `snapshot.enabled`; `null` resets a key to the user's
setting. `action`: `refresh` or `snapshot`. All-or-nothing; the outcome is in
`state.json` → `lastControl`.

## Install / update

```sh
cd ~/work/stack-diff
node test.js
npx @vscode/vsce package --allow-missing-repository --skip-license
code --install-extension stack-diff-<version>.vsix --force
ln -sf ~/work/stack-diff/cli.js ~/.local/bin/stack-diff   # CLI, once
```

Bump `version` in `package.json` before packaging an update.

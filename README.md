# Stack Diff

See everything your PR changes, right in the editor, not just what you
haven't committed yet.

VS Code's git view compares against `HEAD`, so once you commit, your changes
vanish from the gutter. Stack Diff compares against the **PR's base** (the
merge-base) instead:

- **Gutter markers** for every line the PR touches, plus your uncommitted edits
- **Source Control list** of every changed file; click one for a side-by-side diff
- **Explorer badges** (M / A / D / U) with parent folders tinted
- **Stacked PRs**: diff one PR, or the whole stack down to `main`
- **Any base**: a branch, a commit in the stack, a tag
- **Snapshots** of the working tree after each save, to undo a bad `reset --hard`
- **A CLI for agents** (Claude Code, Codex, scripts) to read and drive all of it

Everything is configurable from the status bar, live, without reloading VS Code.

---

## Requirements

| Tool                                                 | Why                                      | Required?                                                               |
| ---------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------- |
| VS Code 1.85+                                        | Runs the extension                       | Yes                                                                     |
| git                                                  | Everything                               | Yes                                                                     |
| [GitHub CLI](https://cli.github.com) `gh`, logged in | Finds the PR's base and the stack        | Recommended. Without it the base is `origin/HEAD`, else `origin/master` |
| Node.js 18+ | Building from source; the `stack-diff` CLI and the Claude hook | Only to build or use the CLI |

## Install

### 1. The extension

From the latest [GitHub Release](https://github.com/souvik-razor/stack-diff/releases):

```sh
gh release download -R souvik-razor/stack-diff -p '*.vsix'   # or download it from the Releases page
code --install-extension stack-diff-*.vsix
```

Or build it from source (Node.js 18+):

```sh
git clone https://github.com/souvik-razor/stack-diff.git ~/stack-diff
cd ~/stack-diff
npm install
npm run compile                   # type-check, lint, bundle to dist/
npm test                          # optional self-check
npm run vsix                      # production build + stack-diff-<version>.vsix
code --install-extension stack-diff-*.vsix --force
```

New installs usually start without a reload. If the status bar item doesn't
appear, run **Developer: Restart Extension Host**. It keeps your windows,
editors and terminals open.

### 2. The CLI (optional, for agents and scripts)

From a release: a single file that runs on Node.js 18+, nothing else needed.

```sh
gh release download -R souvik-razor/stack-diff -p 'stack-diff-cli.js'
install -m 755 stack-diff-cli.js ~/.local/bin/stack-diff   # any directory on your PATH
stack-diff help
```

From a source build (step 1), link it instead, so `git pull && npm run compile`
updates it:

```sh
ln -sf ~/stack-diff/dist/cli.js ~/.local/bin/stack-diff
```

The Claude hook ships the same way, as `stack-diff-claude-hook.js` in each
release.

## Use

Open a git repo. The status bar (bottom left) shows the mode and the number of
changed files:

| Status bar   | Meaning                                            |
| ------------ | -------------------------------------------------- |
| `⇄ 56`       | Comparing against this PR's base, 56 files changed |
| `☰ 58`      | Whole PR stack                                     |
| `📌 main 12` | Custom base you picked                             |
| `⇄ ⟳`        | Finding the base                                   |
| `⇄ ⚠`        | Problem; hover for the reason                      |
| `⊘`          | Paused in this workspace                           |

Hover for the base and its commit. **Click for the menu:**

- **Pause / Resume** for this workspace
- **Base: … → Change base…** picks from:
  - Auto (follow the PR)
  - The PR stack's branches
  - **The commits in the stack**: pick one to see everything after it
  - Recent remote branches
  - Anything you type: branch, tag or commit
- **Scope**: this PR only, or the whole stack
- **Gutter markers**, **Explorer badges**, **Auto-snapshot**: on/off
- **Snapshot now**, **Compare / restore snapshot…**
- **Refresh**: re-check the PR base on GitHub, e.g. after the PR was retargeted
- **Reset this workspace to settings**

In the Source Control panel the extension appears as a second entry for the
same repo, **"Stack Diff: origin/…"**, next to VS Code's own **Git** entry.
Git shows changes against `HEAD`; Stack Diff shows changes against the base.
Staging and committing stay in the Git entry. Stack Diff's entry is view-only.

### How the base is chosen

```
 your branch ──PR──▶ base branch ──PR──▶ … ──▶ main (no PR)
 scope "pr":    diff against the first base branch
 scope "stack": follow base branches while they have open PRs; diff against the last
 custom base:   whatever you picked
```

The diff always starts at `merge-base(HEAD, base)`, as GitHub's PR view does,
so new commits on the base branch don't show up as your changes. The "after"
side is always your working tree, so the gutter matches what's in the editor.

### Settings

Menu choices apply to the current workspace only and are stored in VS Code,
never in the repo. These settings are the defaults for every workspace:

| Setting                         | Default |                                                |
| ------------------------------- | ------- | ---------------------------------------------- |
| `stackDiff.baseRef`             | `""`    | A fixed base, e.g. `origin/main`. Empty = auto |
| `stackDiff.scope`               | `pr`    | `pr` or `stack`                                |
| `stackDiff.gutter`              | `true`  | Gutter markers                                 |
| `stackDiff.explorerDecorations` | `true`  | Explorer badges                                |
| `stackDiff.snapshot.enabled`    | `true`  | Snapshot 30 s after the last save              |
| `stackDiff.snapshot.keep`       | `50`    | Snapshots kept per worktree                    |

### Snapshots

30 seconds after your last save, Stack Diff commits the whole working tree
(tracked, staged and untracked files, but not `.gitignore`'d ones) to
`refs/snapshots/<worktree>/<time>`. It skips the snapshot if nothing changed.

- Your branch, `HEAD`, the index and your files are never touched.
- Snapshots stay local: `git push` doesn't send refs outside `refs/heads` and
  `refs/tags`.
- **Compare / restore snapshot…** opens the differences, or puts the files
  back. A restore snapshots your current state first, so you can undo it.
- Snapshots live in the repo's `.git`. Deleting the clone deletes them.
  VS Code's own **Local History** (Timeline view) is kept outside the repo.

## Agents: CLI and Claude Code

The extension publishes what it shows to `<git-dir>/stack-diff/state.json`.
It watches `<git-dir>/stack-diff/control.json` and applies changes written
there. Both files are in the git dir, per worktree, so they never appear in
`git status`.

```
 agent ── stack-diff status|files|base ── reads ──▶ state.json   ◀── extension writes
 agent ── stack-diff set-base|scope|… ── writes ─▶ control.json ──▶ extension applies live,
                                                                     confirms in state.json
 agent ── stack-diff snapshot|restore ──────────▶ refs/snapshots/   (plain git, no VS Code needed)
```

### CLI

```sh
stack-diff status                   # base, mode, changed-file count, options
stack-diff files                    # "<status>\t<path>"; ? = untracked
git diff $(stack-diff base --sha)   # the full diff, as the editor shows it
stack-diff set-base origin/main     # changes the editor's view live; "auto" = follow the PR
stack-diff scope stack              # whole PR stack
stack-diff pause | resume
stack-diff set gutter false         # gutter | explorerDecorations | snapshot.enabled; true|false|default
stack-diff refresh
stack-diff snapshot                 # undo point
stack-diff snapshots
stack-diff snapshot-diff latest
stack-diff restore latest           # dry run: lists the files it would overwrite
stack-diff restore latest --yes     # restore; snapshots the current state first
```

- Every command takes `-C <dir>` and `--json`.
- Change commands wait up to 10 s for VS Code to confirm.
- **Exit code 3** = VS Code isn't tracking the repo. The change is queued and
  applies when VS Code next opens the repo.
- Read commands and snapshots work with VS Code closed. Without VS Code, the
  base is computed from git with the options VS Code last used.

`control.json` by hand, e.g. from another tool:

```json
{ "baseRef": "origin/main", "scope": "stack", "gutter": null, "action": "refresh", "requestId": "any-id" }
```

- **Keys:** `baseRef`, `scope` (`pr`|`stack`), `paused`, `gutter`,
  `explorerDecorations`, `snapshot.enabled`.
- `null` resets a key to the user's setting.
- **`action`:** `refresh` or `snapshot`.
- All-or-nothing: unknown keys, wrong types, or a base that isn't a commit
  reject the whole request.
- The outcome appears in `state.json` → `lastControl` with your `requestId`.

### Claude Code setup

Both pieces are in [`claude/`](claude). Install either one or both.

**1. Skill: teaches Claude the CLI and when to ask first**

```sh
mkdir -p ~/.claude/skills
ln -sf ~/stack-diff/claude/skills/stack-diff ~/.claude/skills/stack-diff
```

Claude then uses `stack-diff` to:

- review what a PR or stack changes
- snapshot before risky git commands
- announce changes it makes to your editor view
- ask before restoring

**2. Hook: automatic snapshot before risky git commands (optional)**

Before Claude runs `git reset --hard`, `checkout`, `switch`, `clean`, `stash`,
`restore`, `rebase`, `merge`, `pull`, `cherry-pick`, `revert` or `am`, the hook
snapshots the working tree. It shows you the undo command. It never blocks the
command: if anything fails, the command runs anyway.

It only acts on the repo Claude's session is in. For `git -C <other repo> …`
it does nothing, because the hook runs before you approve the command, and
running git in a folder named by the command could execute that repo's
config. It also only counts `git` where a command starts, not inside an
`echo`, a `grep` pattern or a commit message.

Add to `~/.claude/settings.json`, merging with any `hooks` you already have:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/stack-diff/dist/claude-hook.js\"",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

Use the path where you cloned the repo. To undo what a git command did to
your files:

```sh
stack-diff restore latest           # see what would come back
stack-diff restore latest --yes
```

### Other agents (Codex, Cursor, …)

Install the CLI, then add this to the project's `AGENTS.md` (or the agent's
instructions):

```md
This repo uses Stack Diff. `stack-diff status --json` and `stack-diff files` show
what the branch/PR stack changes; `git diff $(stack-diff base --sha)` is the full
diff. Run `stack-diff snapshot` before any git command that can overwrite or drop
working-tree changes. Never run `stack-diff restore … --yes` without the user's OK.
Say so before running `stack-diff set-base`, `scope`, `pause` or `set`, because they
change the user's editor view.
```

## Update

```sh
cd ~/stack-diff && git pull && npm install && npm run compile
npm run vsix
code --install-extension stack-diff-*.vsix --force
```

Then **Developer: Restart Extension Host**. The CLI, skill and hook update
with the `git pull` and `npm run compile`. From releases: download the new
files and install them the same way as the first time.

## Releasing

1. Bump `version` in `package.json` and commit.
2. Tag and push: `git tag v0.2.1 && git push origin v0.2.1`.

The [Release workflow](.github/workflows/release.yml) checks the tag matches
`package.json`, runs the checks and tests, and publishes a GitHub Release with
`stack-diff-<version>.vsix`, `stack-diff-cli.js` and
`stack-diff-claude-hook.js`. [CI](.github/workflows/ci.yml) runs the same
checks and packaging on every push to `main` and every pull request.

## Uninstall

```sh
code --uninstall-extension local.stack-diff
rm ~/.local/bin/stack-diff ~/.claude/skills/stack-diff   # if you installed them
# and remove the PreToolUse hook entry from ~/.claude/settings.json
```

Per repo, if you want the leftovers gone:

```sh
git for-each-ref --format='%(refname)' refs/snapshots | xargs -n1 git update-ref -d   # snapshots
rm -rf "$(git rev-parse --absolute-git-dir)/stack-diff"                              # agent state
```

## Development

TypeScript, bundled with esbuild, linted and formatted with Biome. The layout
follows Microsoft's [extension samples](https://github.com/microsoft/vscode-extension-samples)
(`esbuild-sample`, `source-control-sample`).

```sh
npm install
npm run compile      # type-check + lint + bundle to dist/
npm run watch        # rebuild on change
npm test             # compiles tests to out/, runs them with node --test
npm run lint         # Biome; `npm run format` fixes what it can
npm run package      # production bundle
npm run vsix         # production bundle + .vsix
```

Press **F5** in VS Code to open an Extension Development Host with the
extension loaded and rebuilt on save. **Developer: Reload Window** in that
window picks up changes without touching your main VS Code window.

| Path                | What                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------- |
| `src/core/`         | git/gh logic shared by the extension, the CLI and the hook. No VS Code imports        |
| `src/extension/`    | One class per concern: repo tracker, Source Control, badges, status bar, menu, base picker, snapshots, agent control |
| `src/cli/`          | `stack-diff` CLI: argument parsing in `main.ts`, one file per command group           |
| `src/claude-hook/`  | Claude Code hook                                                                      |
| `test/`             | `node --test` suites per area, sharing a throwaway-repo helper                        |
| `claude/skills/`    | Claude Code skill                                                                     |
| `esbuild.js`        | Bundles `dist/extension.js`, `dist/cli.js`, `dist/claude-hook.js`                     |
| `docs/specs/`       | Design notes                                                                          |

## Limits

- Renames show as a delete plus an add.
- Binary files and files over 64 MB have no gutter diff.
- Fork PRs, or a remote not named `origin`: set the base yourself.
- A repo opened through a symlinked path gets no gutter markers.
- The "after" side is always the working tree. A fixed commit-to-commit range
  isn't supported yet.

## License

[MIT](LICENSE)

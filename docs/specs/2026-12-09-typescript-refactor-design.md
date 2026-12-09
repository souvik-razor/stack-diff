# Stack Diff 0.2.0: TypeScript rewrite

## Problem

Stack Diff works, but the code is hard to read and change. `extension.js` is
one ~700-line file that mixes repo tracking, gutter, Source Control list,
Explorer badges, status bar, menu, base picker, snapshot UI and agent
control. `lib.js` mixes git calls, base resolution, snapshots and the agent
file format. `cli.js` is one large switch. `test.js` is one long async block.
There are no types, no lint and no consistent style.

## Goals

- TypeScript with strict type checking.
- Small modules, each with one job, following Microsoft's
  [vscode-extension-samples](https://github.com/microsoft/vscode-extension-samples),
  in particular `esbuild-sample` and `source-control-sample`.
- Tests split per area, at least as thorough as today's `test.js`.
- A standard developer loop: one command to build, check, test and package;
  F5 to try it.

## Non-goals

- New features: the head option, rename detection and the like.
- Tests that run inside VS Code (`@vscode/test-electron`). Deferred.
- Publishing to the Marketplace.

## Requirements

- **R1** Behavior is unchanged. This covers features, `stackDiff.*` settings,
  command IDs and titles, CLI commands, flags, output and exit codes,
  `state.json`/`control.json` schema and location, and the `refs/snapshots/`
  layout. Existing installs and docs keep working.
- **R2** All source is TypeScript under `src/` with `strict: true`.
  `tsc --noEmit` passes with no errors.
- **R3** esbuild bundles three entry points into `dist/`: `extension.js`,
  `cli.js` and `claude-hook.js`. The bundles are CommonJS for Node, with
  `vscode` external. They have source maps in development and are minified
  with `--production`. An `--watch` mode is available. This is modeled on
  `esbuild-sample/esbuild.js`.
- **R4** Biome lints and formats. `npm run lint` passes with no errors.
- **R5** npm scripts use the samples' names: `compile`, `watch`, `package`,
  `check-types`, `lint`, `compile-tests`, `test`. `vscode:prepublish` runs
  `package`, so `vsce package` builds the production bundle itself.
- **R6** `.vscode/launch.json` ("Run Extension") and `tasks.json` (esbuild
  and tsc watch) make F5 open an Extension Development Host that rebuilds on
  save.
- **R7** Code that doesn't need VS Code lives in a core layer with no
  `vscode` import. The extension, CLI and hook all use it.
- **R8** Extension code is shaped like `source-control-sample`. Each concern
  is one class that implements `vscode.Disposable`. Events use private
  `EventEmitter`s. Everything is registered in `context.subscriptions`.
- **R9** `tsc` compiles the tests to `out/`, and `node --test` runs them.
  They are split per area and share a throwaway-repo helper. They cover at
  least what `test.js` covers today.
- **R10** `dist/`, `out/` and `node_modules/` are in `.gitignore`.
  `.vscodeignore` ships only `dist/extension.js` (plus `package.json`,
  README, LICENSE): no `src/`, maps, configs, CLI or hook bundles.
- **R11** The README install, update and development steps include
  `npm install && npm run compile`. The CLI and hook paths point to `dist/`.
- **R12** Version `0.2.0`.

## Approach

esbuild bundles and `tsc` type-checks, as in `esbuild-sample`. We chose this
over plain `tsc` output, which ships many files and is slower to start, and
over JSDoc on JavaScript, which isn't TypeScript and doesn't fix readability.
Biome was chosen over the samples' ESLint for one fast tool covering both
lint and format. That was the user's call.

## Components

```
src/
  core/                 no vscode import (R7)
    git.ts              run git/gh with arguments as a list; typed errors
    base.ts             PR base, stack chain, resolve base ref, stack commits, verify ref
    changes.ts          changed files vs a commit (name-status + untracked)
    snapshots.ts        take, list, prune, diff, restore
    shared-state.ts     state.json/control.json types, paths, atomic write, control validation
  extension/
    extension.ts        activate(): builds the pieces below, registers commands
    repo-tracker.ts     one per repo: resolves base, holds the change list, publishes state
    base-content.ts     TextDocumentContentProvider for the base version of a file
    source-control.ts   the "Stack Diff: …" entry, change list, quick diff (gutter)
    decorations.ts      Explorer badges
    status-bar.ts       status bar item
    menu.ts             options menu
    base-picker.ts      Change base… picker
    snapshot-ui.ts      snapshot now / compare / restore
    agent-control.ts    watches control.json, applies it, acks
    prefs.ts            per-workspace choices over settings
  cli/
    main.ts             argument parsing, output, exit codes
    commands/*.ts       one file per command group: read, control, snapshots
  claude-hook.ts        PreToolUse hook
test/
  helpers/repo.ts       throwaway repo
  core/*.test.ts, cli.test.ts, claude-hook.test.ts
esbuild.js, biome.json, tsconfig.json, .vscode/{launch,tasks}.json
```

Each extension class depends on core plus the classes handed to its
constructor. None of them reaches into another's internals.

## Data flow

This is unchanged from 0.1.0 (R1). The repo tracker reacts to git state
changes. It resolves the base, which calls `gh` only when the branch,
settings or choices change, then computes the changes and notifies its
listeners: source control, decorations and status bar. It also writes
`state.json`. Agent control reads `control.json`, updates prefs and asks the
tracker to refresh.

## Error handling

Core functions throw typed errors with a short message. The extension shows
the first line once per failure streak, as it does today. The CLI maps errors
to exit code 1 and "queued" to exit code 3. The hook swallows every error and
exits 0.

## Testing

The same scenarios as `test.js`:

- parsers
- stack walk
- verifying refs
- snapshots: capture, skip unchanged, prune, restore, diff with untracked
  files
- control validation
- CLI: reads without VS Code, queueing, acks from a faked extension, restore
  safety
- hook: matching risky commands, snapshot, exit 0

Run against `out/` with `node --test`. Not covered automatically: UI wiring
inside VS Code (deferred to `@vscode/test-electron`). It gets checked by
hand with F5.

## Assumptions

- Node 18+ for the CLI and hook. Development uses the local Node (26).
- Someone with npm registry access runs `npm install` once. The agent's
  permission check may block it.

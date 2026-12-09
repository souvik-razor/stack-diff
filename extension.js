const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
  git, resolveBaseRef, stackChain, remoteBranches, verifyRef, stackCommits,
  parseNameStatus, relInside, snapshot, listSnapshots, snapshotDiff,
  stateDirOf, readJson, writeJsonAtomic, validateControl,
} = require('./lib');

const SCHEME = 'stack-diff-base';
const SNAPSHOT_DELAY_MS = 30_000; // after the last save

// Uri whose content is the file as it was at `sha`.
function baseUri(root, sha, rel) {
  return vscode.Uri.from({ scheme: SCHEME, path: '/' + rel, query: JSON.stringify({ root, sha, rel }) });
}

// Choices made from the menu, per repo, kept in VS Code's workspace storage:
// they apply instantly and never write a file into the repo. A key not set
// here falls back to the user's settings (stackDiff.*).
class Prefs {
  constructor(memento) { this.m = memento; }
  all(root) { return this.m.get(`prefs:${root}`, {}); }
  has(root, key) { return key in this.all(root); }
  get(root, key, fallback) {
    const o = this.all(root);
    return key in o ? o[key] : vscode.workspace.getConfiguration('stackDiff').get(key, fallback);
  }
  set(root, key, value) { return this.m.update(`prefs:${root}`, { ...this.all(root), [key]: value }); }
  unset(root, key) {
    const o = { ...this.all(root) };
    delete o[key];
    return this.m.update(`prefs:${root}`, Object.keys(o).length ? o : undefined);
  }
  clear(root) { return this.m.update(`prefs:${root}`, undefined); }
}

class Tracker {
  // hooks: owns(fsPath), onDecorations(uris), onChange(tracker), prefs, applyControl(tracker)
  constructor(repo, hooks) {
    this.repo = repo;
    this.root = repo.rootUri.fsPath;
    this.hooks = hooks;
    this.gen = 0;
    this.count = 0;
    this.warned = false;
    this.statusByPath = new Map(); // fsPath -> status letter, for Explorer badges
    this.sub = repo.state.onDidChange(() => this.schedule());
    this.initShared().catch((e) => console.error('[stack-diff] state dir', this.root, e));
    this.schedule();
  }

  // Agents talk to us through <git-dir>/stack-diff/: we write state.json,
  // they write control.json. Apply anything already waiting, then watch.
  async initShared() {
    this.stateDir = await stateDirOf(this.root);
    await fs.promises.mkdir(this.stateDir, { recursive: true });
    if (this.disposed) return;
    this.watcher = fs.watch(this.stateDir, (_event, name) => {
      if (name !== 'control.json') return;
      clearTimeout(this.controlTimer);
      this.controlTimer = setTimeout(() => this.hooks.applyControl(this), 100);
    });
    await this.hooks.applyControl(this);
  }

  // What VS Code shows, for agents. `basedOnRequest` is the last control
  // request applied before this view was computed, so a CLI waiting on its
  // request knows the result reflects it.
  async writeState(basedOnRequest = this.basedOn) {
    if (!this.stateDir || this.disposed) return;
    this.basedOn = basedOnRequest;
    const snaps = await listSnapshots(this.root).catch(() => []);
    const opt = (k, fb) => this.opt(k, fb);
    const custom = !!opt('baseRef', '');
    await writeJsonAtomic(path.join(this.stateDir, 'state.json'), {
      version: 1,
      root: this.root,
      pid: process.pid, // extension host; alive = VS Code is tracking this repo
      updatedAt: new Date().toISOString(),
      head: this.repo.state.HEAD?.commit ?? null,
      branch: this.repo.state.HEAD?.name ?? null,
      paused: !!opt('paused', false),
      base: this.ref && this.sha
        ? { ref: this.ref, sha: this.sha, mode: custom ? 'custom' : opt('scope', 'pr') === 'stack' ? 'stack' : 'pr' }
        : null,
      error: this.lastError ?? null,
      count: this.count,
      files: [...this.statusByPath].map(([p, status]) => ({ status, path: relInside(this.root, p) })),
      options: {
        baseRef: opt('baseRef', ''),
        scope: opt('scope', 'pr'),
        gutter: opt('gutter', true),
        explorerDecorations: opt('explorerDecorations', true),
        'snapshot.enabled': opt('snapshot.enabled', true),
        'snapshot.keep': opt('snapshot.keep', 50),
        setHere: Object.keys(this.hooks.prefs.all(this.root)), // the rest come from settings
      },
      latestSnapshot: snaps[0] ? { ref: snaps[0].ref, commit: snaps[0].commit, at: snaps[0].subject.replace('snapshot ', '') } : null,
      lastControl: this.lastControl ?? null,
      basedOnRequest: basedOnRequest ?? null,
    });
  }

  opt(key, fallback) { return this.hooks.prefs.get(this.root, key, fallback); }
  changed() { this.hooks.onChange(this); }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.update().catch((e) => this.fail(e)), 300);
  }

  // Force the next update to re-ask gh (base, scope, pause, Refresh).
  invalidate() {
    this.refKey = undefined;
    this.sha = undefined;
    this.schedule();
  }

  fail(e) {
    if (this.disposed) return;
    console.error('[stack-diff]', this.root, e);
    this.resolving = false;
    this.lastError = e.message.split('\n')[0];
    this.changed();
    this.writeState(this.pendingRequest).catch((err) => console.error('[stack-diff] state', err));
    if (!this.warned) {
      this.warned = true;
      vscode.window.showWarningMessage(`Stack Diff: ${this.lastError}`);
    }
  }

  stop() {
    this.sc?.dispose();
    this.sc = undefined;
    this.sha = this.ref = this.refKey = this.lastError = undefined;
    this.count = 0;
    this.setDecorations(new Map());
  }

  async update() {
    // A slow gh/git call can outlive the next state change; only the newest
    // run may touch the UI.
    const gen = ++this.gen;
    const stale = () => gen !== this.gen || this.disposed;
    const request = this.lastControl?.requestId;
    this.pendingRequest = request;
    const publish = () => this.writeState(request).catch((e) => console.error('[stack-diff] state', e));

    if (this.opt('paused', false)) {
      this.stop();
      this.changed();
      return publish();
    }

    // gh is a network call (~1 s): resolve the base ref only when the
    // branch or base/scope choice changes, not on every save.
    const head = this.repo.state.HEAD;
    const baseRef = this.opt('baseRef', '');
    const scope = this.opt('scope', 'pr');
    const refKey = [head?.name ?? head?.commit, baseRef, scope].join('|');
    let ref = this.ref;
    if (refKey !== this.refKey || !ref) {
      this.resolving = true;
      this.changed();
      ref = await resolveBaseRef(this.root, baseRef, scope);
      if (stale()) return;
    }

    const sha = (await git(this.root, ['merge-base', 'HEAD', ref])).trim();
    if (stale()) return;
    this.refKey = refKey;
    this.resolving = false;

    // VS Code caches the quick diff original per document, so a new base
    // (or gutter on/off) needs a fresh source control.
    const gutter = this.opt('gutter', true);
    if (!this.sc || sha !== this.sha || ref !== this.ref || gutter !== this.gutter) {
      this.sha = sha;
      this.ref = ref;
      this.gutter = gutter;
      this.rebuild();
    }

    const [diff, untracked] = await Promise.all([
      git(this.root, ['diff', '--name-status', '-z', '--no-renames', sha]),
      git(this.root, ['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    if (stale()) return;
    this.renderList(parseNameStatus(diff).concat(
      untracked.split('\0').filter(Boolean).map((rel) => ({ status: '?', rel }))));
    this.lastError = undefined;
    this.warned = false;
    this.changed();
    await publish();
  }

  rebuild() {
    this.sc?.dispose();
    const label = `Stack Diff: ${this.ref} @ ${this.sha.slice(0, 7)}`;
    this.sc = vscode.scm.createSourceControl('stackDiff', label, this.repo.rootUri);
    this.group = this.sc.createResourceGroup('changes', 'Changes since PR base');
    this.group.hideWhenEmpty = false;
    if (!this.gutter) return;
    this.sc.quickDiffProvider = {
      provideOriginalResource: (uri) => {
        if (uri.scheme !== 'file' || !this.hooks.owns(uri.fsPath)) return undefined;
        const rel = relInside(this.root, uri.fsPath);
        return rel ? baseUri(this.root, this.sha, rel) : undefined;
      },
    };
  }

  renderList(entries) {
    this.group.resourceStates = entries.map(({ status, rel }) => {
      const fileUri = vscode.Uri.file(path.join(this.root, rel));
      const original = baseUri(this.root, this.sha, rel);
      const deleted = status === 'D';
      const command = deleted
        ? { command: 'vscode.open', title: 'Open base', arguments: [original] }
        : { command: 'vscode.diff', title: 'Diff', arguments: [original, fileUri, `${path.basename(rel)} (${this.ref} ↔ working tree)`] };
      const what = status === '?' ? 'untracked' : `${status} since ${this.ref}`;
      return { resourceUri: fileUri, command, decorations: { strikeThrough: deleted, faded: deleted, tooltip: what } };
    });
    this.count = entries.length;
    this.sc.count = entries.length;
    this.setDecorations(new Map(entries.map(({ status, rel }) => [path.join(this.root, rel), status])));
  }

  // Tell VS Code only about files whose badge appeared, changed or went away.
  setDecorations(next) {
    const changed = [];
    for (const [p, s] of next) if (this.statusByPath.get(p) !== s) changed.push(p);
    for (const p of this.statusByPath.keys()) if (!next.has(p)) changed.push(p);
    this.statusByPath = next;
    if (changed.length) this.hooks.onDecorations(changed.map((p) => vscode.Uri.file(p)));
  }

  scheduleSnapshot() {
    if (!this.opt('snapshot.enabled', true) || this.opt('paused', false)) return;
    clearTimeout(this.snapTimer);
    this.snapTimer = setTimeout(() => this.takeSnapshot().catch((e) => console.error('[stack-diff] snapshot', this.root, e)), SNAPSHOT_DELAY_MS);
  }

  // One at a time: overlapping runs would race on the prune step.
  async takeSnapshot() {
    clearTimeout(this.snapTimer);
    if (this.snapping) return this.snapping;
    this.snapping = snapshot(this.root, this.opt('snapshot.keep', 50)).finally(() => { this.snapping = undefined; });
    const ref = await this.snapping;
    if (ref) {
      vscode.window.setStatusBarMessage('$(history) Snapshot saved', 2000);
      this.writeState().catch((e) => console.error('[stack-diff] state', e));
    }
    return ref;
  }

  dispose() {
    this.disposed = true;
    this.setDecorations(new Map());
    this.watcher?.close();
    clearTimeout(this.controlTimer);
    clearTimeout(this.timer);
    clearTimeout(this.snapTimer);
    this.sub.dispose();
    this.sc?.dispose();
  }
}

async function activate(context) {
  const prefs = new Prefs(context.workspaceState);

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    provideTextDocumentContent(uri) {
      const { root, sha, rel } = JSON.parse(uri.query);
      // Missing at base (new file) shows as all-added.
      return git(root, ['show', `${sha}:${rel}`]).catch(() => '');
    },
  }));

  const gitExt = vscode.extensions.getExtension('vscode.git');
  const api = (await gitExt.activate()).getAPI(1);
  const trackers = new Map();

  // Nested repos/submodules: a file belongs to the deepest repo containing it,
  // otherwise the outer repo would diff it against a path that isn't there.
  const ownerOf = (fsPath) => {
    let best;
    for (const t of trackers.values()) {
      if (relInside(t.root, fsPath) && (!best || t.root.length > best.root.length)) best = t;
    }
    return best;
  };

  // The repo the user is looking at: active editor's, else the first.
  const activeTracker = () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return (uri?.scheme === 'file' && ownerOf(uri.fsPath)) || trackers.values().next().value;
  };

  // Repo for a command: the active editor's, else the only one, else ask.
  const pickTracker = async () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const owner = uri?.scheme === 'file' && ownerOf(uri.fsPath);
    if (owner) return owner;
    const all = [...trackers.values()];
    if (all.length <= 1) return all[0];
    const pick = await vscode.window.showQuickPick(all.map((t) => ({ label: path.basename(t.root), description: t.root, t })));
    return pick?.t;
  };

  // --- Explorer badges -------------------------------------------------------
  // Same theme colors as git; `propagate` tints parent folders like git does.
  const decoChanged = new vscode.EventEmitter();
  const DECO = {
    M: { letter: 'M', color: 'gitDecoration.modifiedResourceForeground', what: 'modified' },
    A: { letter: 'A', color: 'gitDecoration.addedResourceForeground', what: 'added' },
    D: { letter: 'D', color: 'gitDecoration.deletedResourceForeground', what: 'deleted' },
    '?': { letter: 'U', color: 'gitDecoration.untrackedResourceForeground', what: 'untracked' },
  };
  context.subscriptions.push(decoChanged, vscode.window.registerFileDecorationProvider({
    onDidChangeFileDecorations: decoChanged.event,
    provideFileDecoration(uri) {
      if (uri.scheme !== 'file') return undefined;
      const t = ownerOf(uri.fsPath);
      if (!t || !t.opt('explorerDecorations', true) || !t.statusByPath.has(uri.fsPath)) return undefined;
      const d = DECO[t.statusByPath.get(uri.fsPath)] ?? DECO.M;
      const deco = new vscode.FileDecoration(d.letter, `PR: ${d.what} since ${t.ref}`, new vscode.ThemeColor(d.color));
      deco.propagate = true;
      return deco;
    },
  }));

  // --- Status bar ------------------------------------------------------------
  const status = vscode.window.createStatusBarItem('stackDiff.status', vscode.StatusBarAlignment.Left, 100);
  status.name = 'Stack Diff';
  status.command = 'stackDiff.menu';
  context.subscriptions.push(status);

  const updateStatus = () => {
    const t = activeTracker();
    if (!t) return status.hide();
    const tip = new vscode.MarkdownString('', true);
    if (t.opt('paused', false)) {
      status.text = '$(circle-slash)';
      tip.appendMarkdown('**Stack Diff is paused** in this workspace.\n\nClick to resume or change options.');
    } else if (t.lastError) {
      status.text = '$(git-compare) $(warning)';
      tip.appendMarkdown(`**Stack Diff:** ${t.lastError}\n\nClick to pick another base or refresh.`);
    } else if (!t.ref || t.resolving) {
      status.text = '$(git-compare) $(sync~spin)';
      tip.appendMarkdown('Finding the PR base…');
    } else {
      const custom = !!t.opt('baseRef', '');
      const stack = !custom && t.opt('scope', 'pr') === 'stack';
      // Compact: icon says the mode, number is the changed files; the base
      // name lives in the tooltip. Only a custom base gets a short name.
      if (custom) {
        let short = /^[0-9a-f]{40}$/.test(t.ref) ? t.ref.slice(0, 7) : t.ref.replace(/^origin\//, '').split('/').pop();
        if (short.length > 12) short = short.slice(0, 11) + '…';
        status.text = `$(pin) ${short} ${t.count}`;
      } else {
        status.text = `${stack ? '$(layers)' : '$(git-compare)'} ${t.count}`;
      }
      tip.appendMarkdown([
        `**Comparing against** \`${t.ref}\` @ \`${t.sha.slice(0, 7)}\``,
        `**Base:** ${custom ? 'custom' : stack ? 'auto, whole PR stack' : 'auto, this PR'}`,
        `**Changed files:** ${t.count}`,
        '',
        'Click for options.',
      ].join('\n\n'));
    }
    status.tooltip = tip;
    status.show();
  };

  // --- Applying a choice -----------------------------------------------------
  const setPref = async (t, key, value) => {
    await prefs.set(t.root, key, value);
    if (['baseRef', 'scope', 'paused'].includes(key)) t.invalidate(); else t.schedule(); // update rewrites state.json
    if (key === 'snapshot.enabled' && !value) clearTimeout(t.snapTimer);
    decoChanged.fire(undefined); // undefined = re-ask for every file
    updateStatus();
  };

  // --- control.json from agents ----------------------------------------------
  // All-or-nothing: one bad key and nothing is applied. The outcome goes to
  // state.json as lastControl, echoing the request's requestId.
  const BASE_KEYS = ['baseRef', 'scope', 'paused'];
  const applyControl = async (t) => {
    if (!t.stateDir || t.disposed) return;
    const file = path.join(t.stateDir, 'control.json');
    let raw;
    try {
      raw = await readJson(file);
    } catch (e) {
      raw = e; // unparsable: report it, still consume the file
    }
    if (raw === undefined) return;
    await fs.promises.rm(file, { force: true });

    const c = raw instanceof Error
      ? { set: {}, unset: [], errors: [`control.json is not valid JSON: ${raw.message}`] }
      : validateControl(raw);
    if (c.set.baseRef && !(await verifyRef(t.root, c.set.baseRef))) {
      c.errors.push(`baseRef "${c.set.baseRef}" is not a commit in this repo (fetch it first?)`);
    }
    const ok = c.errors.length === 0;
    const keys = [...Object.keys(c.set), ...c.unset];
    if (ok) {
      for (const k of c.unset) await prefs.unset(t.root, k);
      for (const [k, v] of Object.entries(c.set)) await prefs.set(t.root, k, v);
    }
    t.lastControl = {
      requestId: c.requestId ?? null,
      appliedAt: new Date().toISOString(),
      ok,
      applied: ok ? keys : [],
      action: ok ? c.action ?? null : null,
      errors: c.errors,
    };
    if (ok) {
      if (c.action === 'refresh' || keys.some((k) => BASE_KEYS.includes(k))) t.invalidate(); else t.schedule();
      decoChanged.fire(undefined);
      updateStatus();
      if (c.action === 'snapshot') await t.takeSnapshot().catch((e) => t.lastControl.errors.push(`snapshot: ${e.message.split('\n')[0]}`));
    }
    // Ack now; the update scheduled above writes the resulting view after.
    await t.writeState().catch((e) => console.error('[stack-diff] state', e));
  };

  // --- Base picker -----------------------------------------------------------
  const pickBase = async (t) => {
    const current = t.opt('baseRef', '');
    const qp = vscode.window.createQuickPick();
    qp.title = `Compare ${path.basename(t.root)} against…`;
    qp.placeholder = 'Pick a base, or type any branch, tag or commit';
    qp.matchOnDescription = true;
    qp.busy = true;
    const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
    let stack = [];
    let remotes = [];
    let commits = [];
    let tips = new Map(); // commit sha -> branch whose tip it is (PR boundaries)
    const render = () => {
      const items = [{ label: '$(sparkle) Auto', description: 'PR base via gh, else origin/HEAD, else origin/master', ref: '' }];
      if (stack.length) {
        items.push(sep('This PR stack, nearest first'), ...stack.map((b, i) => ({
          label: `origin/${b}`,
          description: i === 0 ? "this PR's base" : i === stack.length - 1 ? 'bottom of the stack' : 'in the stack',
          ref: `origin/${b}`,
        })));
      }
      if (commits.length) {
        items.push(sep('Commits in this stack, newest first: shows what comes after'), ...commits.map((c, i) => ({
          label: `$(git-commit) ${c.short}  ${c.subject}`,
          description: [i === 0 ? 'HEAD: uncommitted edits only' : '', tips.has(c.sha) ? `tip of ${tips.get(c.sha)}` : '', c.when].filter(Boolean).join(' · '),
          ref: c.sha,
        })));
      }
      const shown = new Set(stack.map((b) => `origin/${b}`));
      const rest = remotes.filter((r) => !shown.has(r));
      if (rest.length) items.push(sep('Remote branches, most recent first'), ...rest.map((r) => ({ label: r, ref: r })));
      const typed = qp.value.trim();
      if (typed && !items.some((i) => i.ref === typed)) items.push(sep('Custom'), { label: `$(edit) Use "${typed}"`, ref: typed, alwaysShow: true });
      for (const i of items) if (i.ref === current && i.kind === undefined) i.description = `$(check) current${i.description ? ' · ' + i.description : ''}`;
      qp.items = items;
    };
    render();
    qp.onDidChangeValue(render);
    qp.show();
    // Commits run from the bottom of the stack (or the default branch when
    // there's no PR) to HEAD; each stack branch's tip marks a PR boundary.
    const loadCommits = async () => {
      stack = await stackChain(t.root).catch(() => []);
      render();
      const trunk = stack.length ? `origin/${stack[stack.length - 1]}` : await resolveBaseRef(t.root, '', 'stack');
      ({ commits } = await stackCommits(t.root, trunk));
      tips = new Map();
      for (const b of stack.slice(0, -1)) {
        const sha = (await git(t.root, ['rev-parse', '--verify', '--quiet', `origin/${b}^{commit}`]).catch(() => '')).trim();
        if (sha) tips.set(sha, `origin/${b}`);
      }
    };
    Promise.all([
      loadCommits().catch(() => {}),
      remoteBranches(t.root).then((r) => { remotes = r; }, () => {}),
    ]).finally(() => { qp.busy = false; render(); });

    const choice = await new Promise((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
    });
    qp.dispose();
    if (!choice || choice.ref === undefined) return;
    if (choice.ref && !(await verifyRef(t.root, choice.ref))) {
      vscode.window.showErrorMessage(`Stack Diff: "${choice.ref}" isn't a commit in this repo. Fetch it first?`);
      return;
    }
    await setPref(t, 'baseRef', choice.ref);
  };

  // --- Snapshots -------------------------------------------------------------
  const snapshotNow = async (t) => {
    const ref = await t.takeSnapshot();
    if (!ref) vscode.window.setStatusBarMessage('Snapshot: nothing changed since the last one', 2000);
  };

  const restoreSnapshot = async (t) => {
    const snaps = await listSnapshots(t.root);
    if (!snaps.length) return vscode.window.showInformationMessage('Stack Diff: no snapshots yet.');

    const snap = await vscode.window.showQuickPick(snaps.map((s) => ({
      label: new Date(s.subject.replace('snapshot ', '')).toLocaleString(),
      description: s.commit.slice(0, 7),
      s,
    })), { placeHolder: 'Snapshot to compare or restore' });
    if (!snap) return;

    await vscode.workspace.saveAll(false); // compare what's on disk with what's in the editors
    const files = await snapshotDiff(t.root, snap.s.commit);
    if (!files.length) return vscode.window.showInformationMessage('Stack Diff: working tree already matches this snapshot.');

    const action = await vscode.window.showQuickPick(
      [{ label: 'Compare', detail: `Open ${files.length} changed file(s): snapshot ↔ working tree` },
        { label: 'Restore all files', detail: 'Overwrite working tree with the snapshot (staged changes and HEAD untouched)' }],
      { placeHolder: `${snap.label}: ${files.length} file(s) differ` });
    if (!action) return;

    if (action.label === 'Compare') {
      const toUri = (rel) => vscode.Uri.file(path.join(t.root, rel));
      return vscode.commands.executeCommand('vscode.changes', `Snapshot ${snap.label} ↔ working tree`,
        files.map((rel) => [toUri(rel), baseUri(t.root, snap.s.commit, rel), toUri(rel)]));
    }

    const ok = await vscode.window.showWarningMessage(
      `Overwrite ${files.length} file(s) with the snapshot from ${snap.label}? Your current state is snapshotted first, so this can be undone.`,
      { modal: true }, 'Restore');
    if (ok !== 'Restore') return;
    await t.takeSnapshot(); // undo point
    // --worktree only: files go back, the index (staged changes) stays.
    await git(t.root, ['restore', `--source=${snap.s.commit}`, '--worktree', '--', '.']);
    vscode.window.showInformationMessage(`Stack Diff: restored ${files.length} file(s) from ${snap.label}.`);
  };

  // --- Menu (status bar click) -----------------------------------------------
  const showMenu = async (t) => {
    t = t ?? await pickTracker();
    if (!t) return;
    const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const onOff = (b) => (b ? 'On' : 'Off');
    const where = (key) => (prefs.has(t.root, key) ? 'this workspace' : 'from settings');
    const toggle = (key, fallback) => () => setPref(t, key, !t.opt(key, fallback));
    const paused = t.opt('paused', false);
    const custom = t.opt('baseRef', '');
    const scope = t.opt('scope', 'pr');

    const items = [
      paused
        ? { label: '$(play) Resume', description: 'turn Stack Diff back on here', run: toggle('paused', false), reopen: true }
        : { label: '$(debug-pause) Pause', description: 'turn Stack Diff off here', run: toggle('paused', false), reopen: true },
      sep('Base'),
      {
        label: `$(git-compare) Base: ${t.ref ?? (paused ? '(paused)' : '…')}`,
        description: custom ? 'custom' : 'auto',
        detail: 'Change base…',
        run: () => pickBase(t),
      },
      {
        label: `$(layers) Scope: ${scope === 'stack' ? 'whole PR stack' : 'this PR only'}`,
        description: custom ? 'not used while a custom base is set' : where('scope'),
        detail: `Switch to ${scope === 'stack' ? 'this PR only' : 'the whole PR stack'}`,
        run: () => setPref(t, 'scope', scope === 'stack' ? 'pr' : 'stack'),
        reopen: true,
      },
      sep('Show'),
      { label: `$(diff) Gutter markers: ${onOff(t.opt('gutter', true))}`, description: where('gutter'), run: toggle('gutter', true), reopen: true },
      { label: `$(files) Explorer badges: ${onOff(t.opt('explorerDecorations', true))}`, description: where('explorerDecorations'), run: toggle('explorerDecorations', true), reopen: true },
      sep('Snapshots'),
      { label: `$(history) Auto-snapshot: ${onOff(t.opt('snapshot.enabled', true))}`, description: `30 s after a save · ${where('snapshot.enabled')}`, run: toggle('snapshot.enabled', true), reopen: true },
      { label: '$(save) Snapshot now', run: () => snapshotNow(t) },
      { label: '$(versions) Compare / restore snapshot…', run: () => restoreSnapshot(t) },
      sep(''),
      { label: '$(refresh) Refresh', description: 're-check the PR base on GitHub', run: () => t.invalidate() },
      ...(Object.keys(prefs.all(t.root)).length
        ? [{ label: '$(discard) Reset this workspace to settings', description: 'drop choices made here', run: async () => { await prefs.clear(t.root); t.invalidate(); decoChanged.fire(undefined); updateStatus(); }, reopen: true }]
        : []),
      { label: '$(gear) Settings (defaults for all workspaces)', run: () => vscode.commands.executeCommand('workbench.action.openSettings', 'stackDiff') },
    ];

    const pick = await vscode.window.showQuickPick(items, {
      title: `Stack Diff · ${path.basename(t.root)}`,
      placeHolder: paused ? 'Paused' : `${t.ref ?? '…'} · ${t.count} changed file(s)`,
    });
    if (!pick?.run) return;
    await pick.run();
    if (pick.reopen) return showMenu(t);
  };

  // --- Wiring ----------------------------------------------------------------
  const open = (repo) => {
    const key = repo.rootUri.toString();
    if (trackers.has(key)) return;
    const t = new Tracker(repo, {
      prefs,
      owns: (fsPath) => ownerOf(fsPath) === t,
      onDecorations: (uris) => decoChanged.fire(uris),
      onChange: (changed) => { if (changed === activeTracker()) updateStatus(); },
      applyControl: (tracker) => applyControl(tracker).catch((e) => console.error('[stack-diff] control', e)),
    });
    trackers.set(key, t);
    updateStatus();
  };
  const close = (repo) => {
    const key = repo.rootUri.toString();
    trackers.get(key)?.dispose();
    trackers.delete(key);
    updateStatus();
  };

  const withTracker = (fn) => async () => {
    const t = await pickTracker();
    if (t) await fn(t);
  };
  const guarded = (fn) => (...args) => Promise.resolve(fn(...args)).catch((e) =>
    vscode.window.showErrorMessage(`Stack Diff: ${e.message.split('\n')[0]}`));

  api.repositories.forEach(open);
  context.subscriptions.push(
    api.onDidOpenRepository(open),
    api.onDidCloseRepository(close),
    vscode.window.onDidChangeActiveTextEditor(updateStatus),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === 'file') ownerOf(doc.uri.fsPath)?.scheduleSnapshot();
    }),
    vscode.commands.registerCommand('stackDiff.menu', guarded(() => showMenu())),
    vscode.commands.registerCommand('stackDiff.setBase', guarded(withTracker(pickBase))),
    vscode.commands.registerCommand('stackDiff.toggleScope', guarded(withTracker((t) =>
      setPref(t, 'scope', t.opt('scope', 'pr') === 'stack' ? 'pr' : 'stack')))),
    vscode.commands.registerCommand('stackDiff.togglePause', guarded(withTracker((t) =>
      setPref(t, 'paused', !t.opt('paused', false))))),
    vscode.commands.registerCommand('stackDiff.refresh', () => trackers.forEach((t) => t.invalidate())),
    vscode.commands.registerCommand('stackDiff.snapshotNow', guarded(withTracker(snapshotNow))),
    vscode.commands.registerCommand('stackDiff.restoreSnapshot', guarded(withTracker(restoreSnapshot))),
    // Settings are the defaults; they apply live too.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('stackDiff')) return;
      trackers.forEach((t) => t.schedule());
      decoChanged.fire(undefined);
      updateStatus();
    }),
    { dispose: () => trackers.forEach((t) => t.dispose()) },
  );
}

module.exports = { activate, deactivate() {} };

import * as vscode from 'vscode';
import { DEFAULT_OPTIONS, type OptionKey, type Options } from '../core/options';

export interface PrefsChange {
  /** The repo whose choices changed, or undefined when a setting changed (all repos). */
  root: string | undefined;
  keys: OptionKey[];
}

const SECTION = 'stackDiff';
const OPTION_KEYS = Object.keys(DEFAULT_OPTIONS) as OptionKey[];

/**
 * Options per repo: choices made from the menu or by agents, kept in VS
 * Code's workspace storage (never in the repo), over the user's
 * `stackDiff.*` settings. Fires when either changes.
 */
export class Prefs implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<PrefsChange>();
  readonly onDidChange = this.changed.event;
  private readonly configListener: vscode.Disposable;

  constructor(private readonly storage: vscode.Memento) {
    this.configListener = vscode.workspace.onDidChangeConfiguration((event) => {
      const keys = OPTION_KEYS.filter((key) => event.affectsConfiguration(`${SECTION}.${key}`));
      if (keys.length) this.changed.fire({ root: undefined, keys });
    });
  }

  /** Choices made in this workspace for `root`; everything else comes from settings. */
  overrides(root: string): Partial<Options> {
    return this.storage.get<Partial<Options>>(this.storageKey(root), {});
  }

  get<K extends OptionKey>(root: string, key: K): Options[K] {
    return this.resolve(this.overrides(root), vscode.workspace.getConfiguration(SECTION), key);
  }

  all(root: string): Options {
    const overrides = this.overrides(root);
    const settings = vscode.workspace.getConfiguration(SECTION);
    return Object.fromEntries(
      OPTION_KEYS.map((key) => [key, this.resolve(overrides, settings, key)]),
    ) as unknown as Options;
  }

  async set(root: string, values: Partial<Options>): Promise<void> {
    await this.write(root, { ...this.overrides(root), ...values }, Object.keys(values) as OptionKey[]);
  }

  async unset(root: string, keys: readonly OptionKey[]): Promise<void> {
    const overrides = { ...this.overrides(root) };
    for (const key of keys) delete overrides[key];
    await this.write(root, overrides, [...keys]);
  }

  async clear(root: string): Promise<void> {
    await this.write(root, {}, Object.keys(this.overrides(root)) as OptionKey[]);
  }

  dispose(): void {
    this.configListener.dispose();
    this.changed.dispose();
  }

  private async write(root: string, overrides: Partial<Options>, keys: OptionKey[]): Promise<void> {
    await this.storage.update(this.storageKey(root), Object.keys(overrides).length ? overrides : undefined);
    if (keys.length) this.changed.fire({ root, keys });
  }

  private resolve<K extends OptionKey>(
    overrides: Partial<Options>,
    settings: vscode.WorkspaceConfiguration,
    key: K,
  ): Options[K] {
    return key in overrides
      ? (overrides[key] as Options[K])
      : settings.get<Options[K]>(key, DEFAULT_OPTIONS[key]);
  }

  private storageKey(root: string): string {
    return `prefs:${root}`;
  }
}

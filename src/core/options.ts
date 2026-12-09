export const SCOPES = ['pr', 'stack'] as const;
export type Scope = (typeof SCOPES)[number];

/** Everything the user can configure, by setting or per workspace. */
export interface Options {
  /** A fixed base ref; empty = follow the PR. */
  baseRef: string;
  scope: Scope;
  /** Per-workspace only; there is no setting for it. */
  paused: boolean;
  gutter: boolean;
  explorerDecorations: boolean;
  'snapshot.enabled': boolean;
  'snapshot.keep': number;
}

export type OptionKey = keyof Options;

export const DEFAULT_OPTIONS: Readonly<Options> = {
  baseRef: '',
  scope: 'pr',
  paused: false,
  gutter: true,
  explorerDecorations: true,
  'snapshot.enabled': true,
  'snapshot.keep': 50,
};

/** Changing one of these means resolving the base again (a gh call). */
export const BASE_KEYS: ReadonlySet<OptionKey> = new Set<OptionKey>(['baseRef', 'scope', 'paused']);

/** What agents may change through control.json. */
export const CONTROL_KEYS = [
  'baseRef',
  'scope',
  'paused',
  'gutter',
  'explorerDecorations',
  'snapshot.enabled',
] as const;
export type ControlKey = (typeof CONTROL_KEYS)[number];

/** The on/off options: settable from the menu, the CLI's `set` and control.json. */
export const TOGGLE_KEYS = ['gutter', 'explorerDecorations', 'snapshot.enabled'] as const;
export type ToggleKey = (typeof TOGGLE_KEYS)[number];

export function isToggleKey(key: string): key is ToggleKey {
  return (TOGGLE_KEYS as readonly string[]).includes(key);
}

export function isScope(value: unknown): value is Scope {
  return (SCOPES as readonly unknown[]).includes(value);
}

export function isControlKey(key: string): key is ControlKey {
  return (CONTROL_KEYS as readonly string[]).includes(key);
}

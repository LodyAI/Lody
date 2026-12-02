export type SidePanelKind =
  | 'files'
  | 'changes'
  | 'pr'
  | 'browser'
  | 'ios-simulator'
  | 'android-emulator'
  | 'session'
  | 'file'
  | 'diff'
  | 'attachment';

export type PersistablePanelInstanceKind =
  | 'files'
  | 'changes'
  | 'pr'
  | 'browser'
  | 'ios-simulator'
  | 'android-emulator';

export type SidePanelCardinality =
  /** At most one tab per session; re-opening focuses the existing tab. */
  | 'singleton'
  /** At most one tab per target key (e.g. file path, diff turn, side session id). */
  | 'keyed'
  /** Unlimited independent instances; the `+` menu always lets users create another. */
  | 'multi';

export type DetachedPanelWindowBoundsDefaults = {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
};

export type SidePanelDefinition<TKind extends SidePanelKind = SidePanelKind> = {
  readonly kind: TKind;
  readonly cardinality: SidePanelCardinality;
  /** Two tabs of splittable kinds can be dragged together to render side by side. */
  readonly splittable: boolean;
  /** Tab can be dragged out of the main window into an independent floating window. */
  readonly detachable: boolean;
  /** Keep the mounted surface alive while hidden so live streams/views survive tab switches. */
  readonly keepMounted: boolean;
  /** Persisted in per-session local storage across reloads. */
  readonly persistable: boolean;
  /** Whether closing a detached floating window should re-dock instead of closing the tab. */
  readonly redockOnDetachedClose: boolean;
  /** Default dimensions when popped out into an independent window. */
  readonly detachedWindowDefaults: DetachedPanelWindowBoundsDefaults;
};

const DEFAULT_WIDE_WINDOW: DetachedPanelWindowBoundsDefaults = {
  width: 960,
  height: 720,
  minWidth: 420,
  minHeight: 360,
};

const DEFAULT_NARROW_WINDOW: DetachedPanelWindowBoundsDefaults = {
  width: 480,
  height: 720,
  minWidth: 340,
  minHeight: 360,
};

const DEFAULT_DEVICE_WINDOW: DetachedPanelWindowBoundsDefaults = {
  width: 460,
  height: 820,
  minWidth: 340,
  minHeight: 520,
};

/**
 * Single declarative registry for every side-panel tab kind.
 *
 * Adding a new tab type starts here: cardinality, split eligibility,
 * pop-out window sizing, persistence, and close behavior are all driven
 * from this table rather than scattered kind checks.
 */
export const SIDE_PANEL_REGISTRY: Readonly<Record<SidePanelKind, SidePanelDefinition>> = {
  files: {
    kind: 'files',
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    keepMounted: false,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  changes: {
    kind: 'changes',
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    keepMounted: false,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  pr: {
    kind: 'pr',
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    keepMounted: false,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  browser: {
    kind: 'browser',
    cardinality: 'multi',
    splittable: false,
    detachable: true,
    keepMounted: true,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  'ios-simulator': {
    kind: 'ios-simulator',
    cardinality: 'multi',
    splittable: true,
    detachable: true,
    keepMounted: true,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_DEVICE_WINDOW,
  },
  'android-emulator': {
    kind: 'android-emulator',
    cardinality: 'multi',
    splittable: true,
    detachable: true,
    keepMounted: true,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_DEVICE_WINDOW,
  },
  session: {
    kind: 'session',
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    keepMounted: true,
    persistable: false,
    // Closing a Side Chat tab permanently deletes the durable child session,
    // so closing its floating OS window re-docks it safely instead.
    redockOnDetachedClose: true,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  file: {
    kind: 'file',
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    keepMounted: true,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  diff: {
    kind: 'diff',
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    keepMounted: true,
    persistable: true,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  attachment: {
    kind: 'attachment',
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    keepMounted: true,
    persistable: false,
    redockOnDetachedClose: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
} as const;

export const PERSISTABLE_PANEL_INSTANCE_KINDS: readonly PersistablePanelInstanceKind[] = [
  'files',
  'changes',
  'pr',
  'browser',
  'ios-simulator',
  'android-emulator',
] as const;

const PERSISTABLE_PANEL_INSTANCE_KIND_SET = new Set<string>(PERSISTABLE_PANEL_INSTANCE_KINDS);

export const getSidePanelDefinition = (kind: SidePanelKind): SidePanelDefinition =>
  SIDE_PANEL_REGISTRY[kind];

export const isPersistablePanelInstanceKind = (
  value: string
): value is PersistablePanelInstanceKind => PERSISTABLE_PANEL_INSTANCE_KIND_SET.has(value);

export const isMultiInstanceSidePanelKind = (kind: SidePanelKind): boolean =>
  SIDE_PANEL_REGISTRY[kind].cardinality === 'multi';

export const isSingletonSidePanelKind = (kind: SidePanelKind): boolean =>
  SIDE_PANEL_REGISTRY[kind].cardinality === 'singleton';

export const isSplittableSidePanelKind = (kind: SidePanelKind): boolean =>
  SIDE_PANEL_REGISTRY[kind].splittable;

export const isDetachableSidePanelKind = (kind: SidePanelKind): boolean =>
  SIDE_PANEL_REGISTRY[kind].detachable;

export const SIDE_SESSION_PANEL_PREFIX = 'side-session:';

export const getSideSessionPanelTabId = (sessionId: string): string =>
  `${SIDE_SESSION_PANEL_PREFIX}${sessionId}`;

export const parseSideSessionPanelTabId = (tabId: string): string | null =>
  tabId.startsWith(SIDE_SESSION_PANEL_PREFIX)
    ? tabId.slice(SIDE_SESSION_PANEL_PREFIX.length)
    : null;

export const isViewerTabId = (tabId: string): boolean =>
  tabId.startsWith('file:') || tabId.startsWith('diff:') || tabId.startsWith('attachment:');

const createInstanceToken = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
};

/**
 * Generates a tab ID for a launchable panel kind.
 *
 * Singleton kinds always return their canonical kind ID (`'files'`, `'changes'`, `'pr'`).
 * Multi-instance kinds generate a fresh unique ID (`'browser:<token>'`, etc.) unless
 * `useLegacyId` is requested for compatibility with an already-existing primary instance.
 */
export const createSidePanelInstanceId = (
  kind: PersistablePanelInstanceKind,
  existingIds: ReadonlySet<string> = new Set()
): string => {
  if (isSingletonSidePanelKind(kind)) {
    return kind;
  }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = `${kind}:${createInstanceToken()}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `${kind}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

/**
 * Resolves the `SidePanelKind` of any tab ID, including legacy bare IDs (`'browser'`,
 * `'ios-simulator'`, `'android-emulator'`) and multi-instance IDs (`'browser:abc123'`).
 */
export const parseSidePanelKindFromId = (tabId: string): SidePanelKind | null => {
  if (tabId.startsWith('file:')) return 'file';
  if (tabId.startsWith('diff:')) return 'diff';
  if (tabId.startsWith('attachment:')) return 'attachment';
  if (tabId.startsWith(SIDE_SESSION_PANEL_PREFIX)) return 'session';
  if (isPersistablePanelInstanceKind(tabId)) return tabId;
  const separatorIndex = tabId.indexOf(':');
  if (separatorIndex > 0) {
    const prefix = tabId.slice(0, separatorIndex);
    if (isPersistablePanelInstanceKind(prefix) && isMultiInstanceSidePanelKind(prefix)) {
      return prefix;
    }
  }
  return null;
};

export const isPanelInstanceTabId = (tabId: string): boolean => {
  const kind = parseSidePanelKindFromId(tabId);
  return kind !== null && isPersistablePanelInstanceKind(kind);
};

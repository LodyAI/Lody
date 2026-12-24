import type { SessionId } from '@lody/shared';

export type SidePanelCardinality = 'singleton' | 'keyed' | 'multi';

export type DetachedPanelWindowBoundsDefaults = {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
};

export type DetachedPanelPersistence = 'workspace' | 'session';

export type SidePanelDefinition = {
  readonly cardinality: SidePanelCardinality;
  readonly splittable: boolean;
  readonly detachable: boolean;
  readonly detachedPersistence: DetachedPanelPersistence;
  readonly persistSelection: boolean;
  readonly redockOnDetachedClose: boolean;
  readonly detachedShortcutPassthrough: boolean;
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

export const SIDE_PANEL_REGISTRY = {
  'sub-conversations': {
    cardinality: 'singleton',
    splittable: false,
    detachable: false,
    detachedPersistence: 'session',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  files: {
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  changes: {
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  pr: {
    cardinality: 'singleton',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  browser: {
    cardinality: 'multi',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: true,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  'ios-simulator': {
    cardinality: 'multi',
    splittable: true,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_DEVICE_WINDOW,
  },
  'android-emulator': {
    cardinality: 'multi',
    splittable: true,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_DEVICE_WINDOW,
  },
  session: {
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    detachedPersistence: 'session',
    persistSelection: true,
    redockOnDetachedClose: true,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  file: {
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  diff: {
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: true,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  attachment: {
    cardinality: 'keyed',
    splittable: false,
    detachable: true,
    detachedPersistence: 'workspace',
    persistSelection: false,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  url: {
    cardinality: 'keyed',
    splittable: false,
    detachable: false,
    detachedPersistence: 'session',
    persistSelection: false,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_WIDE_WINDOW,
  },
  board: {
    cardinality: 'keyed',
    splittable: false,
    detachable: false,
    detachedPersistence: 'session',
    persistSelection: false,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  connectors: {
    cardinality: 'keyed',
    splittable: false,
    detachable: false,
    detachedPersistence: 'session',
    persistSelection: false,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
  memory: {
    cardinality: 'keyed',
    splittable: false,
    detachable: false,
    detachedPersistence: 'session',
    persistSelection: false,
    redockOnDetachedClose: false,
    detachedShortcutPassthrough: false,
    detachedWindowDefaults: DEFAULT_NARROW_WINDOW,
  },
} as const satisfies Record<string, SidePanelDefinition>;

export type SidePanelKind = keyof typeof SIDE_PANEL_REGISTRY;

type KindsMatching<Predicate> = {
  [K in SidePanelKind]: (typeof SIDE_PANEL_REGISTRY)[K] extends Predicate ? K : never;
}[SidePanelKind];

export type SingletonSidePanelKind = KindsMatching<{ cardinality: 'singleton' }>;
export type MultiInstanceSidePanelKind = KindsMatching<{ cardinality: 'multi' }>;
type KeyedSidePanelKind = KindsMatching<{ cardinality: 'keyed' }>;
export type SplittableSidePanelKind = KindsMatching<{ splittable: true }>;
export type WorkspacePersistentDetachedKind = KindsMatching<{ detachedPersistence: 'workspace' }>;
export type SessionScopedDetachedKind = KindsMatching<{
  detachable: true;
  detachedPersistence: 'session';
}>;
export type PersistablePanelInstanceKind = SingletonSidePanelKind | MultiInstanceSidePanelKind;

export type MultiPanelTabId<K extends MultiInstanceSidePanelKind = MultiInstanceSidePanelKind> =
  | K
  | `${K}:${string}`;

export type SplittableSidePanelTabId = MultiPanelTabId<SplittableSidePanelKind>;
export type SideSessionTabId = `side-session:${SessionId}`;
export type ViewerTabKind = Exclude<
  KeyedSidePanelKind,
  'session' | 'board' | 'connectors' | 'memory'
>;
export type ViewerTabId = `${ViewerTabKind | 'pr'}:${string}`;

export type SidePanelInstance =
  | { [K in SingletonSidePanelKind]: { readonly kind: K; readonly id: K } }[SingletonSidePanelKind]
  | {
      [K in MultiInstanceSidePanelKind]: { readonly kind: K; readonly id: MultiPanelTabId<K> };
    }[MultiInstanceSidePanelKind];

export type SidePanelTabId =
  | SingletonSidePanelKind
  | MultiPanelTabId
  | SideSessionTabId
  | ViewerTabId;

type ParsedSingletonPanelTabId = {
  [K in SingletonSidePanelKind]: {
    readonly category: 'singleton';
    readonly kind: K;
    readonly id: K;
  };
}[SingletonSidePanelKind];

type ParsedMultiPanelTabId = {
  [K in MultiInstanceSidePanelKind]: {
    readonly category: 'multi';
    readonly kind: K;
    readonly id: MultiPanelTabId<K>;
    readonly instanceToken: string | null;
  };
}[MultiInstanceSidePanelKind];

export type ParsedSidePanelTabId =
  | ParsedSingletonPanelTabId
  | ParsedMultiPanelTabId
  | {
      readonly category: 'side-session';
      readonly kind: 'session';
      readonly sessionId: SessionId;
    }
  | {
      readonly category: 'viewer';
      readonly kind: ViewerTabKind | 'pr';
      readonly target: string;
    };

export const PERSISTABLE_PANEL_INSTANCE_KINDS = (
  Object.keys(SIDE_PANEL_REGISTRY) as SidePanelKind[]
).filter(
  (kind): kind is PersistablePanelInstanceKind =>
    SIDE_PANEL_REGISTRY[kind].cardinality === 'singleton' ||
    SIDE_PANEL_REGISTRY[kind].cardinality === 'multi'
) as readonly PersistablePanelInstanceKind[];

const PERSISTABLE_PANEL_INSTANCE_KIND_SET = new Set<string>(PERSISTABLE_PANEL_INSTANCE_KINDS);

export const isPersistablePanelInstanceKind = (
  value: string
): value is PersistablePanelInstanceKind => PERSISTABLE_PANEL_INSTANCE_KIND_SET.has(value);

export const isSingletonSidePanelKind = (kind: SidePanelKind): kind is SingletonSidePanelKind =>
  SIDE_PANEL_REGISTRY[kind].cardinality === 'singleton';

export const isMultiInstanceSidePanelKind = (
  kind: SidePanelKind
): kind is MultiInstanceSidePanelKind => SIDE_PANEL_REGISTRY[kind].cardinality === 'multi';

export const isSplittableSidePanelKind = (kind: SidePanelKind): kind is SplittableSidePanelKind =>
  SIDE_PANEL_REGISTRY[kind].splittable;

export const isDetachableSidePanelKind = (
  kind: SidePanelKind
): kind is KindsMatching<{ detachable: true }> => SIDE_PANEL_REGISTRY[kind].detachable;

export const isWorkspacePersistentDetachedKind = (
  kind: SidePanelKind
): kind is WorkspacePersistentDetachedKind =>
  SIDE_PANEL_REGISTRY[kind].detachedPersistence === 'workspace';

export type PersistableSelectionSidePanelKind = KindsMatching<{ persistSelection: true }>;

export const isPersistableSidePanelSelection = (
  kind: SidePanelKind
): kind is PersistableSelectionSidePanelKind => SIDE_PANEL_REGISTRY[kind].persistSelection;

export const filterPersistableSidePanelTabId = (tabId: string | null): string | null => {
  if (!tabId) return null;
  const parsed = parseSidePanelTabId(tabId);
  return parsed && isPersistableSidePanelSelection(parsed.kind) ? tabId : null;
};

export const SIDE_SESSION_PANEL_PREFIX = 'side-session:' as const;

export const getSideSessionPanelTabId = (sessionId: SessionId): SideSessionTabId =>
  `${SIDE_SESSION_PANEL_PREFIX}${sessionId}`;

export const parseSideSessionPanelTabId = (tabId: string): SessionId | null =>
  tabId.startsWith(SIDE_SESSION_PANEL_PREFIX)
    ? (tabId.slice(SIDE_SESSION_PANEL_PREFIX.length) as SessionId)
    : null;

export const isViewerTabId = (tabId: string): tabId is ViewerTabId =>
  tabId.startsWith('file:') ||
  tabId.startsWith('diff:') ||
  tabId.startsWith('attachment:') ||
  tabId.startsWith('pr:') ||
  tabId.startsWith('url:');

export const parseSidePanelTabId = (tabId: string): ParsedSidePanelTabId | null => {
  if (tabId.startsWith('file:')) {
    return { category: 'viewer', kind: 'file', target: tabId.slice(5) };
  }
  if (tabId.startsWith('diff:')) {
    return { category: 'viewer', kind: 'diff', target: tabId.slice(5) };
  }
  if (tabId.startsWith('attachment:')) {
    return { category: 'viewer', kind: 'attachment', target: tabId.slice(11) };
  }
  if (tabId.startsWith('pr:')) {
    return { category: 'viewer', kind: 'pr', target: tabId.slice(3) };
  }
  if (tabId.startsWith('url:')) {
    return { category: 'viewer', kind: 'url', target: tabId.slice(4) };
  }
  if (tabId.startsWith(SIDE_SESSION_PANEL_PREFIX)) {
    const sessionId = tabId.slice(SIDE_SESSION_PANEL_PREFIX.length);
    return sessionId
      ? { category: 'side-session', kind: 'session', sessionId: sessionId as SessionId }
      : null;
  }
  if (isPersistablePanelInstanceKind(tabId)) {
    if (isSingletonSidePanelKind(tabId)) {
      return { category: 'singleton', kind: tabId, id: tabId } as ParsedSingletonPanelTabId;
    }
    return {
      category: 'multi',
      kind: tabId,
      id: tabId,
      instanceToken: null,
    } as ParsedMultiPanelTabId;
  }
  const separatorIndex = tabId.indexOf(':');
  if (separatorIndex > 0) {
    const prefix = tabId.slice(0, separatorIndex);
    const token = tabId.slice(separatorIndex + 1);
    if (token && isPersistablePanelInstanceKind(prefix) && isMultiInstanceSidePanelKind(prefix)) {
      return {
        category: 'multi',
        kind: prefix,
        id: `${prefix}:${token}`,
        instanceToken: token,
      } as ParsedMultiPanelTabId;
    }
  }
  return null;
};

export const parseSidePanelKindFromId = (tabId: string): SidePanelKind | null =>
  parseSidePanelTabId(tabId)?.kind ?? null;

export const isSplittableSidePanelTabId = (tabId: string): tabId is SplittableSidePanelTabId => {
  const parsed = parseSidePanelTabId(tabId);
  return parsed !== null && isSplittableSidePanelKind(parsed.kind);
};

export const normalizeSidePanelInstance = (
  kind: PersistablePanelInstanceKind,
  rawId?: string
): SidePanelInstance => {
  if (isSingletonSidePanelKind(kind)) {
    return { kind, id: kind } as SidePanelInstance;
  }
  const id = rawId && (rawId === kind || rawId.startsWith(`${kind}:`)) ? rawId : kind;
  return { kind, id } as SidePanelInstance;
};

const createInstanceToken = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
};

export const createSidePanelInstance = (
  kind: PersistablePanelInstanceKind,
  existingIds: ReadonlySet<string> = new Set()
): SidePanelInstance => {
  if (isSingletonSidePanelKind(kind)) {
    return { kind, id: kind } as SidePanelInstance;
  }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = `${kind}:${createInstanceToken()}`;
    if (!existingIds.has(candidate)) {
      return { kind, id: candidate } as SidePanelInstance;
    }
  }
  return {
    kind,
    id: `${kind}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  } as SidePanelInstance;
};

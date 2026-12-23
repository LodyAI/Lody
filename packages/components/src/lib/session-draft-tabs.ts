import { windowStorage } from './desktop-window';
import type {
  AcpConfigOptionValue,
  AgentConfigMeta,
  AgentConfigCliType,
  AgentConfigId,
  AgentRole,
  AgentRoleId,
  SessionId,
} from '@lody/shared';
import { isValidSessionImagePathSegment, SessionIdSchema } from '@lody/shared';
import { z } from 'zod';
import {
  filterPersistableSidePanelTabId,
  getSideSessionPanelTabId,
  isPersistablePanelInstanceKind,
  isPersistableSidePanelSelection,
  normalizeSidePanelInstance,
  parseSidePanelTabId,
  PERSISTABLE_PANEL_INSTANCE_KINDS,
  type PersistablePanelInstanceKind,
  type SidePanelInstance,
  type WorkspacePersistentDetachedKind,
} from '@/components/sessions/side-panel/registry';
import {
  getEffectiveSidePanelTabSplit,
  getSidePanelTabStateAfterClose,
  renameSidePanelTabIdInOrder,
  type SidePanelTabSplit,
  type ViewerTab,
} from '@/components/sessions/side-panel/model';

const DRAFT_TAB_PREFIX = 'draft:';
const configOptionValueSchema = z.union([z.string(), z.boolean()]);

const draftSessionTabSchema = z.object({
  id: z.string().startsWith(DRAFT_TAB_PREFIX),
  sessionId: z.string().optional(),
  prompt: z.string(),
  agentConfigId: z.string().optional(),
  agentRoleId: z.string().optional(),
  cliType: z.enum(['builtin', 'registry', 'custom']),
  agentType: z.string(),
  modeId: z.string().nullable(),
  modelId: z.string().nullable(),
  configOptionValues: z.record(z.string(), configOptionValueSchema).optional(),
});
const diffCommentFocusTargetSchema = z.object({
  source: z.enum(['lody', 'github']),
  path: z.string(),
  lineNumber: z.number().int(),
  side: z.enum(['additions', 'deletions']),
  threadId: z.string().optional(),
  githubThreadId: z.number().int().optional(),
});
const persistedViewerTabSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string(),
    type: z.literal('file'),
    filePath: z.string(),
    fileId: z.string().optional(),
    label: z.string(),
    startLine: z.number().int().optional(),
    endLine: z.number().int().optional(),
    focusRequestSeq: z.number().int().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal('diff'),
    turnId: z.string(),
    filePaths: z.array(z.string()),
    focusFilePath: z.string().nullable(),
    focusComment: diffCommentFocusTargetSchema.nullable().optional(),
    focusRequestSeq: z.number().int(),
    mode: z.enum(['conversation', 'base']).optional(),
    label: z.string(),
  }),
]);
const persistedSidePanelKindSchema = z.enum(
  PERSISTABLE_PANEL_INSTANCE_KINDS as [
    PersistablePanelInstanceKind,
    ...PersistablePanelInstanceKind[],
  ]
);
const persistedSidePanelInstanceSchema = z.object({
  id: z.string().min(1),
  kind: persistedSidePanelKindSchema,
});
const persistedSidePanelSplitSchema = z.tuple([z.string().min(1), z.string().min(1)]);

const persistedSidePanelStateSchema = z
  .object({
    open: z.boolean(),
    instances: z.array(persistedSidePanelInstanceSchema).optional(),
    tabOrder: z.array(z.string().min(1)).optional(),
    activeTabId: z.string().min(1).nullable().optional(),
    tab: persistedSidePanelKindSchema.nullable().optional(),
    tabs: z.array(persistedSidePanelKindSchema).optional(),
    sideSessionId: SessionIdSchema.nullable().optional(),
    split: persistedSidePanelSplitSchema.nullable().default(null),
  })
  .transform((state) => {
    const rawInstances =
      state.instances !== undefined
        ? state.instances
        : (state.tabs ?? []).map((kind) => ({ id: kind, kind }));
    const instances: SidePanelInstance[] = [];
    const seenIds = new Set<string>();
    for (const item of rawInstances) {
      const normalized = normalizeSidePanelInstance(item.kind, item.id);
      if (seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      instances.push(normalized);
    }

    const instanceIdList = instances.map((item) => item.id);
    const instanceIds = new Set<string>(instanceIdList);
    const split: SidePanelTabSplit | null = getEffectiveSidePanelTabSplit(
      state.split,
      instanceIdList
    );

    const tabOrder = Array.from(new Set(state.tabOrder ?? instanceIdList));

    const legacyActiveTabId = state.sideSessionId
      ? getSideSessionPanelTabId(state.sideSessionId)
      : state.tab && instanceIds.has(state.tab)
        ? state.tab
        : null;
    const rawActiveTabId =
      state.activeTabId !== undefined ? state.activeTabId : legacyActiveTabId;
    const parsedActive = rawActiveTabId ? parseSidePanelTabId(rawActiveTabId) : null;
    const activeTabId =
      rawActiveTabId &&
      parsedActive &&
      isPersistableSidePanelSelection(parsedActive.kind) &&
      (instanceIds.has(rawActiveTabId) ||
        parsedActive.category === 'side-session' ||
        parsedActive.category === 'viewer')
        ? rawActiveTabId
        : null;

    return {
      open: state.open,
      instances,
      tabOrder,
      activeTabId,
      split,
    };
  });
const persistedLastActiveTabStateSchema = z.object({
  sessionTabId: z.string(),
  viewerTab: persistedViewerTabSchema.nullable(),
  viewerTabs: z.array(persistedViewerTabSchema).optional(),
  sidePanel: persistedSidePanelStateSchema.optional(),
});

export type DraftSessionTabId = `${typeof DRAFT_TAB_PREFIX}${string}`;
export type DraftSessionTab = {
  id: DraftSessionTabId;
  sessionId: SessionId;
  prompt: string;
  agentConfigId?: AgentConfigId;
  /** Role preference for this not-yet-created Session. */
  agentRoleId?: AgentRoleId;
  cliType: AgentConfigCliType;
  agentType: string;
  modeId: string | null;
  modelId: string | null;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
};
export type PersistedViewerTab = z.infer<typeof persistedViewerTabSchema>;
export type PersistedSidePanelTab = PersistablePanelInstanceKind;
export type PersistedSidePanelInstance = SidePanelInstance;
export type PersistedSidePanelState = z.output<typeof persistedSidePanelStateSchema>;
export type PersistedSidePanelStateInput = z.input<typeof persistedSidePanelStateSchema>;
export type PersistedLastActiveTabState = z.output<typeof persistedLastActiveTabStateSchema>;
export type PersistedLastActiveTabStateInput = z.input<typeof persistedLastActiveTabStateSchema>;
type ParsedDraftSessionTab = z.infer<typeof draftSessionTabSchema>;

const createRandomId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const createDraftSessionId = (): SessionId => createRandomId() as SessionId;

const normalizeParsedDraftSessionTab = (draft: ParsedDraftSessionTab): DraftSessionTab => {
  const sessionId = isValidSessionImagePathSegment(draft.sessionId ?? '')
    ? (draft.sessionId as SessionId)
    : createDraftSessionId();
  return {
    ...draft,
    sessionId,
  } as DraftSessionTab;
};

const parseStoredDraftTabs = (raw: string | null): DraftSessionTab[] => {
  if (!raw) {
    return [];
  }
  try {
    const parsed = draftSessionTabSchema.array().safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.map(normalizeParsedDraftSessionTab) : [];
  } catch {
    return [];
  }
};

const getDraftTabsStorageKey = (parentSessionId: SessionId): string =>
  `lody:draft-tabs:${parentSessionId}`;

const getTabOrderStorageKey = (parentSessionId: SessionId): string =>
  `lody:tab-order:${parentSessionId}`;
const getLastActiveTabStorageKey = (parentSessionId: SessionId): string =>
  `lody:last-active-tab:${parentSessionId}`;

export const isDraftSessionTabId = (value: string): value is DraftSessionTabId =>
  typeof value === 'string' && value.startsWith(DRAFT_TAB_PREFIX);

export const createDraftSessionTab = (options: {
  agentConfigId?: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  modeId: string | null;
  modelId: string | null;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
}): DraftSessionTab => {
  return {
    id: `${DRAFT_TAB_PREFIX}${createRandomId()}` as DraftSessionTabId,
    sessionId: createDraftSessionId(),
    prompt: '',
    agentConfigId: options.agentConfigId,
    cliType: options.cliType,
    agentType: options.agentType,
    modeId: options.modeId,
    modelId: options.modelId,
    configOptionValues: options.configOptionValues,
  };
};

/**
 * Apply a Role as a complete new-Session preference to a child-tab draft.
 *
 * A draft tab has not created its Session yet, so unlike an existing Session it
 * may move to the Role's bound Agent Config. Unpinned run-config fields are
 * cleared here so the selected agent's defaults can fill them during the normal
 * ACP reconcile pass; retaining values from the previous agent would make the
 * footer claim the Role while dispatching unrelated settings.
 */
export const buildDraftSessionAgentRolePatch = (
  role: AgentRole,
  agentConfig: AgentConfigMeta
): Partial<DraftSessionTab> | null => {
  if (agentConfig.id !== role.agentConfigId || agentConfig.machineId !== role.machineId) {
    return null;
  }
  return {
    agentRoleId: role.id,
    agentConfigId: agentConfig.id,
    cliType: agentConfig.cliType,
    agentType: agentConfig.agentType,
    modeId: role.runConfig.modeId ?? null,
    modelId: role.runConfig.modelId ?? null,
    configOptionValues: role.runConfig.configOptionValues,
  };
};

export const getDraftTabLabel = (
  draft: Pick<DraftSessionTab, 'prompt'>,
  fallback = 'New Tab'
): string => {
  const firstLine = draft.prompt
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  return firstLine ?? fallback;
};

export const readPersistedDraftTabs = (parentSessionId: SessionId): DraftSessionTab[] => {
  if (typeof window === 'undefined') {
    return [];
  }
  return parseStoredDraftTabs(windowStorage().getItem(getDraftTabsStorageKey(parentSessionId)));
};

export const writePersistedDraftTabs = (
  parentSessionId: SessionId,
  draftTabs: DraftSessionTab[]
): void => {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    const storage = windowStorage();
    const key = getDraftTabsStorageKey(parentSessionId);
    const persistedDraftTabs = draftTabs.filter((draft) => draft.prompt.length > 0);
    if (persistedDraftTabs.length === 0) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify(persistedDraftTabs));
  } catch {
    // ignore
  }
};

export const readStoredTabOrder = (parentSessionId: SessionId): string[] => {
  if (typeof window === 'undefined') {
    return [];
  }

  try {
    const raw = windowStorage().getItem(getTabOrderStorageKey(parentSessionId));
    if (!raw) {
      return [];
    }
    const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
};

export const writeStoredTabOrder = (parentSessionId: SessionId, tabOrder: string[]): void => {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    windowStorage().setItem(getTabOrderStorageKey(parentSessionId), JSON.stringify(tabOrder));
  } catch {
    // ignore
  }
};

export const readStoredLastActiveTabState = (
  parentSessionId: SessionId
): PersistedLastActiveTabState | null => {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const raw = windowStorage().getItem(getLastActiveTabStorageKey(parentSessionId));
    if (!raw) {
      return null;
    }
    const parsed = persistedLastActiveTabStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const writeStoredLastActiveTabState = (
  parentSessionId: SessionId,
  state: PersistedLastActiveTabStateInput
): void => {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    windowStorage().setItem(getLastActiveTabStorageKey(parentSessionId), JSON.stringify(state));
  } catch {
    // ignore
  }
};

export const toPersistedViewerTab = (tab: ViewerTab): PersistedViewerTab | null => {
  if (tab.type === 'attachment') return null;
  if (tab.type === 'file') {
    return {
      id: tab.id,
      type: 'file',
      filePath: tab.filePath,
      ...(tab.fileId === undefined ? {} : { fileId: tab.fileId }),
      label: tab.label,
      ...(tab.startLine === undefined ? {} : { startLine: tab.startLine }),
      ...(tab.endLine === undefined ? {} : { endLine: tab.endLine }),
    };
  }
  return {
    id: tab.id,
    type: 'diff',
    turnId: tab.turnId,
    filePaths: tab.filePaths,
    focusFilePath: tab.focusFilePath,
    ...(tab.focusComment === undefined ? {} : { focusComment: tab.focusComment }),
    focusRequestSeq: tab.focusRequestSeq,
    ...(tab.mode === undefined ? {} : { mode: tab.mode }),
    label: tab.label,
  };
};

/**
 * Updates `lody:last-active-tab:<rootSessionId>` when a detached panel is
 * explicitly closed while its owning `SessionDetail` is unmounted, so returning
 * to that session does not resurrect a tab the user already closed.
 */
export const persistOffSessionDetachedClose = (
  rootSessionId: SessionId,
  tabId: string,
  _kind: WorkspacePersistentDetachedKind
): void => {
  const stored = readStoredLastActiveTabState(rootSessionId);
  if (!stored) return;

  const currentViewerTabs =
    stored.viewerTabs ?? (stored.viewerTab ? [stored.viewerTab] : []);
  const nextViewerTabs = currentViewerTabs.filter((tab) => tab.id !== tabId);
  const currentSidePanel = stored.sidePanel;
  const nextInstances = currentSidePanel
    ? currentSidePanel.instances.filter((instance) => instance.id !== tabId)
    : [];
  const nextVisibleIds = [
    ...nextInstances.map((instance) => instance.id),
    ...nextViewerTabs.map((tab) => tab.id),
  ];
  const nextTabOrder = currentSidePanel
    ? currentSidePanel.tabOrder.filter((id) => id !== tabId)
    : [];
  const previousOrderedIds = currentSidePanel
    ? [
        ...currentSidePanel.tabOrder.filter(
          (id) =>
            currentSidePanel.instances.some((instance) => instance.id === id) ||
            currentViewerTabs.some((tab) => tab.id === id)
        ),
      ]
    : [];
  for (const id of [
    ...(currentSidePanel?.instances.map((i) => i.id) ?? []),
    ...currentViewerTabs.map((t) => t.id),
  ]) {
    if (!previousOrderedIds.includes(id)) previousOrderedIds.push(id);
  }
  const afterClose =
    currentSidePanel && currentSidePanel.activeTabId === tabId
      ? getSidePanelTabStateAfterClose(previousOrderedIds, tabId)
      : null;
  const candidateActiveTabId = afterClose
    ? afterClose.fallbackTabId
    : currentSidePanel?.activeTabId && nextVisibleIds.includes(currentSidePanel.activeTabId)
      ? currentSidePanel.activeTabId
      : (nextVisibleIds[0] ?? null);
  const nextActiveTabId = filterPersistableSidePanelTabId(candidateActiveTabId);
  const nextSplit =
    currentSidePanel?.split &&
    currentSidePanel.split[0] !== tabId &&
    currentSidePanel.split[1] !== tabId
      ? ([currentSidePanel.split[0], currentSidePanel.split[1]] as [string, string])
      : null;
  const nextViewerTab =
    nextActiveTabId && nextViewerTabs.some((tab) => tab.id === nextActiveTabId)
      ? (nextViewerTabs.find((tab) => tab.id === nextActiveTabId) ?? null)
      : (nextViewerTabs[nextViewerTabs.length - 1] ?? null);

  writeStoredLastActiveTabState(rootSessionId, {
    sessionTabId: stored.sessionTabId,
    viewerTab: nextViewerTab,
    viewerTabs: nextViewerTabs,
    ...(currentSidePanel
      ? {
          sidePanel: {
            open: currentSidePanel.open && nextVisibleIds.length > 0,
            instances: nextInstances,
            tabOrder: nextTabOrder,
            activeTabId: nextActiveTabId,
            split: nextSplit,
          },
        }
      : {}),
  });
};

/**
 * Updates `lody:last-active-tab:<rootSessionId>` when a detached panel docks
 * back or returns dirty edits while its owning `SessionDetail` is unmounted.
 */
export const persistOffSessionDetachedRedock = (
  rootSessionId: SessionId,
  params: {
    readonly tabId: string;
    readonly kind: WorkspacePersistentDetachedKind;
    readonly selectTabId: string;
    readonly viewerTabsToUpsert: readonly ViewerTab[];
    readonly openSidebar: boolean;
  }
): void => {
  const stored = readStoredLastActiveTabState(rootSessionId);
  const currentViewerTabs = stored
    ? (stored.viewerTabs ?? (stored.viewerTab ? [stored.viewerTab] : []))
    : [];
  const nextViewerTabs = [...currentViewerTabs];
  for (const incoming of params.viewerTabsToUpsert) {
    const persisted = toPersistedViewerTab(incoming);
    if (!persisted) continue;
    const existingIdx = nextViewerTabs.findIndex((tab) => tab.id === persisted.id);
    if (existingIdx >= 0) nextViewerTabs[existingIdx] = persisted;
    else nextViewerTabs.push(persisted);
  }

  const currentSidePanel = stored?.sidePanel;
  const nextInstances: SidePanelInstance[] = [...(currentSidePanel?.instances ?? [])];
  if (
    isPersistablePanelInstanceKind(params.kind) &&
    !nextInstances.some((instance) => instance.id === params.tabId)
  ) {
    nextInstances.push(normalizeSidePanelInstance(params.kind, params.tabId));
  }

  const nextTabOrder = [...(currentSidePanel?.tabOrder ?? [])];
  const ensureOrderId = (id: string) => {
    if (!nextTabOrder.includes(id)) nextTabOrder.push(id);
  };
  if (isPersistablePanelInstanceKind(params.kind)) {
    ensureOrderId(params.tabId);
  }
  for (const tab of nextViewerTabs) {
    ensureOrderId(tab.id);
  }

  const persistedActiveTabId = filterPersistableSidePanelTabId(params.selectTabId);
  const nextViewerTab =
    nextViewerTabs.find((tab) => tab.id === persistedActiveTabId) ??
    nextViewerTabs[nextViewerTabs.length - 1] ??
    null;

  writeStoredLastActiveTabState(rootSessionId, {
    sessionTabId: stored?.sessionTabId ?? rootSessionId,
    viewerTab: nextViewerTab,
    viewerTabs: nextViewerTabs,
    sidePanel: {
      open: params.openSidebar ? true : (currentSidePanel?.open ?? false),
      instances: nextInstances,
      tabOrder: nextTabOrder,
      activeTabId: persistedActiveTabId ?? currentSidePanel?.activeTabId ?? null,
      split: currentSidePanel?.split
        ? ([currentSidePanel.split[0], currentSidePanel.split[1]] as [string, string])
        : null,
    },
  });
};

export const persistOffSessionDetachedRename = (
  rootSessionId: SessionId,
  fromTabId: string,
  toTabId: string
): void => {
  const stored = readStoredLastActiveTabState(rootSessionId);
  if (!stored) return;
  const nextViewerTabs = (stored.viewerTabs ?? (stored.viewerTab ? [stored.viewerTab] : [])).map(
    (tab) => (tab.id === fromTabId ? { ...tab, id: toTabId } : tab)
  );
  const nextViewerTab =
    stored.viewerTab?.id === fromTabId ? { ...stored.viewerTab, id: toTabId } : stored.viewerTab;
  writeStoredLastActiveTabState(rootSessionId, {
    sessionTabId: stored.sessionTabId,
    viewerTab: nextViewerTab,
    viewerTabs: nextViewerTabs,
    ...(stored.sidePanel
      ? {
          sidePanel: {
            ...stored.sidePanel,
            split: stored.sidePanel.split
              ? ([stored.sidePanel.split[0], stored.sidePanel.split[1]] as [string, string])
              : null,
            tabOrder: renameSidePanelTabIdInOrder(stored.sidePanel.tabOrder, fromTabId, toTabId),
            activeTabId:
              stored.sidePanel.activeTabId === fromTabId ? toTabId : stored.sidePanel.activeTabId,
          },
        }
      : {}),
  });
};

export const replaceTabOrderId = (
  tabOrder: string[],
  currentId: string,
  nextId: string
): string[] => {
  if (currentId === nextId) {
    return tabOrder;
  }
  if (tabOrder.includes(nextId)) {
    return tabOrder.filter((id) => id !== currentId);
  }
  const nextOrder = tabOrder.map((id) => (id === currentId ? nextId : id));
  return nextOrder.includes(nextId) ? nextOrder : [...nextOrder, nextId];
};

/** Adds a tab after the currently displayed fallback tabs without disturbing saved order. */
export const appendTabOrderId = (
  tabOrder: string[],
  displayedTabIds: Iterable<string>,
  nextId: string
): string[] => {
  const nextOrder = [...tabOrder];
  const seen = new Set(nextOrder);

  for (const id of displayedTabIds) {
    if (!seen.has(id)) {
      nextOrder.push(id);
      seen.add(id);
    }
  }
  if (!seen.has(nextId)) {
    nextOrder.push(nextId);
  }

  return nextOrder;
};

export const removeTabOrderId = (tabOrder: string[], targetId: string): string[] =>
  tabOrder.filter((id) => id !== targetId);

export const filterPendingPromotedChildSessions = <T extends { id: string }>(
  childSessions: T[],
  draftTabs: DraftSessionTab[],
  pendingDraftChildSessionIds: Partial<Record<DraftSessionTab['id'], string>>
): T[] => {
  const draftIds = new Set(draftTabs.map((draft) => draft.id));
  const pendingChildIds = new Set(
    Object.entries(pendingDraftChildSessionIds)
      .filter(([draftId]) => draftIds.has(draftId as DraftSessionTab['id']))
      .map(([, childSessionId]) => childSessionId)
      .filter((childSessionId): childSessionId is string => typeof childSessionId === 'string')
  );

  if (pendingChildIds.size === 0) {
    return childSessions;
  }

  return childSessions.filter((session) => !pendingChildIds.has(session.id));
};

export const mergeTabOrderGroup = (
  tabOrder: string[],
  orderedGroupIds: string[],
  groupIds: Iterable<string>
): string[] => {
  const groupIdSet = new Set(groupIds);
  const seen = new Set<string>();
  const nextGroupOrder: string[] = [];

  for (const id of orderedGroupIds) {
    if (!groupIdSet.has(id) || seen.has(id)) {
      continue;
    }
    nextGroupOrder.push(id);
    seen.add(id);
  }

  const leftoverGroupIds = tabOrder.filter((id) => groupIdSet.has(id) && !seen.has(id));
  const remainingIds = tabOrder.filter((id) => !groupIdSet.has(id));

  return [...nextGroupOrder, ...leftoverGroupIds, ...remainingIds];
};

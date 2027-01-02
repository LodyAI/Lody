import { FileIconContext } from '../components/icons/file-icons/context';
import { NavButton } from '../components/loro-sidebar';
import { useIsMobile } from '../hooks/use-mobile';
import { commands } from '../lib/commands/registry';
import { useVisibleLocalProjects } from '../hooks/use-visible-local-projects';
import { getLocalProjectVisibilityKey } from '../lib/visible-local-project-index';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { usePluginNavigation } from './routed-navigation';

import { shellIdentity } from './shell-generation';
import { shellGenerationKey, surfaceSlotKey, surfaceSourceKey } from './identity';
import { ContextMenu } from '@lody/ui/context-menu';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  createContext,
  useContext,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Select } from '@lody/ui/select';
import { useTranslation } from 'react-i18next';
import {
  type ClientHostBindings,
  type FileEditorProps,
  type SidebarItemProps,
  type SessionSummary,
  type WorkspaceRef,
  type SessionRowSlotProps,
} from '@lody/plugin-sdk/client';
import { SurfaceErrorBoundary } from './surface-error-boundary';
import { MountedPluginHostProvider, type HostTranscriptBindings } from './transcript-surfaces';
export { SurfaceErrorBoundary };

export type ShellSlotKind =
  | 'messageAction'
  | 'statusItem'
  | 'header'
  | 'footer'
  | 'view'
  | 'trailing'
  | 'hover'
  | 'fileEditor'
  | 'screen'
  | 'project'
  | 'sessionHeader'
  | 'panel'
  | 'projectSettings'
  | 'workspaceSettings'
  | 'settings'
  | 'action'
  | 'attachment'
  | (string & {});

type Slot = {
  id: string;
  identity: AbortSignal;
  source: string;
  key: string;
  workspaceId: string;
  kind: ShellSlotKind;
  title?: string | (() => string);
  inSidebar?: boolean;
  order?: number;
  iconUrl?: string;
  IconComponent?: ComponentType<{ className?: string; size?: number }>;
  renderTrailing?: (workspace: WorkspaceRef) => ReactNode;
  machineId?: string;
  pluginId?: string;
  version?: string;
  render: (props: unknown, onCrash?: (stack: string) => void, fallback?: ReactNode) => ReactNode;
};

const EMPTY_SLOTS: readonly Slot[] = Object.freeze([]);
const noUnsubscribe = () => {};

export class ShellSurfaceRegistry {
  private readonly slotsByKind = new Map<string, readonly Slot[]>();
  private readonly listenersByKind = new Map<string, Set<() => void>>();
  private owner: object | null = null;

  constructor(readonly workspaceId: string) {}

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.slotsByKind.size === 0 && this.listenersByKind.size === 0;
  }

  private notifyKind(kind: string): void {
    this.listenersByKind.get(kind)?.forEach((fn) => fn());
  }

  getByKind(kind: string): readonly Slot[] {
    return this.slotsByKind.get(kind) ?? EMPTY_SLOTS;
  }

  subscribeKind(kind: string, listener: () => void, onEmpty?: () => void): () => void {
    let set = this.listenersByKind.get(kind);
    if (!set) {
      set = new Set();
      this.listenersByKind.set(kind, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByKind.get(kind);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listenersByKind.delete(kind);
        if (this.isEmpty()) onEmpty?.();
      }
    };
  }

  scopedSlots(
    source: string,
    bindings: ClientHostBindings,
    signal: AbortSignal,
    machineId?: string,
    report?: (stack: string) => void,
    pluginId?: string,
    version?: string,
    onEmpty?: () => void
  ) {
    const ownedByKind = new Map<string, Set<Slot>>();
    signal.addEventListener(
      'abort',
      () => {
        if (ownedByKind.size === 0) return;
        const affectedKinds: string[] = [];
        for (const [kind, owned] of ownedByKind) {
          const prev = this.slotsByKind.get(kind);
          if (!prev) continue;
          const next = prev.filter((s) => !owned.has(s));
          if (next.length !== prev.length) {
            if (next.length === 0) this.slotsByKind.delete(kind);
            else this.slotsByKind.set(kind, Object.freeze(next));
            affectedKinds.push(kind);
          }
        }
        ownedByKind.clear();
        for (const kind of affectedKinds) this.notifyKind(kind);
        if (this.isEmpty()) onEmpty?.();
      },
      { once: true }
    );
    return <P extends object>(
      kind: ShellSlotKind,
      id: string,
      C: ComponentType<P>,
      title?: string | (() => string),
      order?: number,
      iconUrl?: string,
      screenOptions?: {
        readonly inSidebar?: boolean;
        readonly IconComponent?: ComponentType<{ className?: string; size?: number }>;
        readonly TrailingComponent?: ComponentType<{ workspace: WorkspaceRef }>;
      }
    ) => {
      signal.throwIfAborted();
      const key = surfaceSlotKey(source, id, kind);
      const inSidebar = screenOptions?.inSidebar ?? order !== undefined;
      const Trailing = screenOptions?.TrailingComponent;
      const slot: Slot = {
        id,
        identity: shellIdentity(signal, shellGenerationKey(kind, id)),
        source,
        workspaceId: this.workspaceId,
        machineId,
        pluginId,
        version,
        key,
        kind,
        title,
        inSidebar,
        order: inSidebar ? (order ?? 0) : order,
        iconUrl,
        IconComponent: screenOptions?.IconComponent,
        renderTrailing: Trailing
          ? (workspace: WorkspaceRef) => (
              <SurfaceErrorBoundary
                key={`${key}:trailing`}
                fallback={null}
                onCrash={(stack) => report?.(stack)}
              >
                <MountedPluginHostProvider bindings={bindings as HostTranscriptBindings}>
                  <Trailing workspace={workspace} />
                </MountedPluginHostProvider>
              </SurfaceErrorBoundary>
            )
          : undefined,
        render: (props: unknown, onCrash?: (stack: string) => void, fallback?: ReactNode) => (
          <SurfaceErrorBoundary
            key={key}
            fallback={fallback}
            onCrash={(stack) => {
              report?.(stack);
              onCrash?.(stack);
            }}
          >
            <MountedPluginHostProvider bindings={bindings as HostTranscriptBindings}>
              <C {...(props as P)} />
            </MountedPluginHostProvider>
          </SurfaceErrorBoundary>
        ),
      };
      let kindSet = ownedByKind.get(kind);
      if (!kindSet) {
        kindSet = new Set();
        ownedByKind.set(kind, kindSet);
      }
      kindSet.add(slot);
      const prev = this.slotsByKind.get(kind) ?? EMPTY_SLOTS;
      this.slotsByKind.set(
        kind,
        Object.freeze([...prev, slot].sort((a, b) => (a.key < b.key ? -1 : 1)))
      );
      this.notifyKind(kind);
    };
  }

  dispose(): void {
    const affectedKinds = [...this.slotsByKind.keys()];
    this.slotsByKind.clear();
    this.owner = null;
    for (const kind of affectedKinds) this.notifyKind(kind);
    this.listenersByKind.clear();
  }
}

export class SidebarSessionRowStore {
  private rows = new Map<string, SessionSummary>();
  private currentToken: object | null = null;
  private readonly listenersBySession = new Map<string, Set<() => void>>();
  private owner: object | null = null;

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.rows.size === 0 && this.listenersBySession.size === 0;
  }

  getSession(sessionId: string): SessionSummary | undefined {
    return this.rows.get(sessionId);
  }

  subscribeSession(sessionId: string, listener: () => void, onEmpty?: () => void): () => void {
    let set = this.listenersBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.listenersBySession.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersBySession.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listenersBySession.delete(sessionId);
        if (this.isEmpty()) onEmpty?.();
      }
    };
  }

  publish(values: readonly SessionSummary[], onEmpty?: () => void): () => void {
    const next = new Map(values.map((s) => [s.session.sessionId, s]));
    const changedIds = new Set<string>();
    for (const [id, prevSummary] of this.rows) {
      if (next.get(id) !== prevSummary) changedIds.add(id);
    }
    for (const [id] of next) {
      if (!this.rows.has(id)) changedIds.add(id);
    }
    const token = {};
    this.rows = next;
    this.currentToken = token;
    for (const id of changedIds) {
      this.listenersBySession.get(id)?.forEach((fn) => fn());
    }
    return () => {
      if (this.currentToken === token) {
        const prevIds = [...this.rows.keys()];
        this.rows = new Map();
        this.currentToken = null;
        for (const id of prevIds) {
          this.listenersBySession.get(id)?.forEach((fn) => fn());
        }
        if (this.isEmpty()) onEmpty?.();
      }
    };
  }

  clear(onEmpty?: () => void): void {
    if (this.rows.size === 0) {
      this.currentToken = null;
      if (this.isEmpty()) onEmpty?.();
      return;
    }
    const prevIds = [...this.rows.keys()];
    this.rows = new Map();
    this.currentToken = null;
    for (const id of prevIds) {
      this.listenersBySession.get(id)?.forEach((fn) => fn());
    }
    if (this.isEmpty()) onEmpty?.();
  }

  dispose(): void {
    const prevIds = [...this.rows.keys()];
    this.rows.clear();
    this.currentToken = null;
    this.owner = null;
    for (const id of prevIds) {
      this.listenersBySession.get(id)?.forEach((fn) => fn());
    }
    this.listenersBySession.clear();
  }
}

const shellRegistries = new Map<string, ShellSurfaceRegistry>();
const shellEpochListeners = new Map<string, Set<() => void>>();
const sidebarRowStores = new Map<string, SidebarSessionRowStore>();
const sidebarRowEpochListeners = new Map<string, Set<() => void>>();

function notifyEpoch(map: Map<string, Set<() => void>>, workspaceId: string): void {
  map.get(workspaceId)?.forEach((fn) => fn());
}

function evictShellIfIdle(workspaceId: string, registry: ShellSurfaceRegistry): void {
  if (!registry.hasOwner() && registry.isEmpty() && shellRegistries.get(workspaceId) === registry) {
    shellRegistries.delete(workspaceId);
  }
}

function evictSidebarRowsIfIdle(workspaceId: string, store: SidebarSessionRowStore): void {
  if (!store.hasOwner() && store.isEmpty() && sidebarRowStores.get(workspaceId) === store) {
    sidebarRowStores.delete(workspaceId);
  }
}

export function acquireWorkspaceShellRegistry(
  workspaceId: string,
  owner: object
): ShellSurfaceRegistry {
  const existing = shellRegistries.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const registry = new ShellSurfaceRegistry(workspaceId);
  registry.bindOwner(owner);
  shellRegistries.set(workspaceId, registry);
  notifyEpoch(shellEpochListeners, workspaceId);
  return registry;
}

export function releaseWorkspaceShellRegistry(
  workspaceId: string,
  registry: ShellSurfaceRegistry
): void {
  const wasCurrent = shellRegistries.get(workspaceId) === registry;
  if (wasCurrent) {
    shellRegistries.delete(workspaceId);
  }
  registry.dispose();
  if (wasCurrent) {
    notifyEpoch(shellEpochListeners, workspaceId);
  }
}

export function getWorkspaceShellRegistry(workspaceId: string): ShellSurfaceRegistry {
  let registry = shellRegistries.get(workspaceId);
  if (!registry) {
    registry = new ShellSurfaceRegistry(workspaceId);
    shellRegistries.set(workspaceId, registry);
  }
  return registry;
}

export function peekWorkspaceShellRegistry(workspaceId: string): ShellSurfaceRegistry | undefined {
  return shellRegistries.get(workspaceId);
}

export function acquireWorkspaceSidebarRowStore(
  workspaceId: string,
  owner: object
): SidebarSessionRowStore {
  const existing = sidebarRowStores.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const store = new SidebarSessionRowStore();
  store.bindOwner(owner);
  sidebarRowStores.set(workspaceId, store);
  notifyEpoch(sidebarRowEpochListeners, workspaceId);
  return store;
}

export function releaseWorkspaceSidebarRowStore(
  workspaceId: string,
  store: SidebarSessionRowStore
): void {
  const wasCurrent = sidebarRowStores.get(workspaceId) === store;
  if (wasCurrent) {
    sidebarRowStores.delete(workspaceId);
  }
  store.dispose();
  if (wasCurrent) {
    notifyEpoch(sidebarRowEpochListeners, workspaceId);
  }
}

export function getWorkspaceSidebarRowStore(workspaceId: string): SidebarSessionRowStore {
  let store = sidebarRowStores.get(workspaceId);
  if (!store) {
    store = new SidebarSessionRowStore();
    sidebarRowStores.set(workspaceId, store);
  }
  return store;
}

export function peekWorkspaceSidebarRowStore(
  workspaceId: string
): SidebarSessionRowStore | undefined {
  return sidebarRowStores.get(workspaceId);
}

function useShellSlots(workspaceId: string | undefined, kind: ShellSlotKind): readonly Slot[] {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!workspaceId) return noUnsubscribe;
      const bind = (registry: ShellSurfaceRegistry) =>
        registry.subscribeKind(kind, listener, () => evictShellIfIdle(workspaceId, registry));
      let detach = bind(getWorkspaceShellRegistry(workspaceId));
      const onEpoch = () => {
        detach();
        const current = shellRegistries.get(workspaceId);
        detach = current ? bind(current) : noUnsubscribe;
        listener();
      };
      let epochSet = shellEpochListeners.get(workspaceId);
      if (!epochSet) {
        epochSet = new Set();
        shellEpochListeners.set(workspaceId, epochSet);
      }
      epochSet.add(onEpoch);
      return () => {
        detach();
        const currentSet = shellEpochListeners.get(workspaceId);
        if (currentSet) {
          currentSet.delete(onEpoch);
          if (currentSet.size === 0) shellEpochListeners.delete(workspaceId);
        }
      };
    },
    [workspaceId, kind]
  );
  const read = useCallback(
    () =>
      workspaceId
        ? (shellRegistries.get(workspaceId)?.getByKind(kind) ?? EMPTY_SLOTS)
        : EMPTY_SLOTS,
    [workspaceId, kind]
  );
  return useSyncExternalStore(subscribe, read, read);
}

function useSidebarSessionRow(
  workspaceId: string | undefined,
  sessionId: string | null | undefined
): SessionSummary | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!workspaceId || !sessionId) return noUnsubscribe;
      const bind = (store: SidebarSessionRowStore) =>
        store.subscribeSession(sessionId, listener, () =>
          evictSidebarRowsIfIdle(workspaceId, store)
        );
      let detach = bind(getWorkspaceSidebarRowStore(workspaceId));
      const onEpoch = () => {
        detach();
        const current = sidebarRowStores.get(workspaceId);
        detach = current ? bind(current) : noUnsubscribe;
        listener();
      };
      let epochSet = sidebarRowEpochListeners.get(workspaceId);
      if (!epochSet) {
        epochSet = new Set();
        sidebarRowEpochListeners.set(workspaceId, epochSet);
      }
      epochSet.add(onEpoch);
      return () => {
        detach();
        const currentSet = sidebarRowEpochListeners.get(workspaceId);
        if (currentSet) {
          currentSet.delete(onEpoch);
          if (currentSet.size === 0) sidebarRowEpochListeners.delete(workspaceId);
        }
      };
    },
    [workspaceId, sessionId]
  );
  const read = useCallback(
    () =>
      workspaceId && sessionId
        ? sidebarRowStores.get(workspaceId)?.getSession(sessionId)
        : undefined,
    [workspaceId, sessionId]
  );
  return useSyncExternalStore(subscribe, read, read);
}

export function scopedSlots(
  workspaceId: string,
  source: string,
  bindings: ClientHostBindings,
  signal: AbortSignal,
  machineId?: string,
  report?: (stack: string) => void,
  pluginId?: string,
  version?: string
) {
  const registry = getWorkspaceShellRegistry(workspaceId);
  return registry.scopedSlots(source, bindings, signal, machineId, report, pluginId, version, () =>
    evictShellIfIdle(workspaceId, registry)
  );
}

function renderRowDecorationSlots(
  slots: readonly Slot[],
  props: SessionRowSlotProps & { kind: string }
) {
  return slots.map((s) => {
    if (props.session.businessKey === undefined || s.pluginId === props.session.createdByPluginId)
      return s.render(props);
    const { businessKey: _, ...session } = props.session;
    return s.render({ ...props, session });
  });
}

export function PluginRowDecorations(props: SessionRowSlotProps & { kind: string }) {
  const slots = useShellSlots(props.workspace.workspaceId, props.kind);
  return renderRowDecorationSlots(slots, props);
}

const screenNavStyles = stylex.create({
  stack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
  },
  iconImg: {
    width: '16px',
    height: '16px',
    objectFit: 'contain',
    flexShrink: 0,
  },
});

function readRouterWorkspaceName(
  router: ReturnType<typeof useRouter> | undefined
): string | undefined {
  return router?.state.matches.flatMap(({ params }) =>
    'workspaceName' in params && typeof params.workspaceName === 'string'
      ? [params.workspaceName]
      : []
  )[0];
}

function inferWorkspaceNameFromPathname(pathname: string | undefined): string | undefined {
  if (!pathname) return undefined;
  const match = /^\/([^/]+)\/(?:p|chat|sessions|projects|settings|today|prs|archive|schedules)(?:\/|$)/.exec(
    pathname
  );
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function buildScreenHref(workspaceName: string, pluginId: string, screenId: string): string {
  return `/${[workspaceName, 'p', pluginId, screenId].map(encodeURIComponent).join('/')}`;
}

function isScreenPathActive(
  pathname: string | undefined,
  workspaceName: string | undefined,
  pluginId: string | undefined,
  screenId: string
): boolean {
  if (!pathname || !workspaceName || !pluginId) return false;
  const prefix = buildScreenHref(workspaceName, pluginId, screenId);
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function RouterLocationProbe({
  onChange,
}: {
  onChange: (next: { pathname: string; workspaceName?: string }) => void;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const workspaceName = useRouterState({
    select: (state) =>
      state.matches.flatMap(({ params }) =>
        'workspaceName' in params && typeof params.workspaceName === 'string'
          ? [params.workspaceName]
          : []
      )[0],
  });
  useLayoutEffect(() => {
    onChange({ pathname, workspaceName });
  }, [onChange, pathname, workspaceName]);
  return null;
}

function ScreenLinks({
  list,
  workspace,
}: {
  list: readonly Slot[];
  workspace: WorkspaceRef;
}) {
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const isMobile = useIsMobile();
  const { t, i18n } = useTranslation();
  const [routeState, setRouteState] = useState<{ pathname?: string; workspaceName?: string }>(() => ({
    pathname: router?.state.location.pathname,
    workspaceName: readRouterWorkspaceName(router),
  }));
  const handleRouteChange = useCallback(
    (next: { pathname: string; workspaceName?: string }) => {
      setRouteState((prev) =>
        prev.pathname === next.pathname && prev.workspaceName === next.workspaceName ? prev : next
      );
    },
    []
  );
  const pathname = router ? routeState.pathname : undefined;
  const workspaceName = router
    ? (routeState.workspaceName ?? inferWorkspaceNameFromPathname(pathname))
    : undefined;
  const sorted = useMemo(
    () =>
      [...list].sort(
        (a, b) =>
          (a.order ?? 0) - (b.order ?? 0) ||
          (a.pluginId ?? '').localeCompare(b.pluginId ?? '') ||
          a.id.localeCompare(b.id)
      ),
    [list]
  );
  useEffect(() => {
    if (!router || !workspaceName) return;
    const unregister = sorted.flatMap((s) =>
      s.pluginId
        ? [
            commands.register({
              id: `plugin-screen:${s.key}`,
              title: resolveSlotTitle(s.title) ?? s.id,
              category: 'Workspace',
              keybindings: [],
              run: () =>
                router.navigate({
                  href: buildScreenHref(workspaceName, s.pluginId!, s.id),
                }),
            }),
          ]
        : []
    );
    return () => unregister.forEach((remove) => remove());
  }, [i18n.language, router, sorted, workspaceName]);
  return (
    <nav aria-label={t('plugins.apps')} {...stylex.props(screenNavStyles.stack)}>
      {router ? <RouterLocationProbe onChange={handleRouteChange} /> : null}
      {sorted.map((s) => {
        const IconComponent = s.IconComponent;
        const icon = IconComponent ? (
          <IconComponent size={16} />
        ) : s.iconUrl ? (
          <img
            src={s.iconUrl}
            alt=""
            width={16}
            height={16}
            {...stylex.props(screenNavStyles.iconImg)}
          />
        ) : null;
        return (
          <NavButton
            key={s.key}
            isMobile={isMobile}
            active={isScreenPathActive(pathname, workspaceName, s.pluginId, s.id)}
            icon={icon}
            label={resolveSlotTitle(s.title) ?? s.id}
            action={s.renderTrailing?.(workspace)}
            onClick={() => {
              if (router && workspaceName && s.pluginId) {
                void router.navigate({
                  href: buildScreenHref(workspaceName, s.pluginId, s.id),
                });
              }
            }}
          />
        );
      })}
    </nav>
  );
}

export function PluginSidebar({
  workspaceId,
  children,
  activeSessionId,
}: {
  activeSessionId?: string | null;
  workspaceId?: string;
  children: ReactNode;
}) {
  const headers = useShellSlots(workspaceId, 'header');
  const screenSlots = useShellSlots(workspaceId, 'screen');
  const views = useShellSlots(workspaceId, 'view');
  const footers = useShellSlots(workspaceId, 'footer');
  const statusItems = useShellSlots(workspaceId, 'statusItem');
  const screens = useMemo(
    () => screenSlots.filter((s) => s.inSidebar ?? s.order !== undefined),
    [screenSlots]
  );
  const [selected, select] = useState<AbortSignal>();
  const { t } = useTranslation();
  const active = views.find((s) => s.identity === selected);
  const needsActiveSession = headers.length > 0 || views.length > 0 || footers.length > 0;
  const rawActiveSession = useSidebarSessionRow(
    workspaceId,
    needsActiveSession ? activeSessionId : null
  )?.session;
  const activeSession = useMemo(
    () => rawActiveSession,
    [
      rawActiveSession?.workspaceId,
      rawActiveSession?.machineId,
      rawActiveSession?.sessionId,
      rawActiveSession?.projectId,
    ]
  );
  const props: SidebarItemProps = { workspace: { workspaceId } as WorkspaceRef, activeSession };
  return (
    <SidebarWorkspace.Provider value={workspaceId}>
      {headers.map((s) => s.render(props))}
      {screens.length > 0 && <ScreenLinks list={screens} workspace={props.workspace} />}
      {views.length > 0 && (
        <>
          <Button aria-pressed={!active} onClick={() => select(undefined)}>
            {t('plugins.sidebar.default', 'Default')}
          </Button>
          {views.map((s) => (
            <Button key={s.key} aria-pressed={active === s} onClick={() => select(s.identity)}>
              {resolveSlotTitle(s.title)}
            </Button>
          ))}
        </>
      )}
      {active ? active.render(props, () => select(undefined)) : children}
      {footers.map((s) => s.render(props))}
      {statusItems.length > 0 && (
        <footer aria-label={t('plugins.statusBar', 'Plugin status')}>
          {statusItems.map((s) => s.render({ workspace: props.workspace }))}
        </footer>
      )}
    </SidebarWorkspace.Provider>
  );
}

function resolveSlotTitle(title: string | (() => string) | undefined): string | undefined {
  return typeof title === 'function' ? title() : title;
}

const projectHeaderStyles = stylex.create({
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[2],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  projectName: {
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  staticTitle: {
    color: colors.label,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

function ProjectPageHeader({
  slot,
  pages,
  project,
}: {
  slot: Slot;
  pages: readonly Slot[];
  project: { machineId: string; projectId: string };
}) {
  useTranslation();
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const workspaceName = router?.state.matches.flatMap(({ params }) =>
    'workspaceName' in params && typeof params.workspaceName === 'string'
      ? [params.workspaceName]
      : []
  )[0];
  const { projects } = useVisibleLocalProjects();
  const route = usePluginNavigation();
  const projectName =
    projects.get(getLocalProjectVisibilityKey(project.machineId, project.projectId))?.project
      .name ?? project.projectId;
  const slotTitle = resolveSlotTitle(slot.title) ?? slot.id;
  return (
    <header {...stylex.props(projectHeaderStyles.header)}>
      <span {...stylex.props(projectHeaderStyles.projectName)}>{projectName}</span>
      <span aria-hidden="true">/</span>
      {pages.length > 1 ? (
        <Select.Root
          items={pages.map((p) => ({ value: p.key, label: resolveSlotTitle(p.title) ?? p.id }))}
          value={slot.key}
          onValueChange={(nextKey) => {
            const next = pages.find((p) => p.key === nextKey);
            if (next && workspaceName) route(next.pluginId!, next.id, 'project', {}, project);
          }}
        >
          <Select.Trigger size="small" aria-label={slotTitle}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {pages.map((p) => (
              <Select.Item key={p.key} value={p.key}>
                {resolveSlotTitle(p.title) ?? p.id}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      ) : (
        <span {...stylex.props(projectHeaderStyles.staticTitle)}>{slotTitle}</span>
      )}
    </header>
  );
}

export function RoutedSurface({
  workspaceId,
  pluginId,
  id,
  kind,
  params,
  target = {},
  fallback = null,
}: {
  workspaceId: string;
  pluginId: string;
  id: string;
  kind: string;
  params: Record<string, string>;
  target?: object;
  fallback?: ReactNode;
}) {
  const kindSlots = useShellSlots(workspaceId, kind);
  const project =
    'project' in target ? (target.project as { machineId: string; projectId: string }) : undefined;
  const machineId =
    project?.machineId ??
    ('session' in target ? (target.session as { machineId: string }).machineId : undefined);
  const candidates = kindSlots.filter(
    (s) => !machineId || !s.machineId || s.machineId === machineId
  );
  const slot = candidates.find((s) => s.pluginId === pluginId && s.id === id);
  if (!slot) return fallback;
  return (
    <>
      {project && <ProjectPageHeader slot={slot} pages={candidates} project={project} />}
      {slot.render({ workspace: { workspaceId }, ...target, params })}
    </>
  );
}

const SidebarWorkspace = createContext<string | undefined>(undefined);

export function publishPluginSidebarRows(workspace: string, values: readonly SessionSummary[]) {
  const store = getWorkspaceSidebarRowStore(workspace);
  return store.publish(values, () => evictSidebarRowsIfIdle(workspace, store));
}

export function clearPluginSidebarRows(workspace: string): void {
  const store = peekWorkspaceSidebarRowStore(workspace);
  if (!store) return;
  store.clear(() => evictSidebarRowsIfIdle(workspace, store));
}

function DecoratedNativePluginRow({
  workspaceId,
  sessionId,
  active,
  kind,
  slots,
}: {
  workspaceId: string;
  sessionId: string;
  active: boolean;
  kind: string;
  slots: readonly Slot[];
}) {
  const session = useSidebarSessionRow(workspaceId, sessionId);
  if (!session) return null;
  return renderRowDecorationSlots(slots, {
    workspace: { workspaceId } as WorkspaceRef,
    session,
    active,
    kind,
  });
}

export function NativePluginRow({
  sessionId,
  active,
  kind,
}: {
  sessionId: string;
  active: boolean;
  kind: string;
}) {
  const workspaceId = useContext(SidebarWorkspace);
  const slots = useShellSlots(workspaceId, kind);
  if (!workspaceId || slots.length === 0) return null;
  return (
    <DecoratedNativePluginRow
      workspaceId={workspaceId}
      sessionId={sessionId}
      active={active}
      kind={kind}
      slots={slots}
    />
  );
}

export function PluginSessionActions({
  session,
  turnId,
}: {
  session: import('@lody/plugin-sdk').SessionRef;
  turnId?: string;
}) {
  const kind = turnId === undefined ? 'sessionHeader' : 'messageAction';
  return useShellSlots(session.workspaceId, kind).map((s) => s.render({ session, turnId }));
}

export function PluginComposerActions(
  props: import('@lody/plugin-sdk/client').ComposerActionProps
) {
  useTranslation();
  const route = usePluginNavigation();
  const actions = useShellSlots(props.session.workspaceId, 'action');
  const attachments = useShellSlots(props.session.workspaceId, 'attachment');
  const panels = useShellSlots(props.session.workspaceId, 'panel');
  const matched = useMemo(
    () =>
      [...actions, ...attachments, ...panels]
        .filter((s) => !s.machineId || s.machineId === props.session.machineId)
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
    [actions, attachments, panels, props.session.machineId]
  );
  return matched.map((s) =>
    s.kind === 'panel' ? (
      <Button key={s.key} onClick={() => route(s.pluginId!, s.id, 'panel', {}, props.session)}>
        {resolveSlotTitle(s.title)}
      </Button>
    ) : (
      s.render(props)
    )
  );
}

export function PluginProjectMenu({
  machineId,
  projectId,
}: {
  machineId: string;
  projectId: string;
}) {
  useTranslation();
  const route = usePluginNavigation();
  const workspaceId = useContext(SidebarWorkspace);
  return useShellSlots(workspaceId, 'project')
    .filter((s) => !s.machineId || s.machineId === machineId)
    .map((s) => (
      <ContextMenu.Item
        key={s.key}
        onClick={() => route(s.pluginId!, s.id, 'project', {}, { machineId, projectId })}
      >
        {resolveSlotTitle(s.title)}
      </ContextMenu.Item>
    ));
}

export function ProjectPluginSettings(props: {
  workspaceId: string;
  machineId: string;
  projectId: string;
}) {
  const { t } = useTranslation();
  const fallback = (
    <Alert.Root tone="danger">
      <Alert.Description>
        {t('settings.plugins.surfaceCrashed', 'This extension settings view failed to render.')}
      </Alert.Description>
    </Alert.Root>
  );
  return useShellSlots(props.workspaceId, 'projectSettings')
    .filter((s) => s.machineId === props.machineId)
    .map((s) => (
      <section key={s.key}>
        <h3 {...stylex.props(pluginPageStyles.title)}>{resolveSlotTitle(s.title)}</h3>
        <div {...stylex.props(pluginPageStyles.body)}>
          {s.render(
            { workspace: { workspaceId: props.workspaceId }, project: props, params: {} },
            undefined,
            fallback
          )}
        </div>
      </section>
    ));
}

/**
 * A plugin-contributed settings page sits inside the settings pane's section
 * cards, so its own title uses the card's copy geometry rather than a bare
 * document heading.
 */
const pluginPageStyles = stylex.create({
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  /**
   * What a page itself renders: its blocks stacked at the dialog's own rhythm.
   * The spacing between them cannot come from the page's parent — that sees one
   * section per page — so a page with a machine, its configuration and its
   * actions owns the gaps between them here. A page that renders nothing while
   * a read is still loading adds no gap of its own.
   */
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    ':empty': { display: 'none' },
  },
});

function selectInstallationSettingsSlots(
  machineSettings: readonly Slot[],
  workspaceSettings: readonly Slot[],
  entry: import('./client-host-provider').ClientCatalogInstallation,
  { workspacePages = true, page }: { workspacePages?: boolean; page?: string } = {}
): Slot[] {
  const source = surfaceSourceKey(entry);
  const matchedMachine =
    entry.sourceKey !== 'workspace'
      ? machineSettings.filter(
          (s) =>
            (!page || s.id === page) && s.source === source && s.machineId === entry.dev.machineId
        )
      : [];
  const matchedWorkspace = workspacePages
    ? workspaceSettings.filter((s) => (!page || s.id === page) && s.pluginId === entry.pluginId)
    : [];
  return [...matchedMachine, ...matchedWorkspace].sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** Settings slots one installation actually contributes, for layout decisions outside render. */
export function installationSettingsSlots(
  entry: import('./client-host-provider').ClientCatalogInstallation,
  options: { workspacePages?: boolean; page?: string } = {}
): Slot[] {
  const registry = peekWorkspaceShellRegistry(entry.workspaceId);
  if (!registry) return [];
  return selectInstallationSettingsSlots(
    registry.getByKind('settings'),
    registry.getByKind('workspaceSettings'),
    entry,
    options
  );
}

export function useHasPluginInstallationSettings(
  entry: import('./client-host-provider').ClientCatalogInstallation,
  page?: string,
  workspacePages = true
): boolean {
  const machineSettings = useShellSlots(entry.workspaceId, 'settings');
  const workspaceSettings = useShellSlots(entry.workspaceId, 'workspaceSettings');
  return (
    selectInstallationSettingsSlots(machineSettings, workspaceSettings, entry, {
      workspacePages,
      page,
    }).length > 0
  );
}

export function PluginInstallationSettings({
  workspacePages = true,
  hideSingleTitle = false,
  page,
  entry,
}: {
  page?: string;
  workspacePages?: boolean;
  hideSingleTitle?: boolean;
  entry: import('./client-host-provider').ClientCatalogInstallation;
}) {
  const { t } = useTranslation();
  const machineSettings = useShellSlots(entry.workspaceId, 'settings');
  const workspaceSettings = useShellSlots(entry.workspaceId, 'workspaceSettings');
  const fallback = (
    <Alert.Root tone="danger">
      <Alert.Description>
        {t('settings.plugins.surfaceCrashed', 'This extension settings view failed to render.')}
      </Alert.Description>
    </Alert.Root>
  );
  const slots = selectInstallationSettingsSlots(machineSettings, workspaceSettings, entry, {
    workspacePages,
    page,
  });
  return slots.map((s) => {
    const title = resolveSlotTitle(s.title);
    return (
      <section key={s.key}>
        {title && !(hideSingleTitle && slots.length === 1) ? (
          <h3 {...stylex.props(pluginPageStyles.title)}>{title}</h3>
        ) : null}
      <div {...stylex.props(pluginPageStyles.body)}>
        {s.render(
          {
            workspace: { workspaceId: entry.workspaceId },
            ...(s.kind === 'settings'
              ? { machine: { workspaceId: entry.workspaceId, machineId: entry.dev.machineId } }
              : {}),
            pluginId: entry.pluginId,
            version: s.version ?? entry.dev.manifest.version,
          },
          undefined,
          fallback
        )}
      </div>
    </section>
    );
  });
}

// File rows only carry paths, so only workspace-wide editors can supply their icons.
export function PluginFileIcons({
  workspaceId,
  children,
}: {
  workspaceId?: string;
  children: ReactNode;
}) {
  const editorsSlotList = useShellSlots(workspaceId, 'fileEditor');
  const resolve = useMemo(() => {
    const editors = editorsSlotList.filter((s) => !s.machineId);
    if (!editors.some((s) => s.iconUrl)) return undefined;
    return (path: string) => {
      const name = path.toLowerCase();
      return editors.find((s) => name.endsWith(s.id))?.iconUrl;
    };
  }, [editorsSlotList]);
  return <FileIconContext.Provider value={resolve}>{children}</FileIconContext.Provider>;
}

export function usePluginFileEditor(session: FileEditorProps['session'] | undefined, path: string) {
  const name = path.toLowerCase();
  const slot = useShellSlots(session?.workspaceId, 'fileEditor').find(
    (s) => (!s.machineId || s.machineId === session?.machineId) && name.endsWith(s.id)
  );
  if (!slot || !session) return undefined;
  return (props: Omit<FileEditorProps, 'session' | 'path'>, onCrash?: () => void) =>
    slot.render({ session, path, ...props }, onCrash);
}

export function usePluginSlot(
  workspaceId: string | undefined,
  pluginId: string,
  kind: string,
  id: string,
  machineId?: string
) {
  return useShellSlots(workspaceId, kind).find(
    (s) => s.pluginId === pluginId && s.id === id && (!machineId || s.machineId === machineId)
  );
}

export function usePluginPanelTitle(
  workspaceId: string | undefined,
  pluginId: string | undefined,
  panelId: string | undefined,
  machineId?: string
): string | undefined {
  useTranslation();
  const panels = useShellSlots(workspaceId, 'panel');
  if (!pluginId || !panelId) return panelId;
  const slot = panels.find(
    (s) =>
      s.pluginId === pluginId &&
      s.id === panelId &&
      (!machineId || !s.machineId || s.machineId === machineId)
  );
  return resolveSlotTitle(slot?.title) || panelId;
}

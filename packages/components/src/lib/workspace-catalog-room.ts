import {
  applyWorkspaceFlockRowEvents,
  getProjectMcpDefaults,
  getWorkspaceFlockDocId,
  getWorkspaceMemberGitIdentities,
  listWorkspaceAgentRoles,
  listWorkspaceBots,
  listWorkspaceMcpServers,
  listWorkspaceMemoryRepos,
  listWorkspacePinSections,
  listWorkspaceProjects,
  readWorkspaceFlockRowsFromFlock,
  type AgentRole,
  type MemberGitIdentityPreference,
  type MemoryRepoDoc,
  type PinSection,
  type ProjectMcpDefault,
  type WorkspaceBot,
  type WorkspaceFlockEvent,
  type WorkspaceFlockRowMap,
  type WorkspaceMcpServerMeta,
  type WorkspaceProject,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalWorkspaceCatalogRow,
} from '../providers/canonical-app-server-registry';

/**
 * The workspace document's catalogs, as one snapshot.
 *
 * MCP servers, Agent Roles, Project groups, Pin sections, slim Bots, and
 * Memory repo metadata are low-churn row families of `{workspaceId}:wf:workspace`,
 * so they are read through one shared room rather than one room each.
 *
 * Heavy or high-churn Bot data lives outside `{workspaceId}:wf:workspace`:
 * - WorkItems -> lazy per-Bot Flock (`bot-flock-rooms.ts`)
 * - Collab requests -> dedicated `{workspaceId}:br` Flock (`bot-flock-rooms.ts`)
 * - Custom Bot avatars -> lazy `{workspaceId}:ba` Flock (`bot-flock-rooms.ts`)
 * - Triggers & connections -> host SQLite via `session/bot-triggers` daemon RPC
 */
export type WorkspaceCatalogSnapshot = {
  servers: WorkspaceMcpServerMeta[];
  roles: AgentRole[];
  /** First-class Bots in this workspace (primary and specialist, without inline avatar blobs). */
  bots: WorkspaceBot[];
  /** First-party Lody Memory repositories in this workspace. */
  memoryRepos: MemoryRepoDoc[];
  /** Multi-repository Project groups, sorted by name. */
  projects: WorkspaceProject[];
  /** User pin sections in display order. */
  pinSections: PinSection[];
  /** Explicit per-project default MCP selections, keyed by `getProjectMcpKey`. */
  projectMcpDefaults: Readonly<Record<string, ProjectMcpDefault>>;
  /** Per-member Git commit identity preferences, keyed by userId. */
  memberGitIdentities: Readonly<Record<string, MemberGitIdentityPreference>>;
  /**
   * True once the local document has been read. Defaults derived before this
   * would be derived from nothing, so default-dependent sends wait for it.
   */
  loaded: boolean;
  /** Opening or reading the document failed; defaults cannot be resolved. */
  failed: boolean;
  /** True once the first remote sync landed, which makes an empty catalog authoritative. */
  synced: boolean;
};

type WorkspaceCatalogListener = (snapshot: WorkspaceCatalogSnapshot) => void;

const EMPTY_ROWS = Object.freeze({}) as WorkspaceFlockRowMap;

export const EMPTY_WORKSPACE_CATALOG: WorkspaceCatalogSnapshot = Object.freeze({
  servers: Object.freeze([]) as unknown as WorkspaceMcpServerMeta[],
  roles: Object.freeze([]) as unknown as AgentRole[],
  bots: Object.freeze([]) as unknown as WorkspaceBot[],
  memoryRepos: Object.freeze([]) as unknown as MemoryRepoDoc[],
  projects: Object.freeze([]) as unknown as WorkspaceProject[],
  pinSections: Object.freeze([]) as unknown as PinSection[],
  projectMcpDefaults: Object.freeze({}),
  memberGitIdentities: Object.freeze({}),
  loaded: false,
  failed: false,
  synced: false,
});

type SharedCatalogRoom = {
  refCount: number;
  inFlight: boolean;
  retryDelay: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  rows: WorkspaceFlockRowMap;
  snapshot: WorkspaceCatalogSnapshot;
  listeners: Set<WorkspaceCatalogListener>;
  teardown: Set<() => void>;
};

// The catalog is ONE document per workspace, but the composer mounts a consumer
// per visible session (plus every hidden child tab and side chat) and settings
// mounts another. Opening a doc, joining a room, and keeping a row map per
// mount meant N leases and N duplicate re-renders for a single small list, so
// every consumer of a runtime shares one room here — the same reason
// `use-machine-flock-rows.ts` ref-counts its rooms.
const ROOMS = new WeakMap<WorkspaceRuntime, SharedCatalogRoom>();

/**
 * Synchronously peeks an already-opened workspace catalog snapshot so freshly
 * mounted composers/landings do not wait an extra effect commit before submit
 * can resolve default MCP servers and project preferences.
 */
export function peekWorkspaceCatalog(
  runtime: WorkspaceRuntime | null
): WorkspaceCatalogSnapshot | null {
  if (!runtime) return null;
  return ROOMS.get(runtime)?.snapshot ?? null;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const reuseUnchanged = <T>(previous: T[], next: T[]): T[] =>
  previous.length === next.length && previous.every((entry, i) => sameJson(entry, next[i]))
    ? previous
    : next;

const reuseUnchangedRecord = <T>(
  previous: Readonly<Record<string, T>>,
  next: Record<string, T>
): Readonly<Record<string, T>> => {
  const prevKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (
    prevKeys.length === nextKeys.length &&
    nextKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(previous, key) && sameJson(previous[key], next[key])
    )
  ) {
    return previous;
  }
  return next;
};

function emit(room: SharedCatalogRoom, snapshot: WorkspaceCatalogSnapshot): void {
  room.snapshot = snapshot;
  for (const listener of room.listeners) {
    listener(room.snapshot);
  }
}

function publish(room: SharedCatalogRoom, rows: WorkspaceFlockRowMap, synced: boolean): void {
  const previous = room.snapshot;
  if (room.rows === rows && previous.loaded && previous.synced === synced) return;
  room.rows = rows;
  const servers = reuseUnchanged(previous.servers, listWorkspaceMcpServers(rows));
  const roles = reuseUnchanged(previous.roles, listWorkspaceAgentRoles(rows));
  const bots = reuseUnchanged(previous.bots, listWorkspaceBots(rows));
  const memoryRepos = reuseUnchanged(previous.memoryRepos, listWorkspaceMemoryRepos(rows));
  const projects = reuseUnchanged(previous.projects, listWorkspaceProjects(rows));
  const pinSections = reuseUnchanged(previous.pinSections, listWorkspacePinSections(rows));
  const projectMcpDefaults = reuseUnchangedRecord(
    previous.projectMcpDefaults,
    getProjectMcpDefaults(rows)
  );
  const memberGitIdentities = reuseUnchangedRecord(
    previous.memberGitIdentities,
    getWorkspaceMemberGitIdentities(rows)
  );
  if (
    servers === previous.servers &&
    roles === previous.roles &&
    bots === previous.bots &&
    memoryRepos === previous.memoryRepos &&
    projects === previous.projects &&
    pinSections === previous.pinSections &&
    projectMcpDefaults === previous.projectMcpDefaults &&
    memberGitIdentities === previous.memberGitIdentities &&
    previous.loaded &&
    previous.synced === synced
  ) {
    return;
  }
  emit(room, {
    servers,
    roles,
    bots,
    memoryRepos,
    projects,
    pinSections,
    projectMcpDefaults,
    memberGitIdentities,
    loaded: true,
    failed: false,
    synced,
  });
}

function projectCanonicalCatalogRows(
  entries: Iterable<CanonicalWorkspaceCatalogRow>
): Omit<WorkspaceCatalogSnapshot, 'loaded' | 'failed' | 'synced'> {
  const servers: WorkspaceMcpServerMeta[] = [];
  const roles: AgentRole[] = [];
  const bots: WorkspaceBot[] = [];
  const memoryRepos: MemoryRepoDoc[] = [];
  const projects: WorkspaceProject[] = [];
  const pinSections: PinSection[] = [];
  const projectMcpDefaults: Record<string, ProjectMcpDefault> = {};
  const memberGitIdentities: Record<string, MemberGitIdentityPreference> = {};

  for (const entry of entries) {
    switch (entry.kind) {
      case 'pinSection':
        pinSections.push({
          id: entry.id,
          name: entry.label,
          orderKey: entry.orderKey ?? '',
        });
        break;
      case 'mcpServer':
        servers.push({
          id: entry.id,
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          createdAt: 0,
          updatedAt: 0,
        } as unknown as WorkspaceMcpServerMeta);
        break;
      case 'agentRole':
        roles.push({
          v: 1,
          id: entry.id,
          ownerUserId: '',
          visibility: entry.visibility === 'workspace' ? 'workspace' : 'private',
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          ...(entry.emoji !== undefined ? { emoji: entry.emoji } : {}),
          mentionSlug: entry.name.toLowerCase(),
          revision: 1,
          createdAt: 0,
          updatedAt: 0,
        } as unknown as AgentRole);
        break;
      case 'bot':
        bots.push({
          v: 1,
          id: entry.id,
          kind: entry.botKind,
          visibility: entry.visibility,
          ownerUserId: entry.ownerUserId,
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          ...(entry.avatarRev !== undefined ? { avatarRev: entry.avatarRev } : {}),
          ...(entry.activeSessionId !== undefined
            ? { activeSessionId: entry.activeSessionId }
            : {}),
          ...(entry.memory !== undefined ? { memory: entry.memory } : {}),
          machineId: entry.machineId,
          isArchived: entry.isArchived,
          createdAt: entry.createdAtMs ?? entry.updatedAtMs,
          updatedAt: entry.updatedAtMs,
          updatedAtMs: entry.updatedAtMs,
          revision: entry.revision,
        } as unknown as WorkspaceBot);
        break;
      case 'memoryRepo':
        memoryRepos.push({
          v: 1,
          id: entry.id,
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          ownerUserId: entry.ownerUserId,
          visibility: entry.visibility,
          storage: entry.storage,
          ...(entry.isArchived !== undefined ? { isArchived: entry.isArchived } : {}),
          createdAt: entry.createdAtMs ?? entry.updatedAtMs,
          updatedAt: entry.updatedAtMs,
          revision: entry.revision,
        } as unknown as MemoryRepoDoc);
        break;
      case 'projectMcpDefault':
        projectMcpDefaults[entry.id] = {
          ids: [...entry.ids] as unknown as ProjectMcpDefault['ids'],
        };
        break;
      case 'projectGroup':
        projects.push({
          v: 1,
          id: entry.id,
          name: entry.name,
          ownerUserId: '',
          createdAtMs: 0,
          revision: entry.revision,
          members: (entry.memberProjectIds ?? []).map((localProjectId) => ({
            kind: 'local',
            localProjectId,
          })),
        } as unknown as WorkspaceProject);
        break;
      case 'gitCommitIdentity':
        memberGitIdentities[entry.id] = {
          mode: 'custom',
          overrideMyMachine: false,
          customName: entry.name,
          customEmail: entry.email,
          updatedAt: entry.revision,
        };
        break;
    }
  }

  memoryRepos.sort(
    (left, right) => left.createdAt - right.createdAt || left.name.localeCompare(right.name)
  );

  return {
    servers,
    roles,
    bots,
    memoryRepos,
    projects,
    pinSections,
    projectMcpDefaults,
    memberGitIdentities,
  };
}

function publishCanonical(
  room: SharedCatalogRoom,
  entries: Iterable<CanonicalWorkspaceCatalogRow>,
  synced: boolean
): void {
  const previous = room.snapshot;
  const projected = projectCanonicalCatalogRows(entries);
  const servers = reuseUnchanged(previous.servers, projected.servers);
  const roles = reuseUnchanged(previous.roles, projected.roles);
  const bots = reuseUnchanged(previous.bots, projected.bots);
  const memoryRepos = reuseUnchanged(previous.memoryRepos, projected.memoryRepos);
  const projects = reuseUnchanged(previous.projects, projected.projects);
  const pinSections = reuseUnchanged(previous.pinSections, projected.pinSections);
  const projectMcpDefaults = reuseUnchangedRecord(
    previous.projectMcpDefaults,
    projected.projectMcpDefaults as Record<string, ProjectMcpDefault>
  );
  const memberGitIdentities = reuseUnchangedRecord(
    previous.memberGitIdentities,
    projected.memberGitIdentities as Record<string, MemberGitIdentityPreference>
  );
  if (
    servers === previous.servers &&
    roles === previous.roles &&
    bots === previous.bots &&
    memoryRepos === previous.memoryRepos &&
    projects === previous.projects &&
    pinSections === previous.pinSections &&
    projectMcpDefaults === previous.projectMcpDefaults &&
    memberGitIdentities === previous.memberGitIdentities &&
    previous.loaded &&
    previous.synced === synced
  ) {
    return;
  }
  emit(room, {
    servers,
    roles,
    bots,
    memoryRepos,
    projects,
    pinSections,
    projectMcpDefaults,
    memberGitIdentities,
    loaded: true,
    failed: false,
    synced,
  });
}

function startFlockRoom(runtime: WorkspaceRuntime, room: SharedCatalogRoom): void {
  if (room.cancelled || room.inFlight) return;
  clearTimeout(room.retryTimer);
  room.inFlight = true;
  void (async () => {
    try {
      const handle = await runtime.repo.openFlockDoc(getWorkspaceFlockDocId(runtime.workspaceId));
      if (room.cancelled) return;

      publish(room, readWorkspaceFlockRowsFromFlock(handle.flock), room.snapshot.synced);
      const unsubscribeFlock = handle.flock.subscribe((batch) => {
        if (room.cancelled) return;
        const events = (batch as { events?: WorkspaceFlockEvent[] }).events ?? [];
        if (events.length > 0) {
          publish(room, applyWorkspaceFlockRowEvents(room.rows, events), room.snapshot.synced);
        }
      });
      room.teardown.add(unsubscribeFlock);

      const subscription = await handle.joinRoom();
      if (room.cancelled) {
        subscription.unsubscribe();
        return;
      }
      room.teardown.add(() => subscription.unsubscribe());
      await subscription.firstSyncedWithRemote;
      if (room.cancelled) return;

      // The first remote sync may arrive as a snapshot. Replace the local view
      // wholesale so remotely deleted rows cannot survive in the UI cache.
      publish(room, readWorkspaceFlockRowsFromFlock(handle.flock), true);
    } catch (error) {
      if (room.cancelled) return;
      console.error('Failed to sync workspace catalog', error);
      // Only a document that was never read is a failure to resolve defaults: a
      // read snapshot stays usable while the remote room is unavailable.
      if (!room.snapshot.loaded) {
        emit(room, { ...room.snapshot, failed: true });
        room.retryTimer = setTimeout(() => startFlockRoom(runtime, room), room.retryDelay);
        room.retryDelay = Math.min(room.retryDelay * 2, 30_000);
      }
    } finally {
      room.inFlight = false;
    }
  })();
}

function startRoom(runtime: WorkspaceRuntime, room: SharedCatalogRoom): void {
  if (room.cancelled || room.inFlight) return;
  const dataTransport = getCanonicalWorkspaceTransportProvider()?.createWorkspaceDataTransport?.(
    runtime.workspaceId
  );
  if (!dataTransport) {
    startFlockRoom(runtime, room);
    return;
  }

  clearTimeout(room.retryTimer);
  room.inFlight = true;
  let fallbackToFlock = false;
  void (async () => {
    try {
      const entriesByKey = new Map<string, CanonicalWorkspaceCatalogRow>();
      const keysById = new Map<string, Set<string>>();
      const rowKey = (entry: CanonicalWorkspaceCatalogRow) => `${entry.kind}:${entry.id}`;
      const putEntry = (entry: CanonicalWorkspaceCatalogRow) => {
        const key = rowKey(entry);
        entriesByKey.set(key, entry);
        let keys = keysById.get(entry.id);
        if (!keys) {
          keys = new Set();
          keysById.set(entry.id, keys);
        }
        keys.add(key);
      };
      const removeById = (id: string) => {
        const keys = keysById.get(id);
        if (!keys) return;
        keysById.delete(id);
        for (const key of keys) entriesByKey.delete(key);
      };

      let watchHandle: { close(): void | Promise<void> } | null = null;
      let watchStopped = false;
      const teardownWatch = () => {
        if (watchStopped) return;
        watchStopped = true;
        room.teardown.delete(teardownWatch);
        const toClose = watchHandle;
        watchHandle = null;
        if (toClose) void toClose.close();
      };
      const isUnauthorizedReason = (reason?: string) =>
        typeof reason === 'string' &&
        /\bunauthorized\b|\bforbidden\b|\boutside the window scope\b|\brevoked\b/i.test(reason);
      const isUnsupportedReason = (reason?: string) =>
        typeof reason === 'string' && /\bunsupported\b/i.test(reason);

      const handle = await dataTransport.watchWorkspaceCatalog((event) => {
        if (room.cancelled || watchStopped) return;
        switch (event.kind) {
          case 'snapshot':
          case 'replace':
            room.retryDelay = 1_000;
            entriesByKey.clear();
            keysById.clear();
            for (const item of event.items) putEntry(item);
            publishCanonical(room, entriesByKey.values(), event.consistency === 'live');
            break;
          case 'upsert':
            for (const item of event.items) putEntry(item);
            publishCanonical(room, entriesByKey.values(), room.snapshot.synced);
            break;
          case 'remove':
            for (const id of event.ids) removeById(id);
            publishCanonical(room, entriesByKey.values(), room.snapshot.synced);
            break;
          case 'closed': {
            teardownWatch();
            if (isUnauthorizedReason(event.reason)) {
              if (!room.snapshot.loaded) {
                emit(room, { ...room.snapshot, failed: true });
              }
              break;
            }
            if (isUnsupportedReason(event.reason)) {
              break;
            }
            if (room.snapshot.loaded && room.snapshot.synced) {
              emit(room, { ...room.snapshot, synced: false });
            }
            const delay = event.reason === 'scope_rebound' ? 250 : room.retryDelay;
            room.retryDelay = Math.min(room.retryDelay * 2, 30_000);
            clearTimeout(room.retryTimer);
            room.retryTimer = setTimeout(() => startRoom(runtime, room), delay);
            break;
          }
          case 'invalidated':
            teardownWatch();
            if (!room.snapshot.loaded) {
              emit(room, { ...room.snapshot, failed: true });
            }
            break;
        }
      });
      if (room.cancelled || watchStopped) {
        void handle.close();
        return;
      }
      watchHandle = handle;
      room.teardown.add(teardownWatch);
    } catch (error) {
      if (room.cancelled) return;
      if (isCanonicalUnsupportedError(error)) {
        fallbackToFlock = true;
        return;
      }
      console.error('Failed to sync canonical workspace catalog', error);
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      const unauthorized =
        code === 'unauthorized' ||
        code === 'forbidden' ||
        code === -32006 ||
        code === -32002 ||
        (error instanceof Error &&
          /\bunauthorized\b|\bforbidden\b|\boutside the window scope\b|\brevoked\b/i.test(
            error.message
          ));
      if (!room.snapshot.loaded) {
        emit(room, { ...room.snapshot, failed: true });
      } else if (room.snapshot.synced) {
        emit(room, { ...room.snapshot, synced: false });
      }
      if (!unauthorized) {
        clearTimeout(room.retryTimer);
        room.retryTimer = setTimeout(() => startRoom(runtime, room), room.retryDelay);
        room.retryDelay = Math.min(room.retryDelay * 2, 30_000);
      }
    } finally {
      room.inFlight = false;
      if (fallbackToFlock && !room.cancelled) {
        startFlockRoom(runtime, room);
      }
    }
  })();
}

/** Retry an unread catalog without opening a second room for its consumers. */
export function retryWorkspaceCatalog(runtime: WorkspaceRuntime): void {
  const room = ROOMS.get(runtime);
  if (room?.snapshot.failed) startRoom(runtime, room);
}

/**
 * Join the workspace's shared catalog room. The returned snapshot is the
 * current shared state; `listener` receives every later one until `release`.
 */
export function acquireWorkspaceCatalog(
  runtime: WorkspaceRuntime,
  listener: WorkspaceCatalogListener
): { snapshot: WorkspaceCatalogSnapshot; release: () => void } {
  let room = ROOMS.get(runtime);
  if (!room) {
    room = {
      refCount: 0,
      inFlight: false,
      retryDelay: 1_000,
      cancelled: false,
      rows: EMPTY_ROWS,
      snapshot: EMPTY_WORKSPACE_CATALOG,
      listeners: new Set(),
      teardown: new Set(),
    };
    ROOMS.set(runtime, room);
    startRoom(runtime, room);
  }

  const joined = room;
  joined.refCount += 1;
  joined.listeners.add(listener);

  let released = false;
  return {
    snapshot: joined.snapshot,
    release: () => {
      if (released) return;
      released = true;
      joined.listeners.delete(listener);
      joined.refCount -= 1;
      if (joined.refCount > 0) return;
      joined.cancelled = true;
      clearTimeout(joined.retryTimer);
      if (ROOMS.get(runtime) === joined) {
        ROOMS.delete(runtime);
      }
      for (const stop of joined.teardown) {
        stop();
      }
      joined.teardown.clear();
    },
  };
}

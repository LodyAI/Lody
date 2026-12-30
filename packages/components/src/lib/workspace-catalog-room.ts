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

function startRoom(runtime: WorkspaceRuntime, room: SharedCatalogRoom): void {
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
        room.retryTimer = setTimeout(() => startRoom(runtime, room), room.retryDelay);
        room.retryDelay = Math.min(room.retryDelay * 2, 30_000);
      }
    } finally {
      room.inFlight = false;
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

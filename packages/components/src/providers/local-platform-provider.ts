import {
  createLocalPlatformProvider,
  createStore,
  createStaticStore,
  type MutableStore,
  type PlatformProvider,
  type PlatformSessionState,
  type ReadonlyStore,
  type WorkspaceSummary,
  type WorkspacesState,
} from '@lody/platform';
import { useStoreValue } from '@lody/platform/react';
import { createCapabilitySet } from '@lody/platform';
import type { LocalWorkspace, LocalWorkspaceListing } from '@lody/shared/local-workspaces';
import { isLocalAppPlatform } from '@/lib/app-platform';
import { localWorkspacesSupported, readLastLocalWorkspace } from '@/lib/app-composition';
import { getIpcServices } from '@/lib/electron-ipc-client';

/**
 * Renderer-side assembly of the open-source local `PlatformProvider`
 * (specs/platform-providers.md). The CLI provisions the single implicit
 * workspace (D-O14) and the Electron main process surfaces it over
 * `getIpcServices()?.localPlatform.getSnapshot()`; this module polls that bridge until
 * the CLI publishes one atomic identity/workspace snapshot. Both provider
 * stores transition together so renderer writes and CLI access checks use the
 * same durable synthetic installation identity.
 *
 * The cloud desktop on the Rust engine keeps any number of local workspaces next
 * to cloud ones. There the daemon's list is the source, and each workspace's id
 * is also its slug.
 */

/** Fallback slug for workspace routes while the implicit workspace has none. */
export const LOCAL_WORKSPACE_FALLBACK_SLUG = 'local';

const IMPLICIT_WORKSPACE_POLL_INTERVAL_MS = 500;

let cachedProvider: PlatformProvider | null = null;
let cachedSessionStore: MutableStore<PlatformSessionState> | null = null;
let cachedWorkspacesStore: MutableStore<WorkspacesState> | null = null;
let snapshotPollingStarted = false;
let retrySnapshot: (() => void) | undefined;

const LISTING_POLL_INTERVAL_MS = 1_000;

/** Every local workspace, including those whose folder is missing. `null` until first read. */
const listingStore = createStore<LocalWorkspaceListing | null>(null);
let listingTimer: ReturnType<typeof setTimeout> | undefined;
let listingRead: Promise<void> | undefined;
let listingStarted = false;

function applyListing(listing: LocalWorkspaceListing): void {
  if (JSON.stringify(listing) === JSON.stringify(listingStore.get())) return;
  listingStore.set(listing);
  if (listing.ownerUserId === null) return;
  getLocalSessionStore().set({
    status: 'authenticated',
    user: { id: listing.ownerUserId, name: 'Local' },
  });
  const workspaces = listing.workspaces.map((workspace): WorkspaceSummary => ({
    id: workspace.workspaceId,
    name: workspace.name,
    slug: workspace.workspaceId,
    role: 'owner',
  }));
  const last = readLastLocalWorkspace();
  getLocalWorkspacesStore().set({
    status: 'ready',
    workspaces,
    activeWorkspaceId: (workspaces.find((item) => item.id === last) ?? workspaces[0])?.id ?? null,
  });
}

/** Rereads the daemon's list. Keeps reading while it is empty or a move is running. */
export function refreshLocalWorkspaces(): Promise<void> {
  listingRead ??= (async () => {
    clearTimeout(listingTimer);
    let again = true;
    try {
      const listing = await getIpcServices()?.localWorkspaces.list();
      if (listing) {
        applyListing(listing);
        again =
          listing.workspaces.length === 0 ||
          listing.workspaces.some((workspace) => workspace.move?.state === 'copying');
      }
    } catch {
      // The daemon is still starting or restarting.
    } finally {
      listingRead = undefined;
      if (again) {
        listingTimer = setTimeout(() => void refreshLocalWorkspaces(), LISTING_POLL_INTERVAL_MS);
      }
    }
  })();
  return listingRead;
}

function ensureLocalWorkspaceListing(): void {
  if (listingStarted) return;
  listingStarted = true;
  // Another window may have added a workspace, or a folder may have come back.
  window.addEventListener('focus', () => void refreshLocalWorkspaces());
  void refreshLocalWorkspaces();
}

const NO_LISTING_STORE = createStaticStore<LocalWorkspaceListing | null>(null);

/** Local workspaces for lists and settings; `null` where they are unsupported or not read yet. */
export function useLocalWorkspaceListing(): readonly LocalWorkspace[] | null {
  const supported = localWorkspacesSupported();
  if (supported) ensureLocalWorkspaceListing();
  return useStoreValue(supported ? listingStore : NO_LISTING_STORE)?.workspaces ?? null;
}

const CLOUD_WORKSPACES_STORE: ReadonlyStore<WorkspacesState> = createStaticStore({
  status: 'loading',
} as WorkspacesState);

function startLocalPlatformSnapshotPolling(
  sessionStore: MutableStore<PlatformSessionState>,
  workspacesStore: MutableStore<WorkspacesState>
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1_000;
  let inFlight = false;
  let settled = false;
  const poll = async (): Promise<void> => {
    if (inFlight || settled) {
      return;
    }
    clearTimeout(timer);
    inFlight = true;
    let delay = IMPLICIT_WORKSPACE_POLL_INTERVAL_MS;
    try {
      const snapshot = await getIpcServices()?.localPlatform.getSnapshot();
      if (!snapshot) {
        return;
      }
      const workspace = snapshot.workspace;
      const summary: WorkspaceSummary = {
        id: workspace.workspaceId,
        name: workspace.name,
        slug: workspace.slug,
        role: workspace.role,
      };
      sessionStore.set({
        status: 'authenticated',
        user: { id: snapshot.userId, name: 'Local' },
      });
      workspacesStore.set({
        status: 'ready',
        workspaces: [summary],
        activeWorkspaceId: summary.id,
      });
      settled = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      workspacesStore.set({ status: 'error', message });
      delay = retryDelay;
      retryDelay = Math.min(retryDelay * 2, 30_000);
      console.error('local-platform: bootstrap snapshot failed', error);
    } finally {
      inFlight = false;
      if (!settled) timer = setTimeout(() => void poll(), delay);
    }
  };
  void poll();
  return () => void poll();
}

function getLocalWorkspacesStore(): MutableStore<WorkspacesState> {
  if (!cachedWorkspacesStore) {
    cachedWorkspacesStore = createStore<WorkspacesState>({ status: 'loading' });
  }
  return cachedWorkspacesStore;
}

function getLocalSessionStore(): MutableStore<PlatformSessionState> {
  if (!cachedSessionStore) {
    cachedSessionStore = createStore<PlatformSessionState>({ status: 'loading' });
  }
  return cachedSessionStore;
}

function ensureLocalPlatformSnapshotPolling(): void {
  if (localWorkspacesSupported()) {
    ensureLocalWorkspaceListing();
    return;
  }
  if (snapshotPollingStarted) return;
  snapshotPollingStarted = true;
  const sessionStore = getLocalSessionStore();
  const workspacesStore = getLocalWorkspacesStore();
  retrySnapshot = startLocalPlatformSnapshotPolling(sessionStore, workspacesStore);
}

/** Retry only the snapshot read; concurrent callers share the active read. */
export function retryLocalPlatformSnapshot(): void {
  if (localWorkspacesSupported()) void refreshLocalWorkspaces();
  else if (isLocalAppPlatform()) retrySnapshot?.();
}

/**
 * The one local `PlatformProvider` instance of this renderer. Only call on the
 * local composition; the first call starts reading the local workspaces.
 */
export function getLocalPlatformProvider(): PlatformProvider {
  if (!cachedProvider) {
    const sessionStore = getLocalSessionStore();
    const workspacesStore = getLocalWorkspacesStore();
    cachedProvider = createLocalPlatformProvider({
      session: sessionStore,
      workspaces: workspacesStore,
    });
    if (localWorkspacesSupported()) {
      cachedProvider = {
        ...cachedProvider,
        capabilities: createCapabilitySet(['localWorkspaces']),
      };
    }
    ensureLocalPlatformSnapshotPolling();
  }
  return cachedProvider;
}

const localWorkspacesAvailable = () => isLocalAppPlatform() || localWorkspacesSupported();

/**
 * The local workspace a route slug names, or null while the CLI has not provisioned
 * it (and always null where local workspaces are unavailable, without any polling).
 * A workspace whose folder is missing or in use is null too, so that nothing opens its
 * data until the folder is back. Without a slug: the one opened last. The open-source build has a single workspace,
 * which every slug names. Usable outside `PlatformContext`.
 */
export function useLocalWorkspace(slug: string | null): WorkspaceSummary | null {
  const state = useLocalPlatformWorkspacesState();
  const listing = useLocalWorkspaceListing();
  if (state.status !== 'ready') return null;
  if (!localWorkspacesSupported()) return state.workspaces[0] ?? null;
  const id = slug ?? state.activeWorkspaceId;
  const isOpen = listing?.some((item) => item.workspaceId === id && item.state === 'open');
  return isOpen ? (state.workspaces.find((item) => item.id === id) ?? null) : null;
}

/** Bootstrap state for route-level loading/error handling. */
export function useLocalPlatformWorkspacesState(): WorkspacesState {
  const available = localWorkspacesAvailable();
  if (available) {
    ensureLocalPlatformSnapshotPolling();
  }
  return useStoreValue(available ? getLocalWorkspacesStore() : CLOUD_WORKSPACES_STORE);
}

/** Route slug of a local workspace. */
export function getLocalWorkspaceSlug(workspace: WorkspaceSummary): string {
  return workspace.slug ?? LOCAL_WORKSPACE_FALLBACK_SLUG;
}

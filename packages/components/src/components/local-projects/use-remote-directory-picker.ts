import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CloudOff, Lock, PowerOff, type LucideIcon } from 'lucide-react';
import type {
  LocalProjectBrowseDirectoryEntry,
  LocalProjectBrowseDirectoryResult,
  LocalProjectBrowseRootsResult,
  LocalProjectId,
  MachineId,
} from '@lody/shared';
import type { AddLocalProjectResult } from '@/lib/local-project-import';
import { filterFuzzyOptions } from '@/lib/fuzzy-option-filter';
import { useFolderFavorites } from '@/atoms/folder-favorites';
import { LOCAL_AGENT_DISABLED_ERROR_CODE } from '@/lib/local-agent-enable';

/**
 * Result wrapper for the injected directory-browsing operations. Keeps the
 * picker decoupled from the RPC layer: the container maps the runtime response
 * into `{ ok, value }` / `{ ok, errorCode, message }`, and the picker renders
 * localized state from the (stable) `errorCode` rather than the raw message.
 */
export type RemoteDirectoryOpResult<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode?: string; message: string };

export interface RemoteDirectoryOps {
  listRoots: (
    machineId: MachineId
  ) => Promise<RemoteDirectoryOpResult<LocalProjectBrowseRootsResult>>;
  browseDir: (
    machineId: MachineId,
    args: { absolutePath?: string; cursor?: string }
  ) => Promise<RemoteDirectoryOpResult<LocalProjectBrowseDirectoryResult>>;
  createDirectory: (
    machineId: MachineId,
    args: { parentPath: string; name: string }
  ) => Promise<RemoteDirectoryOpResult<{ path: string }>>;
  // The project name is derived from the path by the host; the picker just
  // sends the chosen root.
  addProject: (
    machineId: MachineId,
    args: { rootPath: string }
  ) => Promise<RemoteDirectoryOpResult<AddLocalProjectResult>>;
}

export type RemoteDirectoryPickerMachineOwnership =
  | { readonly kind: 'own' }
  | { readonly kind: 'workspace_cloud' }
  | { readonly kind: 'teammate'; readonly ownerName: string | null };

export interface RemoteDirectoryPickerMachine {
  id: MachineId;
  name: string;
  online: boolean;
  ownership: RemoteDirectoryPickerMachineOwnership;
  supportsCreateDirectory?: boolean;
  supportsProjectFolderSelection?: boolean;
  /** This computer, offline because the desktop's **Run local agent** is off. */
  localAgentOff?: boolean;
}

export function canAddProjectsToPickerMachine(
  machine: Pick<RemoteDirectoryPickerMachine, 'ownership'> | null | undefined
): boolean {
  return machine != null && machine.ownership.kind !== 'teammate';
}

export type RemoteDirectoryPickerPhase = 'machine' | 'browse';
export type RemoteDirectoryBrowseStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface RemoteDirectoryPickerArgs {
  selectionOnly?: boolean;
  machines: RemoteDirectoryPickerMachine[];
  machinesLoading?: boolean;
  initialMachineId?: MachineId | null;
  /** Folder to open first; the home folder when absent or unreadable. */
  initialPath?: string | null;
  ops: RemoteDirectoryOps;
  /**
   * This computer, when the host can open the operating system's own folder
   * dialog for it. Choosing it closes the picker and calls `open` instead of
   * browsing.
   */
  systemPicker?: { machineId: MachineId; open: () => void } | null;
  onAdded: (info: {
    machineId: MachineId;
    localProjectId: LocalProjectId;
    name: string;
    rootPath: string;
  }) => void;
  onLocateRegistered?: (machineId: MachineId, localProjectId: LocalProjectId) => void;
  onClose: () => void;
}

export function splitBreadcrumbs(
  fullPath: string,
  sep: '/' | '\\'
): { label: string; path: string }[] {
  if (!fullPath) return [];
  if (sep === '/') {
    const parts = fullPath.split('/').filter(Boolean);
    const crumbs = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  // Windows: first segment is the drive root (e.g. "C:"), which we render as "C:\".
  const normalized = fullPath.replace(/\\+$/, '');
  const parts = normalized.split('\\');
  const root = parts.shift() ?? '';
  const crumbs = [{ label: `${root}\\`, path: `${root}\\` }];
  let acc = root;
  for (const part of parts) {
    if (!part) continue;
    acc += `\\${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function trimTrailingSeparators(fullPath: string): string {
  const trimmed = fullPath.replace(/[\\/]+$/, '');
  if (!trimmed) return fullPath.slice(0, 1);
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}${fullPath.charAt(trimmed.length) || '\\'}`;
  return trimmed;
}

export function isSameBrowsePath(left: string, right: string, sep: '/' | '\\'): boolean {
  const a = trimTrailingSeparators(left);
  const b = trimTrailingSeparators(right);
  return sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `~` is the shell's name for the home folder; the host only takes real paths. */
export function expandHomePath(value: string, homeDir: string, sep: '/' | '\\'): string {
  if (value === '~') return homeDir;
  const next = value.charAt(1);
  if (value.charAt(0) !== '~' || !(next === '/' || next === sep)) return value;
  return `${homeDir.replace(/[\\/]+$/, '')}${sep}${value.slice(2)}`;
}

/** What a folder is called on its own: its last segment, or the root itself. */
export function getBrowseFolderName(fullPath: string): string {
  const trimmed = trimTrailingSeparators(fullPath);
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return trimmed.slice(index + 1) || trimmed;
}

export function getBrowseParentPath(fullPath: string): string {
  const trimmed = trimTrailingSeparators(fullPath);
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (index < 0) return trimmed;
  const parent = trimmed.slice(0, index);
  if (!parent) return trimmed.slice(0, 1);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${trimmed.charAt(index)}`;
  return parent;
}

export function getTailPriorityBreadcrumbs<T>(
  crumbs: T[],
  visibleTailCount = 3
): { hiddenPrefix: boolean; visibleCrumbs: T[]; startIndex: number } {
  const startIndex = crumbs.length > visibleTailCount + 1 ? crumbs.length - visibleTailCount : 0;
  return {
    hiddenPrefix: startIndex > 0,
    visibleCrumbs: crumbs.slice(startIndex),
    startIndex,
  };
}

export type RemoteDirectoryBrowseErrorView = {
  icon: LucideIcon;
  title: string;
  description: string;
  /** The desktop's **Run local agent** setting is off; offer to turn it on. */
  localAgentDisabled?: boolean;
};

export function describeBrowseError(
  code: string | undefined,
  fallback: string,
  t: (key: string, defaultValue: string) => string
): RemoteDirectoryBrowseErrorView {
  if (code === LOCAL_AGENT_DISABLED_ERROR_CODE) {
    return {
      icon: PowerOff,
      title: t('localAgent.disabled.title', 'Local agent is off'),
      description: t(
        'localAgent.disabled.description',
        'Run local agent is off, so this computer cannot run agents or open its folders.'
      ),
      localAgentDisabled: true,
    };
  }
  if (code === 'access_denied') {
    return {
      icon: Lock,
      title: t('localProjects.add.deniedTitle', 'Access denied'),
      description:
        fallback ||
        t(
          'localProjects.add.deniedDescription',
          'Only the machine owner can browse and add directories.'
        ),
    };
  }
  if (code === 'timeout' || code === 'daemon_unavailable') {
    return {
      icon: CloudOff,
      title: t('localProjects.add.offlineTitle', 'Machine offline'),
      description: t(
        'localProjects.add.offlineDescription',
        "Can't reach this machine right now. Try again once it is back online."
      ),
    };
  }
  if (code === 'path_invalid' || code === 'execution_failed') {
    return {
      icon: AlertTriangle,
      title: t('localProjects.add.pathErrorTitle', "Can't open this folder"),
      description: fallback,
    };
  }
  return {
    icon: AlertTriangle,
    title: t('localProjects.add.genericErrorTitle', 'Something went wrong'),
    description: fallback,
  };
}

export function describeCreateDirectoryError(
  code: string | undefined,
  fallback: string,
  t: (key: string, defaultValue: string) => string
): string {
  if (code === 'access_denied') {
    return t(
      'localProjects.add.createPermissionDenied',
      'You do not have permission to create a folder here.'
    );
  }
  if (code === 'already_exists') {
    return t(
      'localProjects.add.createAlreadyExists',
      'A file or folder with this name already exists.'
    );
  }
  if (code === 'invalid_request') {
    return t(
      'localProjects.add.createInvalidName',
      'Enter one folder name without separators or surrounding spaces.'
    );
  }
  if (code === 'path_invalid') {
    return t(
      'localProjects.add.createInvalidPath',
      'The parent folder or name is unavailable. Refresh or choose another folder.'
    );
  }
  // The RPC facade also maps transport rejection/timeouts to execution_failed.
  if (code === 'timeout' || code === 'daemon_unavailable' || code === 'execution_failed') {
    return t(
      'localProjects.add.createOffline',
      "Can't confirm creation. Reconnect and refresh the parent folder before retrying."
    );
  }
  return fallback || t('localProjects.add.createFailed', "Couldn't create the folder. Try again.");
}

/**
 * The current folder's subfolders that match `query`, best match first. Only
 * names are matched: the list shows nothing else, and the path prefix every
 * entry shares would match any query. An empty query keeps the listing order.
 */
export function filterDirectoryEntries(
  entries: readonly LocalProjectBrowseDirectoryEntry[],
  query: string
): readonly LocalProjectBrowseDirectoryEntry[] {
  return filterFuzzyOptions(entries, query, (entry) => ({ primary: entry.name }));
}

export function mergeRemoteDirectoryPage(
  current: LocalProjectBrowseDirectoryResult | null,
  page: LocalProjectBrowseDirectoryResult
): LocalProjectBrowseDirectoryResult | null {
  if (!current || current.path !== page.path) {
    return current;
  }
  return { ...page, entries: [...current.entries, ...page.entries] };
}

/** The folders a fresh account already has, in the order file managers list them. */
const COMMON_HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads'] as const;

export type RemoteDirectoryPlace = { path: string; name: string };

/** The common folders that exist in `listing`, a listing of the home folder. */
function findCommonHomeFolders(listing: LocalProjectBrowseDirectoryResult): RemoteDirectoryPlace[] {
  return COMMON_HOME_FOLDERS.flatMap((name) => {
    const entry = listing.entries.find((item) => item.name === name && !item.error);
    return entry ? [{ path: entry.absolutePath, name }] : [];
  });
}

/** Folders visited on one machine, oldest first, and the one on screen. */
type BrowseHistory = { paths: readonly string[]; index: number };
const EMPTY_HISTORY: BrowseHistory = { paths: [], index: -1 };

function pushHistory(history: BrowseHistory, path: string): BrowseHistory {
  if (history.paths[history.index] === path) return history;
  const paths = [...history.paths.slice(0, history.index + 1), path];
  return { paths, index: paths.length - 1 };
}

/**
 * Shared state machine for the add-local-project flow (machine select →
 * directory browse → confirm). The desktop dialog and the mobile sheet render
 * very differently but drive identical behavior off this hook.
 */
export function useRemoteDirectoryPicker({
  machines,
  machinesLoading = false,
  initialMachineId,
  initialPath,
  ops,
  systemPicker,
  onAdded,
  onLocateRegistered,
  onClose,
}: RemoteDirectoryPickerArgs) {
  // Default to machine selection; specific entry points can pass
  // `initialMachineId` when the surrounding UI already chose the machine.
  const [phase, setPhase] = useState<RemoteDirectoryPickerPhase>('machine');
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);
  const [blockedMachineId, setBlockedMachineId] = useState<MachineId | null>(null);
  const [roots, setRoots] = useState<LocalProjectBrowseRootsResult | null>(null);
  const [current, setCurrent] = useState<LocalProjectBrowseDirectoryResult | null>(null);
  const [status, setStatus] = useState<RemoteDirectoryBrowseStatus>('idle');
  const [browseError, setBrowseError] = useState<{ code?: string; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraftText] = useState('');
  /** The path on screen is the user's own text, not the open folder's. */
  const [pathTyped, setPathTyped] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<{ code?: string; message: string } | null>(null);
  const [homeFolderConfirmPending, setHomeFolderConfirmPending] = useState(false);
  // A query belongs to the folder it was typed in: once the listing shows
  // another folder, the stored query no longer applies and reads as empty.
  const [entryFilter, setEntryFilter] = useState<{ path: string; query: string } | null>(null);
  const [history, setHistory] = useState<BrowseHistory>(EMPTY_HISTORY);
  const [homePlaces, setHomePlaces] = useState<readonly RemoteDirectoryPlace[]>([]);
  // A selection belongs to the folder it was made in, as a query does.
  const [selection, setSelection] = useState<{ path: string; entryPath: string } | null>(null);
  // The folder the last request asked for: what Retry asks for again.
  const requestedPath = useRef<string | undefined>(undefined);
  const mutationInFlight = useRef(false);
  const initialPathRef = useRef(initialPath);
  initialPathRef.current = initialPath;
  const initialMachineLoadRef = useRef<MachineId | null>(null);

  // Guards against out-of-order responses when the user navigates quickly.
  const requestSeq = useRef(0);
  useEffect(
    () => () => {
      requestSeq.current += 1;
      initialMachineLoadRef.current = null;
    },
    []
  );

  // Identifies one machine's visit, which outlives the requests made in it.
  const machineLoad = useRef(0);
  const homeFolder = useRef<{ path: string; sep: '/' | '\\' } | null>(null);

  const sep = roots?.pathSeparator ?? '/';

  const browseTo = useCallback(
    async (machineId: MachineId, absolutePath: string | undefined, historyIndex?: number) => {
      const seq = ++requestSeq.current;
      requestedPath.current = absolutePath;
      setStatus('loading');
      setBrowseError(null);
      setEditingPath(false);
      setNewFolderOpen(false);
      setCreateError(null);
      setHomeFolderConfirmPending(false);
      let res: RemoteDirectoryOpResult<LocalProjectBrowseDirectoryResult>;
      try {
        res = await ops.browseDir(machineId, { absolutePath });
      } catch (error) {
        res = { ok: false, errorCode: 'daemon_unavailable', message: String(error) };
      }
      if (seq !== requestSeq.current) return;
      if (!res.ok) {
        setStatus('error');
        setBrowseError({ code: res.errorCode, message: res.message });
        return;
      }
      const listing = res.value;
      // Reloading the same folder (retry, a created subfolder) keeps the
      // query; arriving anywhere else starts unfiltered, so returning to a
      // folder later never replays a stale filter.
      setEntryFilter((prev) => (prev?.path === listing.path ? prev : null));
      setSelection(null);
      setHistory((prev) =>
        historyIndex === undefined
          ? pushHistory(prev, listing.path)
          : { ...prev, index: historyIndex }
      );
      const home = homeFolder.current;
      if (home && isSameBrowsePath(listing.path, home.path, home.sep)) {
        setHomePlaces(findCommonHomeFolders(listing));
      }
      setCurrent(listing);
      setStatus('ready');
    },
    [ops]
  );

  const loadMachine = useCallback(
    async (machineId: MachineId) => {
      const seq = ++requestSeq.current;
      const load = ++machineLoad.current;
      setStatus('loading');
      setBrowseError(null);
      requestedPath.current = undefined;
      homeFolder.current = null;
      setCurrent(null);
      setRoots(null);
      setEntryFilter(null);
      setSelection(null);
      setHistory(EMPTY_HISTORY);
      setHomePlaces([]);
      setEditingPath(false);
      setAddError(null);
      setHomeFolderConfirmPending(false);
      setNewFolderOpen(false);
      setCreateError(null);
      let rootsRes: RemoteDirectoryOpResult<LocalProjectBrowseRootsResult>;
      try {
        rootsRes = await ops.listRoots(machineId);
      } catch (error) {
        rootsRes = { ok: false, errorCode: 'daemon_unavailable', message: String(error) };
      }
      if (seq !== requestSeq.current) return;
      if (!rootsRes.ok) {
        setStatus('error');
        setBrowseError({ code: rootsRes.errorCode, message: rootsRes.message });
        return;
      }
      setRoots(rootsRes.value);
      const { homeDir, pathSeparator } = rootsRes.value;
      homeFolder.current = { path: homeDir, sep: pathSeparator };
      const startPath = initialPathRef.current?.trim();
      if (startPath && !isSameBrowsePath(startPath, homeDir, pathSeparator)) {
        let startRes: RemoteDirectoryOpResult<LocalProjectBrowseDirectoryResult>;
        try {
          startRes = await ops.browseDir(machineId, { absolutePath: startPath });
        } catch (error) {
          startRes = { ok: false, errorCode: 'daemon_unavailable', message: String(error) };
        }
        if (seq !== requestSeq.current) return;
        if (startRes.ok) {
          const started = startRes.value;
          requestedPath.current = startPath;
          setHistory((prev) => pushHistory(prev, started.path));
          setCurrent(started);
          setStatus('ready');
          // The sidebar lists what the home folder holds even when browsing
          // starts elsewhere. Losing this answer only leaves those rows out.
          void ops.browseDir(machineId, { absolutePath: homeDir }).then(
            (homeRes) => {
              if (homeRes.ok && machineLoad.current === load) {
                setHomePlaces(findCommonHomeFolders(homeRes.value));
              }
            },
            () => undefined
          );
          return;
        }
      }
      await browseTo(machineId, homeDir);
    },
    [ops, browseTo]
  );

  useEffect(() => {
    if (!initialMachineId) {
      initialMachineLoadRef.current = null;
      return;
    }
    const machine = machines.find((item) => item.id === initialMachineId);
    if (!machine?.online || !canAddProjectsToPickerMachine(machine)) {
      return;
    }
    if (initialMachineLoadRef.current === initialMachineId) {
      return;
    }
    initialMachineLoadRef.current = initialMachineId;
    setSelectedMachineId(initialMachineId);
    setPhase('browse');
    void loadMachine(initialMachineId);
  }, [initialMachineId, loadMachine, machines]);

  // A machine the user chose while it was coming online; opened once it is.
  const [awaitedMachineId, setAwaitedMachineId] = useState<MachineId | null>(null);

  const selectMachine = useCallback(
    (machineId: MachineId) => {
      setAwaitedMachineId(null);
      if (systemPicker?.machineId === machineId) {
        onClose();
        systemPicker.open();
        return;
      }
      const machine = machines.find((item) => item.id === machineId);
      if (!machine || !canAddProjectsToPickerMachine(machine)) {
        setBlockedMachineId(machineId);
        return;
      }
      if (!machine.online) {
        return;
      }
      setBlockedMachineId(null);
      setSelectedMachineId(machineId);
      setPhase('browse');
      void loadMachine(machineId);
    },
    [loadMachine, machines, onClose, systemPicker]
  );

  useEffect(() => {
    if (!awaitedMachineId || phase !== 'machine') return;
    if (machines.some((item) => item.id === awaitedMachineId && item.online)) {
      selectMachine(awaitedMachineId);
    }
  }, [awaitedMachineId, machines, phase, selectMachine]);

  const navigate = useCallback(
    (absolutePath: string) => {
      if (selectedMachineId) void browseTo(selectedMachineId, absolutePath);
    },
    [selectedMachineId, browseTo]
  );

  const entryClick = useCallback(
    (entry: LocalProjectBrowseDirectoryEntry) => {
      if (!selectedMachineId) return;
      if (entry.error === 'unreadable') return;
      void browseTo(selectedMachineId, entry.absolutePath);
    },
    [selectedMachineId, browseTo]
  );

  const canGoForward = history.index >= 0 && history.index < history.paths.length - 1;
  // After a folder failed to open, back returns to the one still behind it.
  const canGoBack = status === 'error' ? current !== null : history.index > 0;
  const goBack = useCallback(() => {
    if (!selectedMachineId || !canGoBack) return;
    const index = status === 'error' ? history.index : history.index - 1;
    void browseTo(selectedMachineId, history.paths[index], index);
  }, [selectedMachineId, canGoBack, status, history, browseTo]);
  const goForward = useCallback(() => {
    if (!selectedMachineId || !canGoForward) return;
    const index = history.index + 1;
    void browseTo(selectedMachineId, history.paths[index], index);
  }, [selectedMachineId, canGoForward, history, browseTo]);
  const parentPath = current?.parentPath ?? null;
  const goUp = useCallback(() => {
    if (selectedMachineId && parentPath) void browseTo(selectedMachineId, parentPath);
  }, [selectedMachineId, parentPath, browseTo]);

  const loadMore = useCallback(async () => {
    if (!selectedMachineId || !current?.truncated || !current.nextCursor) return;
    setLoadingMore(true);
    const res = await ops.browseDir(selectedMachineId, {
      absolutePath: current.path,
      cursor: current.nextCursor,
    });
    setLoadingMore(false);
    if (!res.ok || res.value.path !== current.path) return;
    setCurrent((prev) => mergeRemoteDirectoryPage(prev, res.value));
  }, [selectedMachineId, current, ops]);

  const setPathDraft = useCallback((value: string) => {
    setPathDraftText(value);
    setPathTyped(true);
  }, []);

  const openPathField = useCallback((text: string, typed: boolean) => {
    if (mutationInFlight.current) return;
    setHomeFolderConfirmPending(false);
    setNewFolderOpen(false);
    setCreateError(null);
    setPathDraftText(text);
    setPathTyped(typed);
    setEditingPath(true);
  }, []);

  // After a path failed to open, the text to correct is that path.
  const startEditPath = useCallback(
    () =>
      openPathField((status === 'error' && requestedPath.current) || (current?.path ?? ''), false),
    [openPathField, status, current]
  );
  const startTypingPath = useCallback((text: string) => openPathField(text, true), [openPathField]);

  const cancelEditPath = useCallback(() => setEditingPath(false), []);

  const submitPath = useCallback(() => {
    const value = pathDraft.trim();
    if (!value || !selectedMachineId) return;
    setEditingPath(false);
    void browseTo(selectedMachineId, roots ? expandHomePath(value, roots.homeDir, sep) : value);
  }, [pathDraft, selectedMachineId, roots, sep, browseTo]);

  /** What a folder holds, read beside the browsing and without moving it. */
  const listFolder = useCallback(
    async (absolutePath: string) => {
      if (!selectedMachineId) return null;
      try {
        const res = await ops.browseDir(selectedMachineId, {
          absolutePath: trimTrailingSeparators(absolutePath),
        });
        return res.ok ? res.value.entries : null;
      } catch {
        return null;
      }
    },
    [selectedMachineId, ops]
  );

  const selectedMachine = machines.find((m) => m.id === selectedMachineId) ?? null;
  const selectedEntry =
    (selection && selection.path === current?.path
      ? current.entries.find((entry) => entry.absolutePath === selection.entryPath)
      : null) ?? null;
  // What Add takes: the selected folder, or the open one when none is selected.
  const targetPath = selectedEntry?.absolutePath ?? current?.path ?? null;
  const isHomeFolder = Boolean(
    targetPath && roots && isSameBrowsePath(targetPath, roots.homeDir, roots.pathSeparator)
  );
  const canCreateFolder = Boolean(
    canAddProjectsToPickerMachine(selectedMachine) &&
    selectedMachine?.online &&
    selectedMachine.supportsCreateDirectory === true &&
    current &&
    status === 'ready' &&
    !editingPath &&
    !adding &&
    !creating
  );
  const samePath = useCallback(
    (left: string, right: string) => isSameBrowsePath(left, right, sep),
    [sep]
  );
  const { favorites, isFavorite, toggleFavorite } = useFolderFavorites(selectedMachineId, samePath);
  const canAddCurrentFolder = Boolean(
    canAddProjectsToPickerMachine(selectedMachine) &&
    selectedMachine?.online &&
    current &&
    status === 'ready' &&
    !editingPath &&
    !newFolderOpen &&
    !creating &&
    !adding
  );

  const startNewFolder = useCallback(() => {
    if (!canCreateFolder || mutationInFlight.current) return;
    setHomeFolderConfirmPending(false);
    setFolderName('');
    setCreateError(null);
    setNewFolderOpen(true);
  }, [canCreateFolder]);

  const cancelNewFolder = useCallback(() => {
    if (!mutationInFlight.current) {
      setNewFolderOpen(false);
      setCreateError(null);
    }
  }, []);

  const createFolder = useCallback(async () => {
    if (!newFolderOpen || !current || !selectedMachine || mutationInFlight.current) return;
    if (!selectedMachine.online) {
      setCreateError({ code: 'daemon_unavailable', message: '' });
      return;
    }
    if (!canCreateFolder) return;
    if (
      !folderName.trim() ||
      folderName !== folderName.trim() ||
      folderName === '.' ||
      folderName === '..' ||
      folderName.includes('/') ||
      folderName.includes('\\') ||
      Array.from(folderName).some((char) => char.charCodeAt(0) < 32)
    ) {
      setCreateError({ code: 'invalid_request', message: '' });
      return;
    }
    const seq = requestSeq.current;
    mutationInFlight.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const res = await ops.createDirectory(selectedMachine.id, {
        parentPath: current.path,
        name: folderName,
      });
      if (seq !== requestSeq.current) return;
      if (!res.ok) {
        setCreateError({ code: res.errorCode, message: res.message });
        return;
      }
      setFolderName('');
      // Creation has committed. A failed browse must retry this path, never mkdir.
      setCurrent({ path: res.value.path, parentPath: current.path, entries: [], truncated: false });
      await browseTo(selectedMachine.id, res.value.path);
    } catch (error) {
      if (seq === requestSeq.current) {
        setCreateError({ code: 'daemon_unavailable', message: String(error) });
      }
    } finally {
      mutationInFlight.current = false;
      setCreating(false);
    }
  }, [newFolderOpen, current, selectedMachine, canCreateFolder, folderName, ops, browseTo]);

  const selectEntry = useCallback(
    (entry: LocalProjectBrowseDirectoryEntry | null) => {
      if (!current || entry?.error === 'unreadable') return;
      setHomeFolderConfirmPending(false);
      setAddError(null);
      setSelection(entry ? { path: current.path, entryPath: entry.absolutePath } : null);
    },
    [current]
  );

  // Adds `targetPath` directly — there is no separate naming / confirmation
  // step. The host derives the project name from the path.
  const addCurrentFolder = useCallback(async () => {
    if (!targetPath || !selectedMachineId || !canAddCurrentFolder || mutationInFlight.current)
      return;
    if (isHomeFolder && !homeFolderConfirmPending) {
      setHomeFolderConfirmPending(true);
      return;
    }
    setHomeFolderConfirmPending(false);
    mutationInFlight.current = true;
    setAdding(true);
    setAddError(null);
    let res: RemoteDirectoryOpResult<AddLocalProjectResult>;
    try {
      res = await ops.addProject(selectedMachineId, { rootPath: targetPath });
    } catch (error) {
      res = { ok: false, message: String(error) };
    } finally {
      mutationInFlight.current = false;
      setAdding(false);
    }
    if (!res.ok) {
      setAddError(res.message);
      return;
    }
    if (res.value.status === 'existing') {
      onLocateRegistered?.(selectedMachineId, res.value.localProjectId);
      onClose();
      return;
    }
    onAdded({
      machineId: selectedMachineId,
      localProjectId: res.value.localProjectId,
      name: res.value.name,
      rootPath: res.value.rootPath,
    });
    onClose();
  }, [
    targetPath,
    selectedMachineId,
    canAddCurrentFolder,
    isHomeFolder,
    homeFolderConfirmPending,
    ops,
    onAdded,
    onLocateRegistered,
    onClose,
  ]);

  const back = useCallback(() => {
    // From the directory browser, step back to machine selection.
    requestSeq.current += 1;
    machineLoad.current += 1;
    setPhase('machine');
    setSelectedMachineId(null);
    setBlockedMachineId(null);
    setCurrent(null);
    setRoots(null);
    setStatus('idle');
    setBrowseError(null);
    setNewFolderOpen(false);
    setCreateError(null);
    setHomeFolderConfirmPending(false);
  }, []);

  const retry = useCallback(() => {
    if (!selectedMachineId) return;
    if (requestedPath.current) void browseTo(selectedMachineId, requestedPath.current);
    else void loadMachine(selectedMachineId);
  }, [selectedMachineId, current, browseTo, loadMachine]);

  const blockedMachine = machines.find((m) => m.id === blockedMachineId) ?? null;
  const close = useCallback(() => {
    requestSeq.current += 1;
    onClose();
  }, [onClose]);

  const entryQuery = current && entryFilter?.path === current.path ? entryFilter.query : '';
  const setEntryQuery = useCallback(
    (query: string) => {
      if (!current) return;
      setEntryFilter({ path: current.path, query });
      setSelection(null);
    },
    [current]
  );
  const visibleEntries = useMemo(
    () => (current ? filterDirectoryEntries(current.entries, entryQuery) : []),
    [current, entryQuery]
  );

  return {
    phase,
    machines,
    machinesLoading,
    selectedMachine,
    blockedMachine,
    roots,
    current,
    entryQuery,
    setEntryQuery,
    visibleEntries,
    homePlaces,
    favorites,
    isFavorite,
    toggleFavorite,
    selectedEntry,
    selectEntry,
    targetPath,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    goUp,
    sep,
    status,
    browseError,
    loadingMore,
    editingPath,
    pathDraft,
    pathTyped,
    adding,
    addError,
    newFolderOpen,
    folderName,
    creating,
    createError,
    canCreateFolder,
    canAddCurrentFolder,
    isHomeFolder,
    homeFolderConfirmPending,
    setFolderName,
    startNewFolder,
    cancelNewFolder,
    createFolder,
    selectMachine,
    selectMachineWhenOnline: setAwaitedMachineId,
    navigate,
    entryClick,
    loadMore,
    startEditPath,
    startTypingPath,
    listFolder,
    cancelEditPath,
    setPathDraft,
    submitPath,
    addCurrentFolder,
    back,
    retry,
    close,
  };
}

export type RemoteDirectoryPickerController = ReturnType<typeof useRemoteDirectoryPicker>;

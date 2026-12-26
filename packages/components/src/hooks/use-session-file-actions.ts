import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type SVGProps,
} from 'react';
import { useAtomValue } from 'jotai';
import { Copy, Download, ExternalLink, FolderOpen, Share2 } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useTranslation } from 'react-i18next';
import { type CodeCollabContentUnavailableReason, type SessionMeta } from '@lody/shared';
import { localHomeDirAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { localFileLinkModifierActionAtom } from '@/atoms/settings';
import { useSessionWorkspacePath } from '@/hooks/use-session-workspace-path';
import { usePostHog } from '@/lib/posthog-context';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { capturePostHogEvent, getAnalyticsFileKind } from '@/lib/posthog-analytics';
import { saveBytesAsFile } from '@/lib/download-file';
import { isNativeAppShell } from '@/lib/native-platform';
import { getIpcServices } from '@/lib/electron-ipc-client';
import type {
  FileWorkspaceBinarySnapshot,
  FileWorkspaceOpenResult,
} from '@/lib/file-workspace-provider';
import {
  isLocalFileLinkModifierClick,
  normalizeSessionFileActionPlatform,
  resolveOpenFileLabel,
  resolveOpenFileTarget,
  resolveRevealFileLabel,
  resolveSessionFileActionAvailability,
  type LocalFileLinkModifierClickEvent,
  type SessionFileErrorActions,
} from '@/lib/session-file-actions';
import {
  isAbsoluteFilePath,
  isNetworkOrDeviceLocalPath,
  resolveLocalWorkspaceFilePath,
} from '@/lib/session-local-file-path';
import {
  buildSessionFileRootMounts,
  toSessionFileRequestPath,
} from '@/lib/session-file-root-mounts';
import { resolveDirectMarkdownFileOpenTarget } from '@/lib/session-file-open-target';
import { getMarkdownAgentFileCopyPath } from '@/lib/markdown-agent-file-link';
import {
  executePathLauncher,
  buildPathLauncherProbes,
  getAvailablePathLauncherOptions,
  getPathLauncherId,
  peekAvailablePathLaunchers,
  probePathLaunchersCached,
  PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT,
  PATH_LAUNCHER_PREFERENCE_STORAGE_KEY,
  readStoredPathLauncherPreference,
  resolveSelectedPathLauncher,
  type PathLauncherOption,
} from '@/lib/session-path-launchers';

export type SessionFileLocalHostActionSet = {
  readonly revealLabel: string;
  readonly reveal: (filePath: string) => void;
  readonly openLabel: (filePath: string) => string;
  readonly openInDefaultApp: (filePath: string) => void;
  /** The editor the user picked for "Open in"; null when none is available. */
  readonly editor: { readonly label: string; readonly open: (filePath: string) => void } | null;
};

export type SessionFileMenuItemId =
  | 'copy-relative-path'
  | 'copy-absolute-path'
  | 'open-in-editor'
  | 'reveal'
  | 'download';

export type SessionFileMenuItem = {
  readonly id: SessionFileMenuItemId;
  readonly label: string;
  readonly icon: ComponentType<SVGProps<SVGSVGElement> & { size?: string | number }>;
  /** A detached menu can render actions created by the opener. */
  readonly run: (filePath: string, writeText?: (text: string) => Promise<boolean>) => void;
  /**
   * Hides an action the given path cannot support instead of letting it fail.
   * Omitted means the action is always offered.
   */
  readonly isAvailable?: (filePath: string) => boolean;
};

/** A context-menu row owned by an agent-written Markdown file link. */
export type MarkdownAgentFileLinkMenuAction = {
  readonly kind: 'action';
  readonly id: string;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly run: () => void;
};

/** A nested group of alternate path launchers. */
export type MarkdownAgentFileLinkMenuSubmenu = {
  readonly kind: 'submenu';
  readonly id: string;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly items: readonly MarkdownAgentFileLinkMenuAction[];
};

export type MarkdownAgentFileLinkMenuItem =
  | MarkdownAgentFileLinkMenuAction
  | MarkdownAgentFileLinkMenuSubmenu;

type SessionFileAnalyticsAction =
  | 'open_external'
  | 'open_in_editor'
  | 'open_with'
  | 'reveal'
  | 'download'
  | 'native_share'
  | 'copy_path';
type SessionFileAnalyticsSource =
  | 'file_fallback'
  | 'md_link_context_menu'
  | 'md_link_modifier_click'
  | 'file_menu';

export type SessionFileActions = {
  readonly workspacePath: string | null;
  /** Absolute path on the machine that owns the file, when it resolves. */
  readonly resolveHostPath: (filePath: string) => string | null;
  readonly copyPath: (filePath: string) => void;
  /** Non-null only in the desktop app with the file on this machine. */
  readonly localHost: SessionFileLocalHostActionSet | null;
  /** The remote stand-in for the local-host actions. */
  readonly download: ((filePath: string) => void) | null;
  /** The subset the file-error card renders, or undefined with nothing to offer. */
  readonly buildErrorActions: (
    filePath: string,
    snapshot?: FileWorkspaceBinarySnapshot
  ) => SessionFileErrorActions | undefined;
  /**
   * Context-menu actions for a path an agent wrote in Markdown. Unlike the
   * file-tree menu, this deliberately never offers download/share remotely:
   * outside the owning local Electron machine it is Copy Path only.
   */
  readonly buildMarkdownLinkMenuItems: (
    href: string,
    copyPath?: string
  ) => readonly MarkdownAgentFileLinkMenuItem[];
  /**
   * Handles Cmd/Ctrl-click on a Markdown file link when the user is on the
   * owning local Electron machine and has an external modifier action enabled.
   * Returns true when handled externally so the caller skips built-in preview.
   */
  readonly handleMarkdownLinkModifierClick: (
    href: string,
    event: LocalFileLinkModifierClickEvent
  ) => boolean;
  /**
   * The same actions as a menu, for the file tree's context menu and the side
   * panel's ⋯ menu. Stable across renders so a memoized tree row can take it.
   */
  readonly menuItems: readonly SessionFileMenuItem[];
};

/**
 * One resolver for "what can this client do with this session's files", shared
 * by the file tree context menu, the side panel ⋯ menu, and the file error
 * card. See `lib/session-file-actions.ts` for the local-host / remote split it
 * enforces; every surface renders what this returns and never re-derives it.
 */
export function useSessionFileActions({
  session,
  fileProvider,
}: {
  /** Null while the surface has no session yet; every action is then absent. */
  readonly session: SessionMeta | null | undefined;
  /**
   * Preview bytes cover ordinary downloads; the optional download path handles
   * larger files without entering the preview/editor cache.
   */
  readonly fileProvider?: {
    openFile(pathOrFileId: string): Promise<FileWorkspaceOpenResult>;
    downloadFile?(path: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  } | null;
}): SessionFileActions {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const postHog = usePostHog();
  const nativeShell = isNativeAppShell();
  const exportingRef = useRef(false);
  const downloadControllers = useRef(new Set<AbortController>());
  const largeDownloadInProgress = useRef(false);
  useEffect(
    () => () => {
      for (const controller of downloadControllers.current) controller.abort();
    },
    [session?.id]
  );
  // `session/file_action`: one event per user-invoked file action. Only the
  // extension bucket leaves the client, never the path.
  const trackFileAction = useCallback(
    (action: SessionFileAnalyticsAction, source: SessionFileAnalyticsSource, filePath: string) => {
      capturePostHogEvent(postHog, 'session/file_action', {
        action,
        source,
        file_kind: getAnalyticsFileKind(filePath),
      });
    },
    [postHog]
  );
  const [sharing, setSharing] = useState(false);
  const [pathLauncherPreference, setPathLauncherPreference] = useState(
    readStoredPathLauncherPreference
  );
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localHomeDir = useAtomValue(localHomeDirAtom);
  const localFileLinkModifierAction = useAtomValue(localFileLinkModifierActionAtom);
  const isElectronRenderer = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const isLocalMachine = Boolean(localMachineId) && session?.machineId === localMachineId;
  const platform = normalizeSessionFileActionPlatform(
    typeof window === 'undefined' ? undefined : window.__LODY_PLATFORM__?.os
  );

  const workspacePath = useSessionWorkspacePath(session, isLocalMachine ? localHomeDir : null);
  const rootMounts = useMemo(
    () => buildSessionFileRootMounts(session?.projectRun),
    [session?.projectRun]
  );

  const resolveHostPath = useCallback(
    (filePath: string) =>
      resolveLocalWorkspaceFilePath(
        workspacePath,
        filePath,
        isLocalMachine,
        isLocalMachine ? localHomeDir : null
      ),
    [isLocalMachine, localHomeDir, workspacePath]
  );

  const resolveSafeHostPath = useCallback(
    (filePath: string): string | null => {
      if (isNetworkOrDeviceLocalPath(filePath)) return null;
      const hostPath = resolveHostPath(filePath);
      return hostPath && !isNetworkOrDeviceLocalPath(hostPath) ? hostPath : null;
    },
    [resolveHostPath]
  );

  // Keep the Markdown menu's "Open in" target aligned with the session-header
  // launcher preference, including changes made in Settings while a chat stays
  // mounted behind another tab.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const refresh = () => setPathLauncherPreference(readStoredPathLauncherPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key === PATH_LAUNCHER_PREFERENCE_STORAGE_KEY) refresh();
    };
    window.addEventListener(PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT, refresh);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const reportLocalActionFailure = useCallback(
    (
      action: 'reveal' | 'open' | 'editor',
      filePath: string,
      resolvedPath: string | null,
      error: unknown
    ) => {
      const errorText =
        error instanceof Error
          ? error.message
          : error && typeof error === 'object' && 'error' in error
            ? String(error.error)
            : String(error);
      const details = {
        action,
        filePath,
        resolvedPath,
        workspacePath,
        sessionId: session?.id,
        machineId: session?.machineId,
        localMachineId,
        error: errorText,
        ...(error && typeof error === 'object' && !(error instanceof Error)
          ? { result: error }
          : {}),
        ...(error instanceof Error ? { stack: error.stack } : {}),
      };
      console.error('[session-file-actions] Local file action failed', details, error);
      const description =
        errorText === 'path_unresolved' || errorText === 'invalid_path'
          ? t(
              'sessions.fileActions.pathUnresolved',
              'The file path could not be resolved. Copy the details to check the requested path and workspace folder.'
            )
          : errorText === 'ipc_unavailable'
            ? t(
                'sessions.fileActions.bridgeUnavailable',
                'The desktop connection is unavailable. Restart Lody and try again.'
              )
            : errorText === 'not_found' || errorText === 'ENOENT' || errorText === 'ENOTDIR'
              ? t(
                  'sessions.fileActions.missingHelp',
                  'The file may have moved or been deleted. Refresh the preview and check its location.'
                )
              : errorText === 'unsupported_file_type'
                ? t(
                    'sessions.fileActions.runnableHelp',
                    'Opening programs, installers and scripts with their default app would run them, so Lody does not. Reveal the file in your file manager instead.'
                  )
                : errorText === 'EACCES' || errorText === 'EPERM'
                  ? t(
                      'sessions.fileActions.permissionHelp',
                      'Lody cannot access this file. Check file permissions and system privacy settings.'
                    )
                  : action === 'editor'
                    ? t(
                        'sessions.fileActions.editorHelp',
                        'Check that the selected editor is installed and its command is correct in Settings. You can also reveal the file in your file manager.'
                      )
                    : t(
                        'sessions.fileActions.systemOpenHelp',
                        'Try opening the file from your file manager. Copy the details below to inspect the system error.'
                      );
      const title =
        action === 'reveal'
          ? t('sessions.fileActions.revealFailed', 'Could not reveal that file.')
          : action === 'editor'
            ? t('sessions.pathLaunchFailed', 'Failed to open path')
            : t('sessions.fileActions.openFailed', 'Could not open that file.');
      toast.error(title, {
        description,
        duration: 10_000,
        action: {
          label: t('sessions.fileActions.copyErrorDetails', 'Copy error details'),
          onClick: () => {
            void writeTextToClipboard(JSON.stringify(details, null, 2)).then((copied) => {
              if (!copied)
                toast.error(t('sessions.fileViewer.pathCopyFailed', 'Failed to copy file path'));
            });
          },
        },
      });
    },
    [writeTextToClipboard, localMachineId, session?.id, session?.machineId, t, workspacePath]
  );

  const writePathToClipboard = useCallback(
    (target: string, writeText = writeTextToClipboard) => {
      if (!target) return;
      void (async () => {
        const copied = await writeText(target);
        if (copied) {
          toast.success(t('sessions.fileViewer.pathCopied', 'File path copied'));
        } else {
          toast.error(t('sessions.fileViewer.pathCopyFailed', 'Failed to copy file path'));
        }
      })();
    },
    [writeTextToClipboard, t]
  );

  /**
   * The absolute path of a file, when the surface can know it: the machine path
   * built from the owning workspace root, or the path itself when it already is
   * absolute. Workspace-relative paths stay unresolved until that root lands.
   */
  const resolveAbsoluteFilePath = useCallback(
    (filePath: string): string | null => {
      const trimmed = filePath.trim();
      if (!trimmed) return null;
      return resolveHostPath(trimmed) ?? (isAbsoluteFilePath(trimmed) ? trimmed : null);
    },
    [resolveHostPath]
  );

  const copyPath = useCallback(
    (filePath: string) => {
      // Copy works anywhere: the absolute machine path when it resolves, else
      // the path the caller holds. The file-error card and Markdown-link menu
      // keep this single action; the tree and side panel expose the explicit
      // relative/absolute pair instead.
      writePathToClipboard(resolveHostPath(filePath) ?? filePath.trim());
    },
    [resolveHostPath, writePathToClipboard]
  );

  const runEditorAction = useCallback(
    (launcher: PathLauncherOption, filePath: string) => {
      const path = resolveSafeHostPath(filePath);
      if (!path) {
        reportLocalActionFailure('editor', filePath, null, 'path_unresolved');
        return;
      }
      void (async () => {
        try {
          const services = getIpcServices();
          if (!services) {
            reportLocalActionFailure('editor', filePath, path, 'ipc_unavailable');
            return;
          }
          const result = await executePathLauncher(launcher, path, 'file');
          if (!result.launched && result.error !== 'launcher_not_approved')
            reportLocalActionFailure('editor', filePath, path, result);
        } catch (error) {
          reportLocalActionFailure('editor', filePath, path, error);
        }
      })();
    },
    [platform, reportLocalActionFailure, resolveSafeHostPath]
  );

  const launcherCandidates = useMemo(() => {
    if (!isElectronRenderer) return null;
    return getAvailablePathLauncherOptions({
      customLaunchers: pathLauncherPreference.customLaunchers,
      isElectron: true,
      platform,
    });
  }, [isElectronRenderer, pathLauncherPreference.customLaunchers, platform]);

  // The Files tree and preview continue to offer the configured selection as
  // soon as a local host path exists. Markdown needs the stricter probed list
  // below because it promises equivalence with the visible header control.
  const selectedEditorLauncher = useMemo(
    () =>
      launcherCandidates
        ? resolveSelectedPathLauncher(pathLauncherPreference.selectedLauncherId, launcherCandidates)
        : null,
    [launcherCandidates, pathLauncherPreference.selectedLauncherId]
  );

  const launcherProbes = useMemo(
    () =>
      isElectronRenderer && isLocalMachine && workspacePath && launcherCandidates
        ? buildPathLauncherProbes(launcherCandidates, workspacePath, platform)
        : null,
    [isElectronRenderer, isLocalMachine, launcherCandidates, platform, workspacePath]
  );

  // Built-ins need an availability probe. Custom launchers stay reachable so
  // their first explicit use can request native approval before main stores them.
  const [probeState, setProbeState] = useState<{
    readonly status: 'idle' | 'pending' | 'ready' | 'failed';
    readonly availableIds: ReadonlySet<string>;
  }>(() => {
    if (!launcherProbes) return { status: 'idle', availableIds: new Set() };
    const cached = peekAvailablePathLaunchers(launcherProbes);
    return cached
      ? { status: 'ready', availableIds: cached }
      : { status: 'pending', availableIds: new Set() };
  });
  useEffect(() => {
    if (!launcherProbes) {
      setProbeState((prev) =>
        prev.status === 'idle' && prev.availableIds.size === 0
          ? prev
          : { status: 'idle', availableIds: new Set() }
      );
      return undefined;
    }
    const cached = peekAvailablePathLaunchers(launcherProbes);
    if (cached) {
      setProbeState((prev) =>
        prev.status === 'ready' && prev.availableIds === cached
          ? prev
          : { status: 'ready', availableIds: cached }
      );
      return undefined;
    }
    const services = getIpcServices();
    if (!services) {
      setProbeState((prev) =>
        prev.status === 'failed' && prev.availableIds.size === 0
          ? prev
          : { status: 'failed', availableIds: new Set() }
      );
      return undefined;
    }
    let cancelled = false;
    setProbeState((prev) =>
      prev.status === 'pending' && prev.availableIds.size === 0
        ? prev
        : { status: 'pending', availableIds: new Set() }
    );
    void probePathLaunchersCached(
      (payload) => services.app.probePathLaunchers(payload),
      launcherProbes
    ).then(
      (availableIds) => {
        if (!cancelled) setProbeState({ status: 'ready', availableIds });
      },
      () => {
        if (!cancelled) setProbeState({ status: 'failed', availableIds: new Set() });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [launcherProbes]);

  const availableEditorLaunchers = useMemo(() => {
    if (!launcherCandidates) return null;
    const options = launcherCandidates.filter(
      (launcher) =>
        launcher.kind === 'custom' || probeState.availableIds.has(getPathLauncherId(launcher))
    );
    if (options.length === 0) return null;
    const selected = resolveSelectedPathLauncher(
      pathLauncherPreference.selectedLauncherId,
      options
    );
    return {
      selected,
      alternatives: options.filter(
        (option) => getPathLauncherId(option) !== getPathLauncherId(selected)
      ),
    };
  }, [launcherCandidates, pathLauncherPreference.selectedLauncherId, probeState.availableIds]);

  // ONE decision for both halves, and `hasHostPath` is the real thing: an
  // Electron renderer on the owning machine still cannot reach a shell until
  // that machine's path metadata resolves. Deriving it from `localHost` was
  // circular — it offered editor/reveal actions that could only fail while the
  // rows loaded, and hid the download that would have worked.
  const availability = useMemo(
    () =>
      resolveSessionFileActionAvailability({
        isElectronRenderer,
        isLocalMachine,
        hasHostPath: workspacePath !== null,
        hasFileProvider: Boolean(fileProvider),
      }),
    [fileProvider, isElectronRenderer, isLocalMachine, workspacePath]
  );

  const localHost = useMemo<SessionFileLocalHostActionSet | null>(() => {
    if (!session || !availability.localHost) return null;

    const runLocalAction = (
      action: 'reveal' | 'open' | 'editor',
      filePath: string,
      run: (
        services: NonNullable<ReturnType<typeof getIpcServices>>,
        path: string
      ) => Promise<unknown | null>
    ) => {
      const path = resolveHostPath(filePath);
      if (!path) {
        reportLocalActionFailure(action, filePath, null, 'path_unresolved');
        return;
      }
      void (async () => {
        try {
          const services = getIpcServices();
          if (!services) {
            reportLocalActionFailure(action, filePath, path, 'ipc_unavailable');
            return;
          }
          const failure = await run(services, path);
          if (failure !== null) reportLocalActionFailure(action, filePath, path, failure);
        } catch (error) {
          reportLocalActionFailure(action, filePath, path, error);
        }
      })();
    };

    return {
      revealLabel: resolveRevealFileLabel(platform, t),
      openLabel: (filePath: string) => resolveOpenFileLabel(filePath, t),
      reveal: (filePath) =>
        runLocalAction('reveal', filePath, async (services, path) => {
          const result = await services.app.revealLocalPath(path);
          return result.revealed ? null : result;
        }),
      openInDefaultApp: (filePath) =>
        runLocalAction('open', filePath, async (services, path) => {
          if (isNetworkOrDeviceLocalPath(filePath) || isNetworkOrDeviceLocalPath(path)) {
            return 'unsupported_file_type';
          }
          const result = await services.app.openLocalPath(path);
          return result.opened ? null : result;
        }),
      editor: selectedEditorLauncher
        ? {
            label: t('sessions.fileActions.openInEditor', 'Open in {{editor}}', {
              editor: selectedEditorLauncher.label,
            }),
            open: (filePath) => runEditorAction(selectedEditorLauncher, filePath),
          }
        : null,
    };
  }, [
    availability.localHost,
    runEditorAction,
    platform,
    reportLocalActionFailure,
    resolveHostPath,
    selectedEditorLauncher,
    session,
    t,
  ]);

  const download = useMemo(() => {
    if (!session || !availability.download || !fileProvider) return null;

    // Preview stays bounded. Paid machines can supply original bytes in small chunks
    // through the separately negotiated download path when preview cannot return them.
    const reportUnavailable = (reason: CodeCollabContentUnavailableReason | 'no-bytes') => {
      if (reason === 'deleted') {
        toast.error(t('sessions.fileActions.fileMissing', 'That file no longer exists.'));
        return;
      }
      if (reason === 'text-too-large' || reason === 'blob-too-large' || reason === 'no-bytes') {
        toast.error(
          t(
            'sessions.fileActions.downloadTooLarge',
            'This file is too large to download from here. Open it on the machine that owns it.'
          )
        );
        return;
      }
      toast.error(t('sessions.fileActions.downloadFailed', 'Could not download that file.'));
    };

    return (filePath: string) => {
      if (nativeShell) {
        if (exportingRef.current) return;
        exportingRef.current = true;
        setSharing(true);
      }
      const controller = new AbortController();
      downloadControllers.current.add(controller);
      void (async () => {
        try {
          const exportBytes = async (bytes: Uint8Array) => {
            await saveBytesAsFile(filePath, bytes);
          };
          const downloadOriginal = async () => {
            if (largeDownloadInProgress.current) return true;
            largeDownloadInProgress.current = true;
            try {
              const bytes = await fileProvider.downloadFile?.(filePath, controller.signal);
              controller.signal.throwIfAborted();
              if (!bytes) return false;
              await exportBytes(bytes);
              return true;
            } finally {
              largeDownloadInProgress.current = false;
            }
          };
          const result = await fileProvider.openFile(filePath);
          controller.signal.throwIfAborted();
          if (result.status !== 'ready') {
            if (
              (result.reason === 'text-too-large' || result.reason === 'blob-too-large') &&
              (await downloadOriginal())
            )
              return;
            reportUnavailable(result.reason);
            return;
          }
          const snapshot = result.snapshot;
          if (snapshot.kind === 'text') {
            await exportBytes(new TextEncoder().encode(snapshot.text));
            return;
          }
          if (snapshot.kind === 'binary' && snapshot.bytes) {
            await exportBytes(snapshot.bytes);
            return;
          }
          // A `binary` snapshot with no bytes is the machine declining to send
          // them, which is the same "too big for one response" situation.
          if (await downloadOriginal()) return;
          reportUnavailable('no-bytes');
        } catch {
          if (controller.signal.aborted) return;
          toast.error(
            nativeShell
              ? t('sessions.fileActions.shareFailed', 'Could not share that file.')
              : t('sessions.fileActions.downloadFailed', 'Could not download that file.')
          );
        } finally {
          downloadControllers.current.delete(controller);
          if (nativeShell) {
            exportingRef.current = false;
            setSharing(false);
          }
        }
      })();
    };
  }, [availability.download, fileProvider, nativeShell, session, t]);

  const buildErrorActions = useCallback(
    (
      filePath: string,
      snapshot?: FileWorkspaceBinarySnapshot
    ): SessionFileErrorActions | undefined => {
      const trimmed = filePath.trim();
      if (!session || !trimmed) return undefined;
      const onCopyPath = () => {
        trackFileAction('copy_path', 'file_fallback', trimmed);
        copyPath(trimmed);
      };
      if (!localHost || !resolveHostPath(trimmed))
        return {
          onCopyPath,
          ...(nativeShell && download && snapshot?.bytes
            ? {
                onShare: () => {
                  trackFileAction('native_share', 'file_fallback', trimmed);
                  download(trimmed);
                },
                sharing,
              }
            : {}),
        };
      return {
        onCopyPath,
        localHost: {
          openTarget: resolveOpenFileTarget(trimmed),
          revealLabel: localHost.revealLabel,
          onOpen: () => {
            trackFileAction('open_external', 'file_fallback', trimmed);
            localHost.openInDefaultApp(trimmed);
          },
          onReveal: () => {
            trackFileAction('reveal', 'file_fallback', trimmed);
            localHost.reveal(trimmed);
          },
        },
      };
    },
    [copyPath, download, localHost, nativeShell, resolveHostPath, session, sharing, trackFileAction]
  );

  const buildMarkdownLinkMenuItems = useCallback(
    (href: string, originalPath?: string): readonly MarkdownAgentFileLinkMenuItem[] => {
      const filePath = resolveDirectMarkdownFileOpenTarget(href)?.filePath;
      const copyTarget = originalPath ?? getMarkdownAgentFileCopyPath(href);
      const withPath = (act: (filePath: string) => void) => () => {
        if (filePath) act(filePath);
      };

      const items: MarkdownAgentFileLinkMenuItem[] = [
        {
          kind: 'action',
          id: 'copy-path',
          label: t('sessions.fileActions.copyPath', 'Copy Path'),
          icon: Copy,
          run: () => {
            trackFileAction('copy_path', 'md_link_context_menu', copyTarget);
            writePathToClipboard(copyTarget);
          },
        },
      ];

      // The exact same local-host gate protects every path handed to Electron.
      // A remote agent's href can still be copied, but must never reach this
      // viewer's shell or advertise actions that will fail.
      if (!filePath || !localHost || !resolveSafeHostPath(filePath)) return items;

      items.push({
        kind: 'action',
        id: 'open-file',
        label: t('sessions.fileActions.openFile', 'Open File'),
        icon: ExternalLink,
        run: withPath((path) => {
          trackFileAction('open_external', 'md_link_context_menu', path);
          localHost.openInDefaultApp(path);
        }),
      });
      if (availableEditorLaunchers) {
        items.push({
          kind: 'action',
          id: 'open-in-editor',
          label: t('sessions.fileActions.openInEditor', 'Open in {{editor}}', {
            editor: availableEditorLaunchers.selected.label,
          }),
          icon: ExternalLink,
          run: withPath((path) => {
            trackFileAction('open_in_editor', 'md_link_context_menu', path);
            runEditorAction(availableEditorLaunchers.selected, path);
          }),
        });
      }

      const alternatives = availableEditorLaunchers?.alternatives ?? [];
      if (alternatives.length > 0) {
        items.push({
          kind: 'submenu',
          id: 'open-with',
          label: t('sessions.fileActions.openWith', 'Open with'),
          icon: ExternalLink,
          items: alternatives.map((launcher) => ({
            kind: 'action' as const,
            id: `open-with:${getPathLauncherId(launcher)}`,
            label: launcher.label,
            icon: ExternalLink,
            run: withPath((path) => {
              trackFileAction('open_with', 'md_link_context_menu', path);
              runEditorAction(launcher, path);
            }),
          })),
        });
      }

      items.push({
        kind: 'action',
        id: 'reveal',
        label: localHost.revealLabel,
        icon: FolderOpen,
        run: withPath((path) => {
          trackFileAction('reveal', 'md_link_context_menu', path);
          localHost.reveal(path);
        }),
      });
      return items;
    },
    [
      writePathToClipboard,
      availableEditorLaunchers,
      localHost,
      resolveSafeHostPath,
      runEditorAction,
      t,
      trackFileAction,
    ]
  );

  const handleMarkdownLinkModifierClick = useCallback(
    (href: string, event: LocalFileLinkModifierClickEvent): boolean => {
      if (
        !isLocalFileLinkModifierClick(event, {
          isElectron: isElectronRenderer,
          platform,
        })
      ) {
        return false;
      }
      if (localFileLinkModifierAction === 'built-in') return false;
      const filePath = resolveDirectMarkdownFileOpenTarget(href)?.filePath;
      if (!filePath || !localHost) return false;
      // Multi-repo additional/link member display paths resolve against a separate
      // machine root rather than the main workspace root; keep them in preview.
      if (
        !isAbsoluteFilePath(filePath) &&
        !/^~(?:[\\/]|$)/u.test(filePath.trim()) &&
        toSessionFileRequestPath(filePath, rootMounts).rootId !== undefined
      ) {
        return false;
      }
      // The exact same local-host and non-network/device gate protects Electron IPC.
      if (!resolveSafeHostPath(filePath)) return false;

      if (localFileLinkModifierAction === 'editor') {
        const editorLauncher =
          probeState.status === 'ready'
            ? (availableEditorLaunchers?.selected ?? null)
            : selectedEditorLauncher;
        if (!editorLauncher) return false;
        trackFileAction('open_in_editor', 'md_link_modifier_click', filePath);
        runEditorAction(editorLauncher, filePath);
        return true;
      }

      trackFileAction('open_external', 'md_link_modifier_click', filePath);
      localHost.openInDefaultApp(filePath);
      return true;
    },
    [
      availableEditorLaunchers,
      isElectronRenderer,
      localFileLinkModifierAction,
      localHost,
      platform,
      probeState.status,
      resolveSafeHostPath,
      rootMounts,
      runEditorAction,
      selectedEditorLauncher,
      trackFileAction,
    ]
  );

  const menuItems = useMemo<readonly SessionFileMenuItem[]>(() => {
    if (!session) return [];
    const items: SessionFileMenuItem[] = [
      {
        id: 'copy-relative-path',
        label: t('sessions.fileViewer.copyRelativePath', 'Copy relative path'),
        icon: Copy,
        run: (filePath, writeText) => {
          trackFileAction('copy_path', 'file_menu', filePath);
          writePathToClipboard(filePath.trim(), writeText);
        },
        isAvailable: (filePath) => !isAbsoluteFilePath(filePath),
      },
      {
        id: 'copy-absolute-path',
        label: t('sessions.fileViewer.copyAbsolutePath', 'Copy absolute path'),
        icon: Copy,
        run: (filePath, writeText) => {
          trackFileAction('copy_path', 'file_menu', filePath);
          const target = resolveAbsoluteFilePath(filePath);
          if (target) writePathToClipboard(target, writeText);
        },
        isAvailable: (filePath) => resolveAbsoluteFilePath(filePath) !== null,
      },
    ];
    if (localHost?.editor) {
      const editor = localHost.editor;
      items.push({
        id: 'open-in-editor',
        label: editor.label,
        icon: ExternalLink,
        run: (filePath) => {
          trackFileAction('open_in_editor', 'file_menu', filePath);
          editor.open(filePath);
        },
      });
    }
    if (localHost) {
      items.push({
        id: 'reveal',
        label: localHost.revealLabel,
        icon: FolderOpen,
        run: (filePath) => {
          trackFileAction('reveal', 'file_menu', filePath);
          localHost.reveal(filePath);
        },
      });
    }
    if (download) {
      items.push({
        id: 'download',
        label: nativeShell
          ? t('sessions.fileActions.share', 'Share file…')
          : t('sessions.fileActions.download', 'Download file'),
        icon: nativeShell ? Share2 : Download,
        run: (filePath) => {
          trackFileAction(nativeShell ? 'native_share' : 'download', 'file_menu', filePath);
          download(filePath);
        },
      });
    }
    return items;
  }, [
    writePathToClipboard,
    download,
    localHost,
    nativeShell,
    resolveAbsoluteFilePath,
    session,
    t,
    trackFileAction,
  ]);

  return {
    workspacePath,
    resolveHostPath,
    copyPath,
    localHost,
    download,
    buildErrorActions,
    buildMarkdownLinkMenuItems,
    handleMarkdownLinkModifierClick,
    menuItems,
  };
}

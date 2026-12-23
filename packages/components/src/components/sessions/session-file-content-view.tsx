import { control, radius as sharedRadius, text } from '@lody/ui/tokens/scales.stylex';
import { tooltip } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { ReadOnlyHtmlPreview } from './read-only-html-preview';
import { PagedFileViewer } from './paged-file-viewer';
import * as stylex from '@stylexjs/stylex';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { eventRefs } from '../../plugins/session-events';
import { usePluginFileEditor } from '../../plugins/shell-surfaces';
import {
  Copy,
  Download,
  Eye,
  EyeClosed,
  MessageCircle,
  Pencil,
  Play,
  LockKeyhole,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Square,
  WrapText,
} from 'lucide-react';
import { Spinner } from '@/ui/spinner';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import {
  getMachineFlockLocalProjects,
  type SessionId,
  type SessionMeta,
  type VisualAnnotationReferencePayload,
} from '@lody/shared';
import { useAtomValue, useSetAtom } from 'jotai';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { usePopupWindow, useWindowClipboard } from '@/lib/popup-window-context';
import {
  clearFileViewerUnsavedDraft,
  getFileViewerViewStateEpoch,
  peekFileViewerUnsavedDraft,
  readFileViewerScrollTop,
  saveFileViewerScrollTop,
  saveFileViewerUnsavedDraft,
} from './side-panel/file-viewer-view-state-cache';
import { useActiveVSCodeTheme, useResolvedTheme } from '../../theme-provider';
import {
  conversationFontSizeAtom,
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  extendedCodeLanguagesEnabledAtom,
  fileViewerWordWrapAtom,
  getMachineMetaByIdAtomFamily,
  userAtom,
} from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { runtimeAtom } from '@/atoms/runtime';
import {
  resolveSessionLocalFileSource,
  resolveSessionLocalProjectRootPath,
} from '@/lib/session-local-file-source';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import {
  LocalHtmlPreviewConsentDialog,
  LocalHtmlPreviewFrame,
  useLocalHtmlPreview,
} from './local-html-preview';
import { chooseSessionFileSurfaceSource } from '@/lib/session-file-source-selection';
import { resolveEffectiveCodeCollabWorkspaceId } from '@/lib/code-collab-workspace-id';
import {
  createLocalProjectIpcFileTransport,
  createLocalProjectRpcFileTransport,
} from '@/lib/local-project-rpc-file-provider';
import { ScrollArea } from '@lody/ui/scroll-area';
import {
  hasSessionFileLspProvider,
  type SessionFileProvider,
  type SessionFileProviderEntry,
} from '@/lib/session-file-provider';
import type { CodeCollabTextChangeCheckResult } from '@/lib/code-collab-session-file-provider';
import {
  sessionFileOpenResultToContentLoadResult,
  type SessionFileContentSnapshot,
  type SessionFileContentLoadResult,
} from '@/lib/session-file-content-snapshot';
import { normalizePinnedProviderOpenResult } from '@/lib/session-file-provider-open-result';
import { SessionFileBinaryPreview } from './session-file-binary-preview';
import { SessionFileCsvPreview } from './session-file-csv-preview';
import { DocumentSelectionSurface } from './document-selection-surface';
import type { DocumentSelection } from '@/lib/document-selection';
import { SessionFileImagePreview } from './session-file-image-preview';
import { MarkdownRenderer } from '../ai-gui/markdown-renderer';
import { MarkdownFileResources } from '../ai-gui/markdown-file-image';
import { SessionLinkProvider } from '../ai-gui/session-link-context';
import { isSvgPath } from '@/lib/image-file-preview';
import { isPdfFilePath } from '@/lib/pdf-file-preview';
import { logCodeCollabDebug } from '@/lib/code-collab-debug';
import {
  decideCodeCollabLiveTextUpdate,
  RecentLocalTextEchoTracker,
} from '@/lib/code-collab-live-text-update';
import {
  getSessionFileLanguageId,
  getSessionFileMonacoLanguageId,
  isSessionFileShikiLanguage,
  isSessionMarkdownPath,
} from '@/lib/session-file-language';
import { getOfficePreviewKind } from '@/lib/session-file-office-source';
import { saveBytesAsFile } from '@/lib/download-file';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent, getAnalyticsFileKind } from '@/lib/posthog-analytics';
import { useCodeCollabLiveText } from '@/hooks/use-code-collab-live-text';
import { useMachineFlockRows } from '@/hooks/use-machine-flock-rows';
import { LazySessionMonacoTextViewer } from './lazy-session-monaco-text-viewer';
import type { SessionMonacoExternalTextUpdate } from './session-monaco-text-viewer';
import {
  useCodeCollabSaveText,
  type SessionFileLiveSyncStatus,
  type SessionFileSaveStatus,
} from '@/hooks/use-code-collab-save-text';
import { Button } from '@lody/ui/button';
import { Tabs } from '@lody/ui/tabs';
import { Tooltip } from '@lody/ui/tooltip';
import { useCodeCollabLsp, type CodeCollabLspState } from '@/hooks/use-code-collab-lsp';
import { useLatestRef } from '@/hooks/use-latest-ref';
import {
  buildCodeCollabMonacoUri,
  registerCodeCollabMonacoModelProvider,
} from '@/lib/code-collab-monaco-model-provider';
import {
  normalizeSessionMonacoSelectedLines,
  type SessionMonacoSelectedLines,
} from '@/lib/session-monaco-viewer-state';
import type { SessionMonacoSelectionRestore } from '@/lib/session-monaco-editor-controller';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { FamiconsCloudOfflineOutline } from '@/components/icons/famicons-cloud-offline-outline';
import { SessionFileErrorState } from './session-file-error-state';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useIsMobile } from '@/hooks/use-mobile';
import { isNativeAppShell } from '@/lib/native-platform';
import { isDesktopLayoutShell } from '@/lib/device-class';
import { useCloudQueryState } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { SessionShikiTextViewer } from './session-shiki-text-viewer';
import { ManagedPreviewSurface } from './managed-preview-surface';
import { useTextBoundScriptOptIn } from './use-text-bound-script-opt-in';

import { getExecutableHtmlPreviewSupport } from './managed-preview-frame-cache';
import {
  buildStaticHtmlPreviewDocument,
  getStaticHtmlPreviewLogicalUrl,
} from './static-html-preview-document';
const styles = stylex.create({
  spinner16: { width: '16px', height: '16px', flexShrink: 0 },
  spinner14: { width: '14px', height: '14px', flexShrink: 0 },
  markdownPreview: {
    width: '100%',
    maxWidth: '48rem',
    marginInline: 'auto',
    padding: {
      default: '12px',
      '@media (min-width: 640px)': '16px',
    },
    userSelect: 'text',
  },
  centeredState: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    padding: '12px',
    textAlign: 'center',
    fontSize: '0.875rem',
    color: 'hsl(var(--muted-foreground))',
  },
  previewFrame: {
    position: 'relative',
    height: '100%',
    minHeight: 0,
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--background))',
  },
  previewLoading: {
    position: 'absolute',
    insetBlockStart: '12px',
    insetInlineEnd: '12px',
    pointerEvents: 'none',
    borderRadius: '4px',
    backgroundColor: 'hsl(var(--background) / 0.9)',
    padding: '6px',
    color: 'hsl(var(--muted-foreground))',
    boxShadow: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
  previewError: {
    position: 'absolute',
    insetBlockEnd: '12px',
    insetInline: '12px',
    display: 'flex',
    alignItems: 'flex-start',
    gap: '8px',
    borderRadius: '6px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--status-warning) / 0.3)',
    backgroundColor: 'hsl(var(--background) / 0.95)',
    paddingBlock: '8px',
    paddingInline: '12px',
    fontSize: '0.75rem',
    lineHeight: '1rem',
    color: 'hsl(var(--foreground))',
    boxShadow: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
  previewErrorIcon: {
    marginTop: '2px',
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: 'hsl(var(--status-warning))',
  },
  contentColumn: { display: 'flex', height: '100%', minHeight: 0, flexDirection: 'column' },
  contentFlexible: { minHeight: 0, flex: 1 },
  truncatedNote: {
    paddingBlock: '8px',
    paddingInline: '12px',
    fontSize: '0.75rem',
    lineHeight: '1rem',
    color: 'hsl(var(--muted-foreground))',
  },
  viewerRoot: {
    display: 'flex',
    height: '100%',
    minHeight: 0,
    flexDirection: 'column',
    overflow: 'hidden',
  },
  toolbar: {
    display: 'flex',
    height: '36px',
    minHeight: '36px',
    flexShrink: 0,
    alignItems: 'center',
    gap: '8px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'color-mix(in oklab, hsl(var(--border)) 60%, transparent)',
    backgroundColor: 'hsl(var(--background))',
    paddingInline: '12px',
  },
  toolbarDivider: {
    width: '1px',
    height: '14px',
    flexShrink: 0,
    backgroundColor: 'color-mix(in oklab, hsl(var(--border)) 80%, transparent)',
  },
  segmentedTrack: {
    height: '26px',
  },
  segmentedViewTab: {
    minWidth: '44px',
    paddingInline: '10px',
    fontSize: text.footnoteSize,
  },
  toolbarPath: {
    minWidth: 0,
    flex: '1 1 0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '12px',
    lineHeight: '16px',
    color: 'hsl(var(--muted-foreground))',
  },
  toolbarActions: {
    display: 'flex',
    marginInlineStart: 'auto',
    flexShrink: 0,
    alignItems: 'center',
    gap: '2px',
  },
  toolButton: {
    display: 'flex',
    width: '26px',
    height: '26px',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '6px',
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': 'hsl(var(--foreground))',
    },
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--hover))',
    },
    cursor: {
      default: null,
      ':disabled': 'not-allowed',
    },
    opacity: {
      default: null,
      ':disabled': control.disabledOpacity,
    },
  },
  toolButtonActive: { color: 'hsl(var(--foreground))' },
  saveAvailable: {
    color: {
      default: 'hsl(var(--status-warning))',
      ':hover': 'hsl(var(--status-warning))',
    },
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--status-warning) / 0.1)',
    },
  },
  icon: { width: '14px', height: '14px' },
  iconSmall: { width: '12px', height: '12px', flexShrink: 0 },
  contentBody: { position: 'relative', minHeight: 0, flex: 1, overflow: 'hidden' },
  fullSize: { width: '100%', height: '100%' },
  fullMinContent: { minWidth: 0, minHeight: '100%' },
  sourceTextarea: {
    width: '100%',
    height: '100%',
    minHeight: '240px',
    resize: 'none',
    overflow: 'auto',
    borderWidth: 0,
    backgroundColor: 'hsl(var(--background))',
    padding: '12px',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.75rem',
    lineHeight: '1.25rem',
    color: 'hsl(var(--foreground))',
    outline: 'none',
  },
  previewToggleTooltip: {
    [tooltip.text]: 'var(--text-xs)',
    [tooltip.leading]: 'var(--text-xs--line-height)',
  },
  previewToggle: {
    display: 'flex',
    width: '24px',
    height: '24px',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '4px',
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--accent))',
    },
    color: {
      default: null,
      ':hover': 'hsl(var(--foreground))',
    },
  },
  previewToggleActive: { color: 'hsl(var(--foreground))' },
  previewToggleInactive: { color: 'hsl(var(--muted-foreground))' },
  smallTooltip: { fontSize: '0.75rem' },
  statusBar: {
    display: 'flex',
    height: '24px',
    minHeight: '24px',
    flexShrink: 0,
    alignItems: 'center',
    gap: '8px',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border) / 0.5)',
    backgroundColor: 'hsl(var(--background))',
    paddingInline: '8px',
    fontSize: '11px',
    lineHeight: text.captionLeading,
    color: 'hsl(var(--muted-foreground))',
  },
  statusItems: {
    display: 'flex',
    minWidth: 0,
    flex: 1,
    alignItems: 'center',
    gap: '6px',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
  },
  statusItem: { display: 'flex', minWidth: 0, flexShrink: 0, alignItems: 'center', gap: '4px' },
  statusSeparator: { marginInlineEnd: '2px', color: 'hsl(var(--muted-foreground) / 0.55)' },
  statusDot: { width: '6px', height: '6px', flexShrink: 0, borderRadius: sharedRadius.full },
  statusPositiveDot: { backgroundColor: '#10b981' },
  statusMutedDot: { backgroundColor: 'hsl(var(--muted-foreground) / 0.5)' },
  statusWarningDot: { backgroundColor: '#f59e0b' },
  statusDangerDot: { backgroundColor: 'hsl(var(--destructive))' },
  statusDanger: { color: 'hsl(var(--destructive))' },
  statusWarning: {
    color: {
      default: '#b45309',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        '#fcd34d',
    },
  },
  statusPositive: { color: 'hsl(var(--foreground))' },
  screenReaderOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  conflictBanner: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'rgb(245 158 11 / 0.3)',
    backgroundColor: 'rgb(245 158 11 / 0.1)',
    paddingBlock: '4px',
    paddingInline: '8px',
    fontSize: '11px',
    color: {
      default: '#92400e',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        '#fcd34d',
    },
  },
  conflictCopy: { color: 'hsl(var(--muted-foreground))' },
  conflictActions: { display: 'flex', marginInlineStart: 'auto', gap: '6px' },
  lspPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border))',
    backgroundColor: 'hsl(var(--muted) / 0.3)',
    paddingBlock: '8px',
    paddingInline: '12px',
    fontSize: '0.75rem',
    lineHeight: '1rem',
  },
  lspHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
  lspTitle: { fontWeight: 500, color: 'hsl(var(--foreground))' },
  foreground: { color: 'hsl(var(--foreground))' },
  muted: { color: 'hsl(var(--muted-foreground))' },
  destructive: { color: 'hsl(var(--destructive))' },
  lspList: { display: 'flex', flexDirection: 'column', gap: '2px' },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  locationButton: {
    width: '100%',
    overflow: 'hidden',
    textAlign: 'left',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': 'hsl(var(--foreground))',
    },
    textDecoration: {
      default: null,
      ':hover': 'underline',
    },
  },
  crossFile: { fontWeight: 500, color: 'hsl(var(--foreground))' },
});

type ViewData = { status: 'loading' } | SessionFileContentLoadResult;

// Only a plan refusal from the machine reaches this component. Query the
// current workspace on demand so a paid or pending checkout never sees an upsell.
function WebPreviewLimit({
  limitBytes,
  ...props
}: React.ComponentProps<typeof SessionFileErrorState> & { limitBytes: number }) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  const isMobile = useIsMobile();
  const { openSettings } = useOpenSettings();
  const { data, error } = useCloudQueryState(
    cloudOperations.billing.getWorkspaceBillingEntitlement,
    !isMobile && slug && workspaceId ? { workspaceId } : 'skip'
  );
  if (
    isMobile ||
    !slug ||
    !workspaceId ||
    error ||
    data?.effectivePlanTier !== 'free' ||
    data.checkoutPending
  ) {
    return <SessionFileErrorState {...props} />;
  }
  return (
    <SessionFileErrorState
      {...props}
      upgrade={{ limitBytes, onClick: () => openSettings('billing') }}
    />
  );
}

type ProviderEditorSelectionState = {
  readonly anchorOffset: number;
  readonly headOffset: number;
  readonly isEmpty: boolean;
};

type StableProviderEditorSelection = {
  readonly fileId: string;
  readonly anchorOffset: number;
  readonly headOffset: number;
};

type CodeCollabTextChangeChecker = {
  checkTextChanged(pathOrFileId: string): Promise<CodeCollabTextChangeCheckResult>;
};

export type SessionFileSaveViewState = {
  readonly dirty: boolean;
  readonly canSave: boolean;
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly error: boolean;
};

const EMPTY_SESSION_FILE_SAVE_VIEW_STATE: SessionFileSaveViewState = {
  dirty: false,
  canSave: false,
  saving: false,
  conflict: false,
  error: false,
};

export type SessionFileContentViewProps = {
  sessionId: SessionId;
  session: SessionMeta;
  filePath: string;
  fileId?: string;
  startLine?: number;
  endLine?: number;
  focusRequestSeq?: number;
  /** Explicit user request to enter rendered HTML for this open action. */
  htmlPreviewRequestSeq?: number;
  /** Mobile file opens start in preview; desktop keeps explicit script opt-in. */
  defaultHtmlPreview?: boolean;
  /** Require explicit editing on each mobile file open. */
  defaultReadOnly?: boolean;
  saveRequestSeq?: number;
  copyMarkdownRequestSeq?: number;
  sessionLinksEnabled?: boolean;
  /**
   * Mobile file drawers use the platform text surface for Markdown source so
   * long-press opens the OS selection controls instead of Monaco's desktop
   * context menu. Rendered Markdown opts into native selection as well.
   */
  preferNativeMarkdownSelection?: boolean;
  className?: string;
  active?: boolean;
  fileProvider?: SessionFileProvider | null;
  fileProviderPending?: boolean;
  fileProviderMessage?: string;
  // Role granted by the provider for the current participant. When the
  // file provider's role is `write` or `host`, a live-collaborative text
  // file is rendered through an editable Monaco surface; every other
  // role / source-state combination keeps the viewer read-only.
  fileProviderRole?: import('@lody/shared').CodeCollabRole;
  // Fired when the editable provider surface changes save-related state.
  // The parent tab shell uses this to show dirty/saving/conflict indicators
  // and to decide whether the active file can respond to Cmd/Ctrl+S.
  onSaveStateChange?: (state: SessionFileSaveViewState) => void;
  // Fired by the inline LSP panel when the user clicks a cross-file
  // result. The container (session-detail) routes this through the
  // viewer-tab manager so the target file replaces / opens alongside
  // the current tab. Unwired: cross-file LSP results render as plain
  // text in the panel (current pre-cross-file-nav behavior).
  onOpenFile?: (target: {
    readonly filePath: string;
    readonly fileId?: string;
    readonly line?: number;
    readonly character?: number;
  }) => void;
  /** Switch to the diff view for this file when it has workspace changes. */
  onOpenDiff?: (filePath: string) => void;
  visualAnnotationReferenceKeys?: readonly string[];
  onAddVisualAnnotationToChat?: (reference: VisualAnnotationReferencePayload) => boolean | void;
  onAddSelectionToChat?: (selection: DocumentSelection) => boolean;
  onToggleVisualAnnotationInChat?: (reference: VisualAnnotationReferencePayload) => boolean | void;
};

const isHtmlPath = (filePath: string): boolean => /\.(?:html|htm)$/iu.test(filePath);

// The local-project read defaults to a 64 KiB PREVIEW budget, which is right
// for a mention popover and wrong for the file viewer — it truncated anything
// past 64 KiB behind a banner. Ask for the machine's whole allowance instead;
// it clamps this to its own hard ceiling.
const LOCAL_FILE_VIEWER_READ_MAX_BYTES = 5 * 1024 * 1024;

function getCodeCollabTextChangeChecker(
  provider: SessionFileProvider
): CodeCollabTextChangeChecker | null {
  return typeof (provider as Partial<CodeCollabTextChangeChecker>).checkTextChanged === 'function'
    ? (provider as unknown as CodeCollabTextChangeChecker)
    : null;
}

function SessionFileContentViewImpl({
  sessionId,
  session,
  filePath,
  fileId,
  startLine,
  endLine,
  focusRequestSeq,
  htmlPreviewRequestSeq,
  defaultHtmlPreview = false,
  defaultReadOnly = false,
  saveRequestSeq,
  copyMarkdownRequestSeq,
  sessionLinksEnabled = false,
  preferNativeMarkdownSelection = false,
  className,
  active = true,
  fileProvider,
  fileProviderPending,
  fileProviderMessage,
  fileProviderRole,
  onSaveStateChange,
  onOpenFile,
  onOpenDiff,
  visualAnnotationReferenceKeys,
  onAddVisualAnnotationToChat,
  onAddSelectionToChat,
  onToggleVisualAnnotationInChat,
}: SessionFileContentViewProps) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const postHog = usePostHog();
  const tRef = useLatestRef(t);
  const onSaveStateChangeRef = useLatestRef(onSaveStateChange);
  const activeVSCodeTheme = useActiveVSCodeTheme();
  const resolvedTheme = useResolvedTheme();
  // Global, persisted line-wrap preference. The Monaco viewer reads the same
  // atom; the top-bar toggle only needs the value + setter to reflect/flip it.
  const wordWrapEnabled = useAtomValue(fileViewerWordWrapAtom);
  const setWordWrapEnabled = useSetAtom(fileViewerWordWrapAtom);
  // Match the main conversation Markdown typography (settings → font size).
  const conversationFontSize = useAtomValue(conversationFontSizeAtom);
  const extendedCodeLanguagesEnabled = useAtomValue(extendedCodeLanguagesEnabledAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceRuntime = useAtomValue(runtimeAtom);
  const effectiveWorkspaceId = resolveEffectiveCodeCollabWorkspaceId({
    currentWorkspaceId: workspaceId,
    runtimeWorkspaceId: workspaceRuntime?.workspaceId,
  });
  const sessionMachine = useAtomValue(getMachineMetaByIdAtomFamily(session.machineId));
  const machineFlockRows = useMachineFlockRows(session.machineId, {
    families: ['localProject'],
  });
  const sessionFileActions = useSessionFileActions({ session, fileProvider });
  const sessionMachineLocalProjects = useMemo(
    () => ({
      ...(sessionMachine?.localProjects ?? {}),
      ...getMachineFlockLocalProjects(machineFlockRows),
    }),
    [machineFlockRows, sessionMachine?.localProjects]
  );
  const sessionMachineOnlineStatus = useMachineOnlineStatus(session.machineId);
  const isSessionMachineOffline = !sessionMachine || sessionMachineOnlineStatus !== 'online';
  const localProjectRootPath = useMemo(
    () => resolveSessionLocalProjectRootPath(session, sessionMachineLocalProjects),
    [session, sessionMachineLocalProjects]
  );
  const localFileSource = useMemo(
    () =>
      resolveSessionLocalFileSource(session, {
        isElectronRenderer: typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true,
        localMachineId,
        workspaceId: effectiveWorkspaceId,
        localProjectRootPath,
      }),
    [effectiveWorkspaceId, localMachineId, localProjectRootPath, session]
  );
  const localFileSourceKind = localFileSource?.kind ?? null;
  const localProjectWorkspaceId =
    localFileSource?.kind === 'local-project' ? localFileSource.workspaceId : null;
  const localProjectMachineId =
    localFileSource?.kind === 'local-project' ? session.machineId : null;
  const localProjectId =
    localFileSource?.kind === 'local-project' ? localFileSource.localProjectId : null;
  const localWorktreeRepoKey =
    localFileSource?.kind === 'session-worktree' ? localFileSource.repoKey : null;
  const localWorktreeSessionId =
    localFileSource?.kind === 'session-worktree' ? localFileSource.sessionId : null;
  const fileContentSource = chooseSessionFileSurfaceSource({
    hasFileProvider: Boolean(fileProvider),
    fileProviderPending,
    hasLocalFileSource: Boolean(localFileSource),
    allowLocalFileSource: fileProviderPending !== true,
  });
  const shouldUseLocalFileContent = fileContentSource === 'local';
  const shouldUseProviderFileContent = fileContentSource === 'provider';
  const shouldWaitForFileProvider = fileContentSource === 'provider-pending';
  const shouldShowUnavailableFileContent = fileContentSource === 'unavailable';
  const isActiveSurface = active !== false;
  const normalizedPath = useMemo(() => filePath.trim(), [filePath]);
  const contentSourceFamily =
    shouldUseProviderFileContent || shouldWaitForFileProvider
      ? 'provider'
      : shouldUseLocalFileContent
        ? 'local'
        : 'unavailable';
  const contentTargetKey =
    contentSourceFamily === 'local'
      ? [
          'local',
          currentUserId ?? '',
          effectiveWorkspaceId ?? '',
          sessionId,
          session.machineId,
          localFileSourceKind ?? '',
          localProjectWorkspaceId ?? '',
          localProjectId ?? '',
          localWorktreeRepoKey ?? '',
          localWorktreeSessionId ?? '',
          normalizedPath,
          fileId ?? '',
        ].join('\u0000')
      : [
          contentSourceFamily,
          currentUserId ?? '',
          effectiveWorkspaceId ?? '',
          sessionId,
          session.machineId,
          normalizedPath,
          fileId ?? '',
        ].join('\u0000');
  const contentTargetKeyRef = useLatestRef(contentTargetKey);
  const [dataState, setDataState] = useState<{
    readonly targetKey: string;
    readonly value: ViewData;
  }>(() => ({
    targetKey: contentTargetKey,
    value: { status: 'loading' },
  }));
  const [providerEntryState, setProviderEntryState] = useState<{
    readonly targetKey: string;
    readonly value: SessionFileProviderEntry | null;
  }>(() => ({
    targetKey: contentTargetKey,
    value: null,
  }));
  const data: ViewData =
    dataState.targetKey === contentTargetKey ? dataState.value : { status: 'loading' };
  const providerEntry: SessionFileProviderEntry | null =
    providerEntryState.targetKey === contentTargetKey ? providerEntryState.value : null;
  const setDataForTarget = useCallback(
    (targetKey: string, next: ViewData | ((current: ViewData) => ViewData)) => {
      setDataState((current) => {
        const baseline: ViewData =
          current.targetKey === targetKey ? current.value : { status: 'loading' };
        const value = typeof next === 'function' ? next(baseline) : next;
        if (current.targetKey === targetKey && current.value === value) return current;
        return { targetKey, value };
      });
    },
    []
  );
  const setProviderEntryForTarget = useCallback(
    (targetKey: string, value: SessionFileProviderEntry | null) => {
      setProviderEntryState((current) =>
        current.targetKey === targetKey && current.value === value ? current : { targetKey, value }
      );
    },
    []
  );
  const hasRetainedProviderContent =
    shouldWaitForFileProvider && data.status === 'ready' && data.snapshot.kind !== 'missing';
  const isProviderContentSurface = shouldUseProviderFileContent || hasRetainedProviderContent;
  // SVG is text, so it is shown in the code viewer by default but can be toggled
  // to a rendered preview.
  const [svgRenderMode, setSvgRenderMode] = useState<'rendered' | 'code'>('rendered');
  // Markdown opens as a rendered document by default, matching SVG previews.
  // The source remains one toggle away in the editable source surface.
  const [markdownRenderMode, setMarkdownRenderMode] = useState<'rendered' | 'code'>('rendered');
  const [csvRenderMode, setCsvRenderMode] = useState<'rendered' | 'code'>('rendered');
  const [htmlRenderMode, setHtmlRenderMode] = useState<'rendered' | 'code'>(
    defaultHtmlPreview ? 'rendered' : 'code'
  );
  const handledHtmlPreviewRequestSeqRef = useRef<number | undefined>(undefined);
  const [htmlAnnotationEnabled, setHtmlAnnotationEnabled] = useState(false);
  const [htmlAnnotationAvailable, setHtmlAnnotationAvailable] = useState(false);
  const [htmlPreviewLoading, setHtmlPreviewLoading] = useState(false);
  const [htmlRuntimeError, setHtmlRuntimeError] = useState<string | null>(null);
  const [htmlPreviewCommand, setHtmlPreviewCommand] = useState<
    { id: number; action: 'reload' } | undefined
  >(undefined);
  useEffect(() => {
    if (
      htmlPreviewRequestSeq === undefined ||
      handledHtmlPreviewRequestSeqRef.current === htmlPreviewRequestSeq
    ) {
      return;
    }
    handledHtmlPreviewRequestSeqRef.current = htmlPreviewRequestSeq;
    setHtmlAnnotationEnabled(false);
    setHtmlRenderMode('rendered');
  }, [htmlPreviewRequestSeq]);
  // Incremented by the top-bar search button to open Monaco's find widget.
  const [findRequestSeq, setFindRequestSeq] = useState(0);
  // Soft refresh: keep the current body mounted; only the toolbar button spins.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const providerEditorDirtyRef = useRef(false);
  const providerEditorDirtyTargetKeyRef = useRef<string | null>(null);
  const markProviderConflictPendingRef = useRef<((message?: string) => void) | null>(null);

  const [retryRevision, setRetryRevision] = useState(0);
  const [fullEditRequestedPath, setFullEditRequestedPath] = useState<string | null>(null);
  const [lastOpenRequest, setLastOpenRequest] = useState({ path: normalizedPath, focusRequestSeq });
  // Reopening an already-active failed tab is a new read, not just cursor focus.
  // Successful previews (especially unsaved drafts) retain their current snapshot.
  if (
    lastOpenRequest.path !== normalizedPath ||
    lastOpenRequest.focusRequestSeq !== focusRequestSeq
  ) {
    setLastOpenRequest({ path: normalizedPath, focusRequestSeq });
    if (
      lastOpenRequest.path === normalizedPath &&
      (data.status === 'error' || (data.status === 'ready' && data.snapshot.kind === 'missing'))
    ) {
      setRetryRevision((revision) => revision + 1);
      setDataForTarget(contentTargetKey, { status: 'loading' });
    }
  }
  const retryFile = useCallback(() => {
    setDataForTarget(contentTargetKeyRef.current, { status: 'loading' });
    setRetryRevision((revision) => revision + 1);
  }, [contentTargetKeyRef, setDataForTarget]);
  const selectedLines = useMemo<SessionMonacoSelectedLines>(
    () => createSelectedLines(startLine, endLine, focusRequestSeq),
    [endLine, focusRequestSeq, startLine]
  );

  // Lody refuses to render some files it can locate perfectly well — too large,
  // unsupported encoding, one endless line. The error state then says "open it
  // on the host machine", so it also carries the ways to do that. Which ones
  // exist is `useSessionFileActions`' call, shared with the file tree context
  // menu and the side panel ⋯ menu: copying the path works anywhere, handing
  // the file to the OS needs the desktop bridge and this machine.
  const fileErrorActions = sessionFileActions.buildErrorActions(normalizedPath);
  if (providerEditorDirtyTargetKeyRef.current !== contentTargetKey) {
    providerEditorDirtyTargetKeyRef.current = contentTargetKey;
    providerEditorDirtyRef.current = false;
  }

  useEffect(() => {
    setDataForTarget(contentTargetKey, { status: 'loading' });
    setProviderEntryForTarget(contentTargetKey, null);
    setIsRefreshing(false);
  }, [contentTargetKey, setDataForTarget, setProviderEntryForTarget]);

  useEffect(() => {
    if (!isActiveSurface || data.status !== 'ready') return undefined;
    const snapshot = data.snapshot;
    logCodeCollabDebug('file content ready committed', {
      sessionId,
      filePath: normalizedPath,
      ...(fileId === undefined ? {} : { fileId }),
      snapshotKind: snapshot.kind,
      textLength: snapshot.kind === 'text' ? snapshot.text.length : undefined,
    });
    if (typeof window === 'undefined') return undefined;
    const frame = window.requestAnimationFrame(() => {
      logCodeCollabDebug('file content ready painted', {
        sessionId,
        filePath: normalizedPath,
        ...(fileId === undefined ? {} : { fileId }),
        snapshotKind: snapshot.kind,
        textLength: snapshot.kind === 'text' ? snapshot.text.length : undefined,
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [data, fileId, isActiveSurface, normalizedPath, sessionId]);

  const activeLocalFileSourceKind = shouldUseLocalFileContent ? localFileSourceKind : null;
  const activeLocalMachineId = shouldUseLocalFileContent ? localMachineId : null;
  const activeLocalProjectMachineId = shouldUseLocalFileContent ? localProjectMachineId : null;
  const activeLocalProjectWorkspaceId = shouldUseLocalFileContent ? localProjectWorkspaceId : null;
  const activeLocalProjectId = shouldUseLocalFileContent ? localProjectId : null;
  const activeLocalWorktreeRepoKey = shouldUseLocalFileContent ? localWorktreeRepoKey : null;
  const activeLocalWorktreeSessionId = shouldUseLocalFileContent ? localWorktreeSessionId : null;
  const activeLocalUserId = shouldUseLocalFileContent ? currentUserId : null;
  const activeLocalWorkspaceRuntime = shouldUseLocalFileContent ? workspaceRuntime : null;
  const activeUnavailableMessage = shouldShowUnavailableFileContent
    ? fileProviderMessage
    : undefined;

  useEffect(() => {
    if (!normalizedPath) return undefined;
    const targetKey = contentTargetKey;
    if (!isActiveSurface) {
      // Hidden tabs stay mounted. Release the bytes and any viewer-owned blob
      // instead of retaining a complete large file per inactive tab.
      setDataForTarget(targetKey, (current) =>
        current.status === 'ready' && current.snapshot.kind === 'binary' && current.snapshot.bytes
          ? { status: 'loading' }
          : current
      );
      return undefined;
    }
    if (shouldWaitForFileProvider) return undefined;

    if (shouldShowUnavailableFileContent) {
      setDataForTarget(targetKey, {
        status: 'error',
        message:
          activeUnavailableMessage ??
          tRef.current('sessions.codeSession.files.unavailable', 'Files are unavailable.'),
      });
      return undefined;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const loadStartedAt = Date.now();
    const loadDebugContext = {
      sessionId,
      filePath: normalizedPath,
      ...(fileId === undefined ? {} : { fileId }),
      source: fileContentSource,
    };
    logCodeCollabDebug('file content load start', loadDebugContext);

    void (async () => {
      try {
        if (shouldUseLocalFileContent) {
          if (!activeLocalFileSourceKind) {
            throw new Error(
              tRef.current('sessions.codeSession.files.unavailable', 'Files are unavailable.')
            );
          }

          const readResult =
            activeLocalFileSourceKind === 'local-project' &&
            activeLocalProjectWorkspaceId &&
            activeLocalProjectId
              ? (() => {
                  const canUseIpc =
                    Boolean(getIpcServices()) &&
                    (!activeLocalProjectMachineId ||
                      activeLocalProjectMachineId === activeLocalMachineId);
                  if (canUseIpc) {
                    return createLocalProjectIpcFileTransport({
                      workspaceId: activeLocalProjectWorkspaceId,
                      localProjectId: activeLocalProjectId,
                    }).readFile({
                      relativePath: normalizedPath,
                      maxBytes: LOCAL_FILE_VIEWER_READ_MAX_BYTES,
                    });
                  }
                  if (
                    !activeLocalWorkspaceRuntime ||
                    !activeLocalUserId ||
                    !activeLocalProjectMachineId
                  ) {
                    throw new Error(
                      tRef.current(
                        'sessions.localProject.files.apiUnavailable',
                        'Local file API is unavailable.'
                      )
                    );
                  }
                  return createLocalProjectRpcFileTransport({
                    workspaceId: activeLocalProjectWorkspaceId,
                    machineId: activeLocalProjectMachineId,
                    localProjectId: activeLocalProjectId,
                    requestedByUserId: activeLocalUserId,
                    requestLocalProjectControl: (request, requestOptions) =>
                      activeLocalWorkspaceRuntime.requestLocalProjectControl(
                        request,
                        requestOptions
                      ),
                  }).readFile({
                    relativePath: normalizedPath,
                    maxBytes: LOCAL_FILE_VIEWER_READ_MAX_BYTES,
                  });
                })()
              : (() => {
                  const reader = getIpcServices()?.localProjects.readSessionWorktreeFile.bind(
                    getIpcServices()!.localProjects
                  );
                  if (!reader) {
                    throw new Error(
                      tRef.current(
                        'sessions.worktree.files.apiUnavailable',
                        'Local worktree file API is unavailable.'
                      )
                    );
                  }
                  if (!activeLocalWorktreeRepoKey || !activeLocalWorktreeSessionId) {
                    throw new Error(
                      tRef.current(
                        'sessions.worktree.files.unavailable',
                        'Session worktree is unavailable.'
                      )
                    );
                  }
                  return reader(
                    activeLocalWorktreeRepoKey,
                    activeLocalWorktreeSessionId,
                    normalizedPath,
                    {
                      maxBytes: LOCAL_FILE_VIEWER_READ_MAX_BYTES,
                    }
                  );
                })();

          const result = await readResult;
          if (signal.aborted) return;
          logCodeCollabDebug('file content local read completed', {
            ...loadDebugContext,
            durationMs: Date.now() - loadStartedAt,
            snapshotKind: result ? 'text' : 'missing',
            textLength: result?.content?.length,
            truncated: result?.truncated,
          });
          setDataForTarget(targetKey, {
            status: 'ready',
            snapshot: result
              ? { kind: 'text', text: result.content ?? '', truncated: result.truncated }
              : { kind: 'missing' },
          });
          return;
        }

        if (shouldUseProviderFileContent && fileProvider) {
          const providerOpenStartedAt = Date.now();
          const providerState = fileProvider.getState();
          if (providerEditorDirtyRef.current) {
            const changeChecker = getCodeCollabTextChangeChecker(fileProvider);
            if (changeChecker) {
              const result = await changeChecker.checkTextChanged(fileId ?? normalizedPath);
              if (signal.aborted) return;
              if (result.status === 'changed') {
                markProviderConflictPendingRef.current?.(
                  result.message ??
                    tRef.current(
                      'sessions.fileSave.compactConflictPending',
                      'External change detected'
                    )
                );
              }
            }
            logCodeCollabDebug('file content provider open skipped because editor is dirty', {
              ...loadDebugContext,
              providerKind: fileProvider.kind,
              providerReady: providerState.ready,
              providerSourceState: providerState.sourceState,
            });
            return;
          }
          logCodeCollabDebug('file content provider open start', {
            ...loadDebugContext,
            providerKind: fileProvider.kind,
            providerReady: providerState.ready,
            providerSourceState: providerState.sourceState,
          });
          const result = normalizePinnedProviderOpenResult(
            await fileProvider.openFile(fileId ?? normalizedPath, {
              previewSignal: signal,
              ...(fullEditRequestedPath === normalizedPath ? { fullEdit: true } : {}),
            }),
            {
              ...(fileId === undefined ? {} : { fileId }),
              path: normalizedPath,
              providerState,
            }
          );
          if (signal.aborted) return;
          logCodeCollabDebug('file content provider open completed', {
            ...loadDebugContext,
            providerKind: fileProvider.kind,
            status: result.status,
            snapshotKind: result.status === 'ready' ? result.snapshot.kind : undefined,
            textLength:
              result.status === 'ready' && result.snapshot.kind === 'text'
                ? result.snapshot.text.length
                : undefined,
            unavailableReason: result.status === 'unavailable' ? result.reason : undefined,
            providerDurationMs: Date.now() - providerOpenStartedAt,
            durationMs: Date.now() - loadStartedAt,
          });
          hasAcceptedLocalContentChangeRef.current = false;
          setProviderEntryForTarget(targetKey, result.entry ?? null);
          setDataForTarget(targetKey, sessionFileOpenResultToContentLoadResult(result));
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        logCodeCollabDebug('file content load failed', {
          ...loadDebugContext,
          durationMs: Date.now() - loadStartedAt,
          message,
        });
        setDataForTarget(targetKey, { status: 'error', message });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    retryRevision,
    contentTargetKey,
    fileContentSource,
    activeUnavailableMessage,
    activeLocalUserId,
    activeLocalFileSourceKind,
    activeLocalMachineId,
    activeLocalProjectMachineId,
    activeLocalProjectWorkspaceId,
    activeLocalProjectId,
    activeLocalWorktreeRepoKey,
    activeLocalWorktreeSessionId,
    normalizedPath,
    fullEditRequestedPath,
    fileProvider,
    fileId,
    isActiveSurface,
    setDataForTarget,
    setProviderEntryForTarget,
    shouldShowUnavailableFileContent,
    shouldUseLocalFileContent,
    shouldUseProviderFileContent,
    shouldWaitForFileProvider,
    sessionId,
    tRef,
    activeLocalWorkspaceRuntime,
  ]);

  const isLspEnabled =
    isActiveSurface &&
    shouldUseProviderFileContent &&
    providerEntry?.kind === 'text' &&
    providerEntry.unavailableReason === undefined &&
    hasSessionFileLspProvider(fileProvider);
  const retainedProviderMetaRef = useRef<{
    readonly targetKey: string;
    readonly role: SessionFileContentViewProps['fileProviderRole'];
    readonly lspEnabled: boolean;
  } | null>(null);
  if (shouldUseProviderFileContent && data.status === 'ready' && data.snapshot.kind !== 'missing') {
    retainedProviderMetaRef.current = {
      targetKey: contentTargetKey,
      role: fileProviderRole,
      lspEnabled: isLspEnabled,
    };
  } else if (retainedProviderMetaRef.current?.targetKey !== contentTargetKey) {
    retainedProviderMetaRef.current = null;
  }
  const retainedProviderMeta =
    hasRetainedProviderContent && retainedProviderMetaRef.current?.targetKey === contentTargetKey
      ? retainedProviderMetaRef.current
      : null;
  const effectiveFileProviderRole = retainedProviderMeta
    ? (fileProviderRole ?? retainedProviderMeta.role)
    : fileProviderRole;

  // Compute editability for the provider Monaco surface. The viewer stays
  // read-only unless every condition below holds:
  // 1. provider currently sources content (code-collab live path, or retained
  //    ready content across a transient provider re-handshake),
  // 2. file is text + not flagged readonly + has no unavailable reason,
  // 3. source is `live-collaborative` (serving machine reachable),
  // 4. caller role authorises writes (`host` or `write`).
  const isProviderFileWritable =
    isProviderContentSurface &&
    providerEntry?.kind === 'text' &&
    providerEntry.readonly !== true &&
    providerEntry.sourceState === 'live-collaborative' &&
    providerEntry.unavailableReason === undefined &&
    (effectiveFileProviderRole === 'host' || effectiveFileProviderRole === 'write');
  const [editingTarget, setEditingTarget] = useState<string | null>(null);
  const editingEnabled = !defaultReadOnly || editingTarget === contentTargetKey;
  // Drawers stay mounted when closed; every subsequent open starts read-only.
  useEffect(() => {
    setEditingTarget(null);
  }, [contentTargetKey, isActiveSurface]);
  const isProviderFileEditable = isActiveSurface && isProviderFileWritable && editingEnabled;

  const editableFileId = isProviderFileWritable ? (providerEntry?.fileId ?? fileId ?? null) : null;

  // Text feed for the provider surface. In v2 this is driven by the
  // path-keyed provider cache plus explicit refresh/save RPC responses.
  const liveFileId =
    isProviderContentSurface && providerEntry?.kind === 'text'
      ? (providerEntry.fileId ?? fileId ?? null)
      : null;
  const [externalTextUpdate, setExternalTextUpdate] = useState<
    SessionMonacoExternalTextUpdate | undefined
  >(undefined);
  const externalSeqRef = useRef(0);
  const latestEditorTextRef = useRef<string | undefined>(undefined);
  const lastAckedExternalTextRef = useRef<
    { text: string; snapshot: SessionFileContentSnapshot } | undefined
  >(undefined);
  const latestStableSelectionRef = useRef<StableProviderEditorSelection | null>(null);
  const recentLocalTextEchoTrackerRef = useRef(new RecentLocalTextEchoTracker());
  const hasAcceptedLocalContentChangeRef = useRef(false);
  const preservePendingOnNextExternalTextAppliedRef = useRef(false);

  const handleLocalLiveTextSynced = useCallback(
    (text: string, syncedFileId: string) => {
      if (syncedFileId !== editableFileId) return;
      latestEditorTextRef.current = text;
    },
    [editableFileId]
  );

  const {
    status: saveStatus,
    liveStatus,
    onContentChange: handleEditorContentChange,
    onExternalTextApplied: handleExternalTextAppliedToSaveState,
    markConflictPending: markProviderConflictPending,
    flush: saveProviderEditorText,
    resolveConflict: rawResolveConflict,
  } = useCodeCollabSaveText({
    provider: shouldUseProviderFileContent ? fileProvider : null,
    fileId: liveFileId,
    enabled: isProviderFileWritable,
    onLiveTextSynced: handleLocalLiveTextSynced,
  });

  useEffect(() => {
    setExternalTextUpdate(undefined);
    latestEditorTextRef.current = undefined;
    lastAckedExternalTextRef.current = undefined;
    latestStableSelectionRef.current = null;
    recentLocalTextEchoTrackerRef.current.clear();
    hasAcceptedLocalContentChangeRef.current = false;
  }, [liveFileId]);

  const openedLiveSnapshot =
    isProviderContentSurface && data.status === 'ready' && data.snapshot.kind === 'text'
      ? data.snapshot
      : undefined;
  const openedLiveText = openedLiveSnapshot?.text;

  useEffect(() => {
    if (openedLiveSnapshot === undefined) return;
    latestEditorTextRef.current = openedLiveSnapshot.text;
    handleExternalTextAppliedToSaveState(openedLiveSnapshot.text);
  }, [handleExternalTextAppliedToSaveState, liveFileId, openedLiveSnapshot]);

  const liveTextUpdate = useCodeCollabLiveText(
    shouldUseProviderFileContent ? fileProvider : null,
    liveFileId,
    {
      enabled:
        isActiveSurface &&
        shouldUseProviderFileContent &&
        data.status === 'ready' &&
        data.snapshot.kind === 'text',
    }
  );
  useEffect(() => {
    if (!liveTextUpdate) return;
    const decision = decideCodeCollabLiveTextUpdate({
      incomingText: liveTextUpdate.text,
      currentEditorText: latestEditorTextRef.current,
      isRecentLocalEcho: recentLocalTextEchoTrackerRef.current.has(liveTextUpdate.text),
    });
    if (decision.kind === 'ack-current') {
      latestEditorTextRef.current = decision.text;
      return;
    }
    if (decision.kind === 'ignore-local-echo') {
      if (latestEditorTextRef.current === undefined) {
        latestEditorTextRef.current = decision.text;
      }
      logCodeCollabDebug('live text update ignored because it matches a recent local edit', {
        sessionId,
        filePath: normalizedPath,
        fileId: liveFileId,
        seq: liveTextUpdate.seq,
      });
      return;
    }
    externalSeqRef.current += 1;
    const restoreSelection = resolveStableProviderEditorSelection({
      fileId: liveFileId,
      selection: latestStableSelectionRef.current,
    });
    setExternalTextUpdate({
      seq: externalSeqRef.current,
      text: decision.text,
      ...(restoreSelection === undefined ? {} : { restoreSelection }),
    });
  }, [liveFileId, liveTextUpdate, normalizedPath, sessionId]);

  const openedSnapshotTextRef = useRef<string | undefined>(undefined);
  openedSnapshotTextRef.current =
    data.status === 'ready' && data.snapshot.kind === 'text' ? data.snapshot.text : undefined;

  const handleProviderEditorContentChange = useCallback(
    (text: string) => {
      if (latestEditorTextRef.current === text) return;
      if (!hasAcceptedLocalContentChangeRef.current && text === openedLiveText) {
        latestEditorTextRef.current = text;
        return;
      }
      hasAcceptedLocalContentChangeRef.current = true;
      latestEditorTextRef.current = text;
      recentLocalTextEchoTrackerRef.current.remember(text);
      const baseText = openedSnapshotTextRef.current;
      if (effectiveWorkspaceId && baseText !== undefined) {
        if (text === baseText) {
          clearFileViewerUnsavedDraft(sessionId, normalizedPath);
        } else {
          saveFileViewerUnsavedDraft({
            workspaceId: effectiveWorkspaceId,
            sessionId,
            filePath: normalizedPath,
            baseText,
            text,
          });
        }
      }
      providerEditorDirtyRef.current = true;
      handleEditorContentChange(text);
    },
    [effectiveWorkspaceId, handleEditorContentChange, normalizedPath, openedLiveText, sessionId]
  );

  const handleExternalTextUpdateApplied = useCallback(
    (result: 'applied' | 'no-op') => {
      // An acknowledged snapshot must not replay when preview or tab switching
      // remounts the editor. Preserve a newer update awaiting its own acknowledgement.
      if (externalTextUpdate) {
        setExternalTextUpdate((current) =>
          current?.seq === externalTextUpdate.seq ? undefined : current
        );
      }
      if (result === 'applied') {
        if (externalTextUpdate) {
          latestEditorTextRef.current = externalTextUpdate.text;
          if (data.status === 'ready') {
            lastAckedExternalTextRef.current = {
              text: externalTextUpdate.text,
              snapshot: data.snapshot,
            };
          }
        }
        if (preservePendingOnNextExternalTextAppliedRef.current) {
          preservePendingOnNextExternalTextAppliedRef.current = false;
          if (externalTextUpdate) handleEditorContentChange(externalTextUpdate.text);
          return;
        }
        providerEditorDirtyRef.current = false;
        if (externalTextUpdate) {
          handleExternalTextAppliedToSaveState(externalTextUpdate.text);
        }
        return;
      }
      if (result === 'no-op') {
        if (externalTextUpdate) {
          latestEditorTextRef.current = externalTextUpdate.text;
          if (data.status === 'ready') {
            lastAckedExternalTextRef.current = {
              text: externalTextUpdate.text,
              snapshot: data.snapshot,
            };
          }
        }
        if (preservePendingOnNextExternalTextAppliedRef.current) {
          preservePendingOnNextExternalTextAppliedRef.current = false;
          if (externalTextUpdate) handleEditorContentChange(externalTextUpdate.text);
          return;
        }
        if (externalTextUpdate) {
          providerEditorDirtyRef.current = false;
          handleExternalTextAppliedToSaveState(externalTextUpdate.text);
        }
        return;
      }
    },
    [data, externalTextUpdate, handleEditorContentChange, handleExternalTextAppliedToSaveState]
  );

  const handleSaveConflictResolve = useCallback(
    async (resolution: 'override' | 'discard' | 'load_with_conflicts'): Promise<void> => {
      if (resolution !== 'load_with_conflicts') {
        await rawResolveConflict(resolution);
        return;
      }
      preservePendingOnNextExternalTextAppliedRef.current = true;
      try {
        await rawResolveConflict(resolution);
      } catch (error) {
        preservePendingOnNextExternalTextAppliedRef.current = false;
        throw error;
      }
    },
    [rawResolveConflict]
  );

  const handleProviderEditorSelectionChange = useCallback(
    (state: ProviderEditorSelectionState) => {
      if (liveFileId) {
        latestStableSelectionRef.current = createStableProviderEditorSelection({
          fileId: liveFileId,
          selection: state,
        });
      } else {
        latestStableSelectionRef.current = null;
      }
    },
    [liveFileId]
  );

  const isTextFileReady = data.status === 'ready' && data.snapshot.kind === 'text';
  const fileEditor = usePluginFileEditor(
    workspaceId &&
      data.status === 'ready' &&
      data.snapshot.kind === 'text' &&
      !data.snapshot.truncated
      ? eventRefs(workspaceId, session).session
      : undefined,
    normalizedPath
  );
  const [sourcePath, setSourcePath] = useState<string>();
  const showFileEditor = !!fileEditor && sourcePath !== normalizedPath;
  const [, refreshEditor] = useReducer((n: number) => n + 1, 0);
  const handlePluginChange = useCallback(
    (text: string) => {
      if (text === latestEditorTextRef.current) return;
      handleProviderEditorContentChange(text);
      refreshEditor();
    },
    [handleProviderEditorContentChange]
  );
  useEffect(() => {
    if (showFileEditor && externalTextUpdate) handleExternalTextUpdateApplied('applied');
  }, [showFileEditor, externalTextUpdate, handleExternalTextUpdateApplied]);
  const isProviderEditorDirty =
    saveStatus.kind === 'pending' ||
    saveStatus.kind === 'saving' ||
    saveStatus.kind === 'error' ||
    saveStatus.kind === 'conflict_pending' ||
    saveStatus.kind === 'conflict';
  const resolveProviderEditorMountText = useCallback(
    (snapshot: { text: string }): string => {
      if (hasAcceptedLocalContentChangeRef.current || isProviderEditorDirty) {
        return latestEditorTextRef.current ?? snapshot.text;
      }
      if (isProviderFileWritable && effectiveWorkspaceId) {
        const cachedDraft = peekFileViewerUnsavedDraft(
          effectiveWorkspaceId,
          sessionId,
          normalizedPath,
          snapshot.text
        );
        if (cachedDraft !== null) {
          return cachedDraft;
        }
      }
      const acked = lastAckedExternalTextRef.current;
      if (acked && acked.snapshot === snapshot) {
        return acked.text;
      }
      return snapshot.text;
    },
    [effectiveWorkspaceId, isProviderEditorDirty, isProviderFileWritable, normalizedPath, sessionId]
  );
  const htmlScriptSupport = getExecutableHtmlPreviewSupport();
  const isHtmlFile = isHtmlPath(normalizedPath);
  const htmlPreviewSource =
    data.status === 'ready' &&
    data.snapshot.kind === 'text' &&
    data.snapshot.truncated !== true &&
    isHtmlFile
      ? resolveProviderEditorMountText(data.snapshot)
      : null;
  // WebKit has no credentialless frames, so HTML there runs scripts only after an
  // explicit opt-in for this exact text; leaving rendered mode revokes it.
  const {
    optedIn: htmlScriptsOptedIn,
    toggle: toggleHtmlScriptsOptIn,
    revoke: revokeHtmlScriptsOptIn,
  } = useTextBoundScriptOptIn(htmlPreviewSource);
  const supportsHtmlPreview =
    htmlScriptSupport === 'automatic' || (htmlScriptSupport === 'opt-in' && htmlScriptsOptedIn);
  // Desktop + file on this machine: serve the real file from its own isolated
  // origin so relative assets load, after a per-entry consent that decides
  // JavaScript. Everything else keeps the inline srcdoc preview below.
  const [localHtmlUnavailablePath, setLocalHtmlUnavailablePath] = useState<string | null>(null);
  const localHtmlHostPath =
    localHtmlUnavailablePath !== normalizedPath && sessionFileActions.localHost
      ? sessionFileActions.resolveHostPath(normalizedPath)
      : null;
  const canPreviewHtml =
    htmlPreviewSource !== null ||
    (isHtmlFile &&
      localHtmlHostPath !== null &&
      data.status === 'ready' &&
      data.snapshot.kind === 'paged-text');
  const showHtmlRendered =
    !fileEditor && isActiveSurface && canPreviewHtml && htmlRenderMode === 'rendered';
  const handleLocalHtmlCancel = useCallback(() => setHtmlRenderMode('code'), []);
  const handleLocalHtmlUnavailable = useCallback(
    () => setLocalHtmlUnavailablePath(normalizedPath),
    [normalizedPath]
  );
  const localHtmlPreview = useLocalHtmlPreview({
    active: showHtmlRendered,
    machineId: session.machineId,
    hostPath: localHtmlHostPath,
    onCancel: handleLocalHtmlCancel,
    onUnavailable: handleLocalHtmlUnavailable,
  });
  const useLocalHtml = localHtmlPreview.enabled;
  const htmlPreviewDocument = useMemo(
    () =>
      showHtmlRendered && !useLocalHtml && supportsHtmlPreview && htmlPreviewSource !== null
        ? buildStaticHtmlPreviewDocument(htmlPreviewSource)
        : null,
    [htmlPreviewSource, showHtmlRendered, supportsHtmlPreview, useLocalHtml]
  );
  const htmlPreviewLogicalUrl = useMemo(
    () => getStaticHtmlPreviewLogicalUrl(normalizedPath),
    [normalizedPath]
  );

  useEffect(() => {
    if (showHtmlRendered) return;
    revokeHtmlScriptsOptIn();
    setHtmlAnnotationEnabled(false);
    setHtmlAnnotationAvailable(false);
    setHtmlPreviewLoading(false);
    setHtmlRuntimeError(null);
    setHtmlPreviewCommand(undefined);
  }, [revokeHtmlScriptsOptIn, showHtmlRendered]);

  const handleHtmlAnnotationAvailabilityChange = useCallback((available: boolean) => {
    setHtmlAnnotationAvailable(available);
    if (!available) setHtmlAnnotationEnabled(false);
  }, []);
  const handleHtmlRuntimeError = useCallback((error: string | null) => {
    setHtmlRuntimeError(error);
  }, []);
  const handleHtmlPreviewLoadingChange = useCallback((loading: boolean) => {
    setHtmlPreviewLoading(loading);
  }, []);
  const handleHtmlBrowserStateChange = useCallback(() => undefined, []);
  const handleHtmlNavigationRequest = useCallback(() => {
    revokeHtmlScriptsOptIn();
    setHtmlAnnotationEnabled(false);
    setHtmlRenderMode('code');
    toast.warning(
      tRef.current(
        'sessions.fileViewer.htmlPreview.navigationDisabled',
        'Navigation is disabled for self-contained HTML previews.'
      )
    );
  }, [revokeHtmlScriptsOptIn, tRef]);
  markProviderConflictPendingRef.current = markProviderConflictPending;
  useEffect(() => {
    providerEditorDirtyRef.current = isProviderEditorDirty;
    if (saveStatus.kind === 'saved') {
      clearFileViewerUnsavedDraft(sessionId, normalizedPath);
    }
  }, [isProviderEditorDirty, normalizedPath, saveStatus.kind, sessionId]);
  const restoredDraftTargetKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !isProviderFileWritable ||
      !effectiveWorkspaceId ||
      data.status !== 'ready' ||
      data.snapshot.kind !== 'text' ||
      restoredDraftTargetKeyRef.current === contentTargetKey
    ) {
      return;
    }
    const cachedDraft = peekFileViewerUnsavedDraft(
      effectiveWorkspaceId,
      sessionId,
      normalizedPath,
      data.snapshot.text
    );
    restoredDraftTargetKeyRef.current = contentTargetKey;
    if (cachedDraft === null) return;
    if (cachedDraft === data.snapshot.text) {
      clearFileViewerUnsavedDraft(sessionId, normalizedPath);
      return;
    }
    handleProviderEditorContentChange(cachedDraft);
    preservePendingOnNextExternalTextAppliedRef.current = true;
    externalSeqRef.current += 1;
    setExternalTextUpdate({
      seq: externalSeqRef.current,
      text: cachedDraft,
    });
  }, [
    contentTargetKey,
    data,
    effectiveWorkspaceId,
    handleProviderEditorContentChange,
    isProviderFileWritable,
    normalizedPath,
    sessionId,
  ]);
  const canSaveProviderEditor =
    isActiveSurface &&
    shouldUseProviderFileContent &&
    Boolean(fileProvider) &&
    isProviderFileWritable &&
    (saveStatus.kind === 'pending' ||
      saveStatus.kind === 'error' ||
      saveStatus.kind === 'conflict_pending');
  const handleProviderSave = useCallback(() => {
    if (!canSaveProviderEditor) return;
    void saveProviderEditorText();
  }, [canSaveProviderEditor, saveProviderEditorText]);
  const lastSaveRequestSeqRef = useRef(saveRequestSeq ?? 0);
  useEffect(() => {
    if (saveRequestSeq === undefined || saveRequestSeq === lastSaveRequestSeqRef.current) {
      return;
    }
    lastSaveRequestSeqRef.current = saveRequestSeq;
    if (!canSaveProviderEditor) return;
    void saveProviderEditorText();
  }, [canSaveProviderEditor, saveProviderEditorText, saveRequestSeq]);

  const handleCopyMarkdown = useCallback(async () => {
    if (
      data.status !== 'ready' ||
      data.snapshot.kind !== 'text' ||
      !isSessionMarkdownPath(normalizedPath)
    ) {
      return;
    }
    if (data.snapshot.truncated === true) {
      toast.error(
        tRef.current(
          'sessions.fileViewer.markdownCopyTruncated',
          'Full Markdown is unavailable because this preview is truncated'
        )
      );
      return;
    }
    const markdown = resolveProviderEditorMountText(data.snapshot);
    const copied = await writeTextToClipboard(markdown);
    if (copied) {
      toast.success(tRef.current('sessions.fileViewer.markdownCopied', 'Markdown copied'));
    } else {
      toast.error(
        tRef.current('sessions.fileViewer.markdownCopyFailed', 'Failed to copy Markdown')
      );
    }
  }, [writeTextToClipboard, data, normalizedPath, resolveProviderEditorMountText, tRef]);
  const lastCopyMarkdownRequestSeqRef = useRef(copyMarkdownRequestSeq ?? 0);
  useEffect(() => {
    if (
      copyMarkdownRequestSeq === undefined ||
      copyMarkdownRequestSeq === lastCopyMarkdownRequestSeqRef.current
    ) {
      return;
    }
    if (
      data.status !== 'ready' ||
      data.snapshot.kind !== 'text' ||
      !isSessionMarkdownPath(normalizedPath)
    ) {
      return;
    }
    lastCopyMarkdownRequestSeqRef.current = copyMarkdownRequestSeq;
    void handleCopyMarkdown();
  }, [copyMarkdownRequestSeq, data, handleCopyMarkdown, normalizedPath]);
  const handleDownloadHtml = useCallback(async () => {
    if (data.status !== 'ready' || data.snapshot.kind !== 'text') return;
    const content = resolveProviderEditorMountText(data.snapshot);
    const bytes = new TextEncoder().encode(content);
    try {
      const { saved } = await saveBytesAsFile(normalizedPath, bytes);
      if (!saved) return;
    } catch {
      toast.error(
        tRef.current('sessions.fileActions.downloadFailed', 'Could not download that file.')
      );
      return;
    }
    capturePostHogEvent(postHog, 'file_preview/downloaded', {
      file_kind: getAnalyticsFileKind(normalizedPath),
      source: 'file_viewer',
    });
  }, [data, normalizedPath, postHog, resolveProviderEditorMountText]);
  const saveViewState = useMemo<SessionFileSaveViewState>(
    () => ({
      dirty: isProviderEditorDirty,
      canSave: canSaveProviderEditor,
      saving: saveStatus.kind === 'saving',
      conflict: saveStatus.kind === 'conflict' || saveStatus.kind === 'conflict_pending',
      error: saveStatus.kind === 'error',
    }),
    [canSaveProviderEditor, isProviderEditorDirty, saveStatus.kind]
  );
  useEffect(() => {
    onSaveStateChangeRef.current?.(saveViewState);
  }, [onSaveStateChangeRef, saveViewState]);
  useEffect(
    () => () => {
      onSaveStateChangeRef.current?.(EMPTY_SESSION_FILE_SAVE_VIEW_STATE);
    },
    [onSaveStateChangeRef]
  );
  const handleProviderRefresh = useCallback(() => {
    if (!fileProvider || !shouldUseProviderFileContent || !isTextFileReady) return;
    if (isProviderEditorDirty || isRefreshing) return;
    const startedTargetKey = contentTargetKey;
    setIsRefreshing(true);
    void fileProvider
      .openFile(fileId ?? normalizedPath)
      .then((result) => {
        if (contentTargetKeyRef.current !== startedTargetKey) return;
        const normalized = normalizePinnedProviderOpenResult(result, {
          ...(fileId === undefined ? {} : { fileId }),
          path: normalizedPath,
          providerState: fileProvider.getState(),
        });
        hasAcceptedLocalContentChangeRef.current = false;
        setProviderEntryForTarget(startedTargetKey, normalized.entry ?? null);
        const next = sessionFileOpenResultToContentLoadResult(normalized);
        setDataForTarget(startedTargetKey, next);
        // Editable Monaco ignores plain `text` prop updates (local model is
        // source of truth). Push an external snapshot so refresh still lands
        // while the editor stays mounted (no full-page loading swap).
        if (next.status === 'ready' && next.snapshot.kind === 'text') {
          externalSeqRef.current += 1;
          latestEditorTextRef.current = next.snapshot.text;
          setExternalTextUpdate({
            seq: externalSeqRef.current,
            text: next.snapshot.text,
          });
        }
      })
      .catch((error) => {
        if (contentTargetKeyRef.current !== startedTargetKey) return;
        // Soft-fail: keep the previous ready body when one exists so a
        // transient refresh error does not blank the file view.
        setDataForTarget(startedTargetKey, (current) =>
          current.status === 'ready'
            ? current
            : {
                status: 'error',
                message: error instanceof Error ? error.message : String(error),
              }
        );
      })
      .finally(() => {
        if (contentTargetKeyRef.current === startedTargetKey) {
          setIsRefreshing(false);
        }
      });
  }, [
    contentTargetKey,
    contentTargetKeyRef,
    fileId,
    fileProvider,
    isProviderEditorDirty,
    isRefreshing,
    isTextFileReady,
    normalizedPath,
    setDataForTarget,
    setProviderEntryForTarget,
    shouldUseProviderFileContent,
  ]);

  const handleReloadHtmlPreview = useCallback(() => {
    setHtmlPreviewCommand((current) => ({
      id: (current?.id ?? 0) + 1,
      action: 'reload',
    }));
    if (shouldUseProviderFileContent) {
      handleProviderRefresh();
    }
  }, [handleProviderRefresh, shouldUseProviderFileContent]);

  // LSP entry points. Enabled whenever the provider supplies content
  // for this view (including read-only mode — read roles can
  // still request LSP per spec L651). The hook handles the RPC round
  // trip and exposes a small state machine the inline panel renders.
  const lspFileId = providerEntry?.fileId ?? fileId ?? null;
  const {
    state: lspState,
    onGoToDefinition: handleGoToDefinition,
    onFindReferences: handleFindReferences,
    dismiss: handleLspDismiss,
  } = useCodeCollabLsp({
    provider: shouldUseProviderFileContent ? fileProvider : null,
    fileId: lspFileId,
    enabled: isLspEnabled,
  });

  // Register the active provider against the global Code Collab Monaco
  // language-provider registry while this view is mounted. The registry
  // keys by fileId; the model URI carries it (`code-collab://<fileId>/<path>`)
  // so Cmd-click / F12 reach the right provider when multiple files are
  // open. Unregisters on unmount or when the active fileId / provider
  // changes so a stale entry can't intercept a different mount.
  // The URI is a serialized `code-collab://` string built without
  // `monaco-editor`; the lazy viewer parses it once its chunk loads.
  const keepLspModelUri = isLspEnabled || retainedProviderMeta?.lspEnabled === true;
  const lspModelUri = useMemo(
    () =>
      keepLspModelUri && lspFileId
        ? buildCodeCollabMonacoUri(lspFileId, normalizedPath)
        : undefined,
    [keepLspModelUri, lspFileId, normalizedPath]
  );

  useEffect(() => {
    if (!isLspEnabled || !lspFileId || !fileProvider) return undefined;
    return registerCodeCollabMonacoModelProvider(lspFileId, fileProvider);
  }, [fileProvider, isLspEnabled, lspFileId]);

  let body: ReactNode;
  const showLocalLoading = shouldUseLocalFileContent && data.status === 'loading';
  const showProviderConnecting = shouldWaitForFileProvider && !hasRetainedProviderContent;
  const isSvgTextFile =
    data.status === 'ready' && data.snapshot.kind === 'text' && isSvgPath(normalizedPath);
  const showSvgRendered = !fileEditor && isSvgTextFile && svgRenderMode === 'rendered';
  const isMarkdownTextFile =
    data.status === 'ready' &&
    data.snapshot.kind === 'text' &&
    isSessionMarkdownPath(normalizedPath);
  const sessionFileLanguageId = getSessionFileLanguageId(
    normalizedPath,
    extendedCodeLanguagesEnabled
  );
  const sessionFileShikiLanguage = isSessionFileShikiLanguage(sessionFileLanguageId)
    ? sessionFileLanguageId
    : null;
  // Keep writable mobile editors mounted across mode changes to preserve drafts and undo.
  const useProviderShikiViewer =
    sessionFileShikiLanguage !== null &&
    !isProviderFileEditable &&
    !(defaultReadOnly && isProviderFileWritable);
  const canCopyFullMarkdown =
    data.status === 'ready' &&
    data.snapshot.kind === 'text' &&
    isSessionMarkdownPath(normalizedPath) &&
    data.snapshot.truncated !== true;
  const showMarkdownRendered =
    !fileEditor && isMarkdownTextFile && markdownRenderMode === 'rendered';
  const isCsvTextFile =
    data.status === 'ready' &&
    data.snapshot.kind === 'text' &&
    data.snapshot.truncated !== true &&
    /\.(csv|tsv)$/i.test(normalizedPath);
  const showCsvRendered = !fileEditor && isCsvTextFile && csvRenderMode === 'rendered';
  // Source text for the rendered Markdown preview. Prefer the latest text the
  // editor has committed (local edits + applied live syncs) over the opened
  // snapshot, so toggling to `rendered` after editing shows the current
  // content rather than the original. Provider live-text updates that arrive
  // while the user is already in `rendered` mode are reflected after toggling
  // back to `code`, where Monaco applies the latest provider text.
  const markdownPreviewText =
    data.status === 'ready' && data.snapshot.kind === 'text'
      ? resolveProviderEditorMountText(data.snapshot)
      : '';
  // The rendered surface for a previewable text file (Markdown doc / SVG image).
  // Only shown after the user clicks the preview toggle — hover never mounts it.
  // Typography tracks conversationFontSize so side-panel README preview matches
  // the left chat Markdown (default = text-sm; was hard-coded large/"base").
  const previewSurface: ReactNode = isMarkdownTextFile ? (
    <div {...stylex.props(styles.markdownPreview)} data-text-selectable>
      <SessionLinkProvider enabled={sessionLinksEnabled}>
        <MarkdownFileResources
          key={`${session.machineId}:${sessionId}`}
          provider={fileProvider ?? null}
          documentPath={providerEntry?.path ?? normalizedPath}
          automatic={Boolean(sessionFileActions.localHost)}
          active={isActiveSurface && showMarkdownRendered}
        >
          <MarkdownRenderer text={markdownPreviewText} size={conversationFontSize} />
        </MarkdownFileResources>
      </SessionLinkProvider>
    </div>
  ) : isSvgTextFile && data.status === 'ready' && data.snapshot.kind === 'text' ? (
    <SessionFileImagePreview path={normalizedPath} svgText={data.snapshot.text} />
  ) : null;
  const fileContentRenderBranch = showProviderConnecting
    ? 'provider-connecting'
    : showLocalLoading || data.status === 'loading'
      ? 'file-loading'
      : data.status === 'error'
        ? 'error'
        : data.snapshot.kind === 'binary'
          ? 'binary'
          : data.snapshot.kind === 'missing'
            ? 'missing'
            : isProviderContentSurface
              ? 'provider-content'
              : 'local-content';
  const localFileLoadingLabel =
    localFileSourceKind === 'session-worktree'
      ? t('sessions.worktree.fileViewer.loading', 'Loading local worktree file…')
      : t('sessions.localProject.fileViewer.loading', 'Loading local file…');

  useEffect(() => {
    logCodeCollabDebug('file content source state', {
      sessionId,
      filePath: normalizedPath,
      fileId: fileId ?? null,
      source: fileContentSource,
      hasFileProvider: Boolean(fileProvider),
      providerKind: fileProvider?.kind ?? null,
      fileProviderPending: fileProviderPending === true,
      fileProviderMessage: fileProviderMessage ?? null,
      renderBranch: fileContentRenderBranch,
      localFileSourceKind,
      dataStatus: data.status,
      active: isActiveSurface,
    });
  }, [
    data.status,
    fileContentSource,
    fileContentRenderBranch,
    fileId,
    fileProvider,
    fileProviderMessage,
    fileProviderPending,
    isActiveSurface,
    localFileSourceKind,
    normalizedPath,
    sessionId,
  ]);

  if (showProviderConnecting) {
    body = (
      <div {...stylex.props(styles.centeredState)}>
        <Spinner {...stylex.props(styles.spinner16)} />
        <span>
          {fileProviderMessage ??
            t('sessions.codeSession.connecting', 'Connecting to code session…')}
        </span>
      </div>
    );
  } else if (showLocalLoading || data.status === 'loading') {
    body = (
      <div {...stylex.props(styles.centeredState)}>
        <Spinner {...stylex.props(styles.spinner16)} />
        <span>
          {shouldUseLocalFileContent
            ? localFileLoadingLabel
            : t('sessions.fileViewer.loading', 'Loading file…')}
        </span>
      </div>
    );
  } else if (data.status === 'error') {
    const errorProps = {
      message: data.message,
      reason: data.reason,
      onRetry: retryFile,
      fileActions: fileErrorActions,
    };
    body =
      isActiveSurface &&
      data.paidPreviewLimitBytes &&
      !isNativeAppShell() &&
      !isDesktopLayoutShell() ? (
        <WebPreviewLimit {...errorProps} limitBytes={data.paidPreviewLimitBytes} />
      ) : (
        <SessionFileErrorState {...errorProps} />
      );
  } else if (data.snapshot.kind === 'binary') {
    body = (
      <SessionFileBinaryPreview
        path={normalizedPath}
        bytes={data.snapshot.bytes}
        url={data.snapshot.url}
        active={isActiveSurface}
        fileActions={sessionFileActions.buildErrorActions(normalizedPath, data.snapshot)}
        onAddSelectionToChat={onAddSelectionToChat}
      />
    );
  } else if (data.snapshot.kind === 'missing') {
    body = (
      <SessionFileErrorState
        message={t('sessions.fileViewer.missing', 'File not found.')}
        reason="deleted"
        onRetry={retryFile}
      />
    );
  } else if (showHtmlRendered && useLocalHtml) {
    const state = localHtmlPreview.state;
    body =
      state.status === 'ready' ? (
        <div {...stylex.props(styles.previewFrame)}>
          <LocalHtmlPreviewFrame
            key={localHtmlPreview.reloadKey}
            url={state.url}
            allowScripts={state.allowScripts}
            title={normalizedPath}
          />
        </div>
      ) : state.status === 'error' ? (
        <SessionFileErrorState message={state.message} onRetry={localHtmlPreview.retry} />
      ) : state.status === 'opening' ? (
        <div {...stylex.props(styles.centeredState)}>
          <Spinner {...stylex.props(styles.spinner16)} />
        </div>
      ) : null;
  } else if (data.snapshot.kind === 'paged-text') {
    body = (
      <PagedFileViewer
        key={normalizedPath}
        source={data.snapshot.source}
        active={isActiveSurface}
        targetLine={startLine}
        focusRequestSeq={focusRequestSeq}
        onLoadFullForEdit={
          shouldUseProviderFileContent && fileProvider
            ? () => {
                setFullEditRequestedPath(normalizedPath);
                setDataForTarget(contentTargetKey, { status: 'loading' });
                setRetryRevision((revision) => revision + 1);
              }
            : undefined
        }
        onOpenExternal={fileErrorActions?.localHost?.onOpen}
      />
    );
  } else if (showFileEditor) {
    body = fileEditor(
      {
        active: isActiveSurface,
        text: externalTextUpdate?.text ?? resolveProviderEditorMountText(data.snapshot),
        onChange: isProviderFileEditable ? handlePluginChange : undefined,
      },
      () => setSourcePath(normalizedPath)
    );
  } else if (showHtmlRendered && !supportsHtmlPreview && htmlPreviewSource !== null) {
    body = <ReadOnlyHtmlPreview text={htmlPreviewSource} />;
  } else if (showHtmlRendered && htmlPreviewDocument !== null) {
    body = (
      <div {...stylex.props(styles.previewFrame)}>
        <ManagedPreviewSurface
          session={session}
          viewerUrl={htmlPreviewLogicalUrl}
          logicalUrl={htmlPreviewLogicalUrl}
          documentHtml={htmlPreviewDocument}
          scriptsOptedIn={htmlScriptsOptedIn}
          annotationEnabled={htmlAnnotationEnabled}
          command={htmlPreviewCommand}
          {...stylex.props(styles.fullSize)}
          visualAnnotationReferenceKeys={visualAnnotationReferenceKeys}
          onAnnotationAvailabilityChange={handleHtmlAnnotationAvailabilityChange}
          onRuntimeError={handleHtmlRuntimeError}
          onLoadingChange={handleHtmlPreviewLoadingChange}
          onBrowserStateChange={handleHtmlBrowserStateChange}
          onNavigationRequest={handleHtmlNavigationRequest}
          onAddVisualAnnotationToChat={onAddVisualAnnotationToChat}
          onToggleVisualAnnotationInChat={onToggleVisualAnnotationInChat}
        />
        {htmlPreviewLoading ? (
          <div {...stylex.props(styles.previewLoading)}>
            <Spinner {...stylex.props(styles.spinner14)} aria-hidden="true" />
          </div>
        ) : null}
        {htmlRuntimeError ? (
          <div {...stylex.props(styles.previewError)}>
            <ShieldAlert {...stylex.props(styles.previewErrorIcon)} aria-hidden="true" />
            <span>{htmlRuntimeError}</span>
          </div>
        ) : null}
      </div>
    );
  } else if (showCsvRendered && data.snapshot.kind === 'text') {
    const csvPreviewText = resolveProviderEditorMountText(data.snapshot);
    body = (
      <DocumentSelectionSurface
        path={normalizedPath}
        source={csvPreviewText}
        active={isActiveSurface}
        onAdd={onAddSelectionToChat}
      >
        <SessionFileCsvPreview
          text={csvPreviewText}
          path={normalizedPath}
          active={isActiveSurface}
        />
      </DocumentSelectionSurface>
    );
  } else if (showSvgRendered || showMarkdownRendered) {
    body = previewSurface;
  } else {
    if (isProviderContentSurface) {
      body = (
        <div {...stylex.props(styles.contentColumn)}>
          <div {...stylex.props(styles.contentFlexible)}>
            {useProviderShikiViewer && sessionFileShikiLanguage !== null ? (
              <SessionShikiTextViewer
                key={liveFileId ?? normalizedPath}
                path={normalizedPath}
                text={resolveProviderEditorMountText(data.snapshot)}
                language={sessionFileShikiLanguage}
                {...stylex.props(styles.fullSize)}
              />
            ) : isMarkdownTextFile && preferNativeMarkdownSelection ? (
              <NativeMarkdownSource
                key={liveFileId ?? normalizedPath}
                text={resolveProviderEditorMountText(data.snapshot)}
                readOnly={!isProviderFileEditable}
                wordWrap={wordWrapEnabled}
                selectedLines={selectedLines}
                externalTextUpdate={externalTextUpdate}
                onContentChange={
                  isProviderFileEditable ? handleProviderEditorContentChange : undefined
                }
                onSelectionChange={
                  liveFileId !== null ? handleProviderEditorSelectionChange : undefined
                }
                onExternalTextUpdateApplied={handleExternalTextUpdateApplied}
                ariaLabel={t('sessions.fileViewer.markdownSource', 'Markdown source')}
              />
            ) : (
              <LazyProviderTextMonacoViewer
                key={lspModelUri ?? liveFileId ?? normalizedPath}
                text={resolveProviderEditorMountText(data.snapshot)}
                language={getSessionFileMonacoLanguageId(
                  normalizedPath,
                  extendedCodeLanguagesEnabled
                )}
                selectedLines={selectedLines}
                resolvedTheme={resolvedTheme}
                vscodeTheme={activeVSCodeTheme ?? null}
                readOnly={!isProviderFileEditable}
                onContentChange={
                  isProviderFileEditable ? handleProviderEditorContentChange : undefined
                }
                onSelectionChange={
                  liveFileId !== null ? handleProviderEditorSelectionChange : undefined
                }
                onGoToDefinition={isLspEnabled ? handleGoToDefinition : undefined}
                onFindReferences={isLspEnabled ? handleFindReferences : undefined}
                externalTextUpdate={externalTextUpdate}
                onExternalTextUpdateApplied={handleExternalTextUpdateApplied}
                findRequestSeq={findRequestSeq}
                modelUri={lspModelUri}
              />
            )}
          </div>
          {data.snapshot.truncated ? (
            <div {...stylex.props(styles.truncatedNote)}>
              {t('sessions.localProject.fileViewer.truncated', 'File content was truncated.')}
            </div>
          ) : null}
          {isLspEnabled && lspState.kind !== 'idle' ? (
            <SessionFileLspPanel
              state={lspState}
              t={t}
              onDismiss={handleLspDismiss}
              currentFileId={lspFileId}
              onOpenLocation={onOpenFile}
            />
          ) : null}
        </div>
      );
    } else {
      body = (
        <div {...stylex.props(styles.contentColumn)}>
          <div {...stylex.props(styles.contentFlexible)}>
            {sessionFileShikiLanguage !== null ? (
              <SessionShikiTextViewer
                key={normalizedPath}
                path={normalizedPath}
                text={data.snapshot.text}
                language={sessionFileShikiLanguage}
                {...stylex.props(styles.fullSize)}
              />
            ) : isMarkdownTextFile && preferNativeMarkdownSelection ? (
              <NativeMarkdownSource
                key={normalizedPath}
                text={data.snapshot.text}
                readOnly
                wordWrap={wordWrapEnabled}
                selectedLines={selectedLines}
                ariaLabel={t('sessions.fileViewer.markdownSource', 'Markdown source')}
              />
            ) : (
              <LazyTextMonacoViewer
                key={normalizedPath}
                text={data.snapshot.text}
                language={getSessionFileMonacoLanguageId(
                  normalizedPath,
                  extendedCodeLanguagesEnabled
                )}
                selectedLines={selectedLines}
                resolvedTheme={resolvedTheme}
                vscodeTheme={activeVSCodeTheme ?? null}
                findRequestSeq={findRequestSeq}
                readOnly
              />
            )}
          </div>
          {data.snapshot.truncated ? (
            <div {...stylex.props(styles.truncatedNote)}>
              {t('sessions.localProject.fileViewer.truncated', 'File content was truncated.')}
            </div>
          ) : null}
        </div>
      );
    }
  }

  // PDF and Office own their scrollports and need a definite height; the outer
  // ScrollArea content wrapper sizes itself from its children instead.
  const popupWindow = usePopupWindow();
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollKeyRef = useRef<string | null>(null);
  const bodyUsesNativeScrolling =
    useLocalHtml ||
    (isTextFileReady && !showSvgRendered && !showMarkdownRendered) ||
    (data.status === 'ready' &&
      data.snapshot.kind === 'binary' &&
      (isPdfFilePath(normalizedPath) || getOfficePreviewKind(normalizedPath) !== null));

  useEffect(() => {
    if (bodyUsesNativeScrolling || data.status !== 'ready' || !effectiveWorkspaceId) {
      return undefined;
    }
    const viewport = scrollViewportRef.current;
    if (!viewport) return undefined;
    const mountEpoch = getFileViewerViewStateEpoch();
    const onScroll = () => {
      saveFileViewerScrollTop(effectiveWorkspaceId, sessionId, normalizedPath, viewport.scrollTop);
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      if (viewport.scrollTop > 0) {
        saveFileViewerScrollTop(
          effectiveWorkspaceId,
          sessionId,
          normalizedPath,
          viewport.scrollTop,
          mountEpoch
        );
      }
    };
  }, [bodyUsesNativeScrolling, data.status, effectiveWorkspaceId, normalizedPath, sessionId]);

  useLayoutEffect(() => {
    if (
      bodyUsesNativeScrolling ||
      data.status !== 'ready' ||
      startLine != null ||
      !effectiveWorkspaceId
    ) {
      return undefined;
    }
    const viewport = scrollViewportRef.current;
    if (!viewport) return undefined;
    const scrollRestoreKey = `${contentTargetKey}:${showMarkdownRendered ? 'md' : 'other'}`;
    if (restoredScrollKeyRef.current === scrollRestoreKey) return undefined;
    const savedScrollTop = readFileViewerScrollTop(effectiveWorkspaceId, sessionId, normalizedPath);
    if (savedScrollTop === undefined || savedScrollTop <= 0) {
      restoredScrollKeyRef.current = scrollRestoreKey;
      return undefined;
    }
    const apply = () => {
      const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (maxScroll <= 0) return false;
      viewport.scrollTop = Math.min(savedScrollTop, maxScroll);
      restoredScrollKeyRef.current = scrollRestoreKey;
      return true;
    };
    if (apply()) {
      return undefined;
    }
    const ownerWindow = popupWindow?.ownerWindow ?? (typeof window !== 'undefined' ? window : null);
    if (!ownerWindow) return undefined;
    let disposed = false;
    let rafId: number | null = null;
    let settleTimer: ReturnType<typeof ownerWindow.setTimeout> | null = null;
    let observer: ResizeObserver | null = null;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      if (rafId !== null) {
        ownerWindow.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (settleTimer !== null) {
        ownerWindow.clearTimeout(settleTimer);
        settleTimer = null;
      }
      observer?.disconnect();
      observer = null;
      viewport.removeEventListener('wheel', cleanup);
      viewport.removeEventListener('pointerdown', cleanup);
    };
    const tryApply = () => {
      if (disposed) return;
      if (apply()) cleanup();
    };
    viewport.addEventListener('wheel', cleanup, { passive: true, once: true });
    viewport.addEventListener('pointerdown', cleanup, { passive: true, once: true });
    settleTimer = ownerWindow.setTimeout(cleanup, 1500);
    rafId = ownerWindow.requestAnimationFrame(() => {
      rafId = null;
      tryApply();
    });
    const ResizeObserverCtor = (
      ownerWindow as Window & { readonly ResizeObserver?: typeof ResizeObserver }
    ).ResizeObserver;
    if (typeof ResizeObserverCtor === 'function') {
      const nextObserver = new ResizeObserverCtor(tryApply);
      observer = nextObserver;
      nextObserver.observe(viewport);
      const firstChild = viewport.firstElementChild;
      if (firstChild) nextObserver.observe(firstChild);
    }
    return cleanup;
  }, [
    bodyUsesNativeScrolling,
    contentTargetKey,
    data.status,
    effectiveWorkspaceId,
    normalizedPath,
    popupWindow,
    sessionId,
    showMarkdownRendered,
    startLine,
  ]);
  const showRealtimeStatusBar = shouldUseProviderFileContent || shouldWaitForFileProvider;
  // Top toolbar controls. The render-mode toggle moved here from the bottom
  // status bar (which now only carries save/live/offline state). The search
  // button only appears when a Monaco editor is mounted — a rendered SVG/Markdown
  // preview has no editor to search.
  const showPreviewToggle =
    !!fileEditor || isSvgTextFile || isMarkdownTextFile || canPreviewHtml || isCsvTextFile;
  const filePreviewActive =
    showFileEditor ||
    showSvgRendered ||
    showMarkdownRendered ||
    showCsvRendered ||
    showHtmlRendered;
  const showWordWrapButton = isTextFileReady && !filePreviewActive;
  const showSearchButton =
    showWordWrapButton &&
    !useProviderShikiViewer &&
    !(isMarkdownTextFile && preferNativeMarkdownSelection);
  const showEditModeButton = defaultReadOnly && isProviderFileWritable && isTextFileReady;
  const showSaveButton =
    isActiveSurface &&
    isProviderFileWritable &&
    isTextFileReady &&
    (editingEnabled || isProviderEditorDirty);
  const showRefreshButton = isProviderContentSurface && isTextFileReady && !showHtmlRendered;
  const showViewerTopBar =
    Boolean(onOpenDiff) ||
    showPreviewToggle ||
    isMarkdownTextFile ||
    (isHtmlFile && isTextFileReady) ||
    showSearchButton ||
    showEditModeButton ||
    showSaveButton ||
    showRefreshButton;

  const viewerRootClassName = stylex.props(styles.viewerRoot).className;
  return (
    <div className={[viewerRootClassName, className].filter(Boolean).join(' ')}>
      {showViewerTopBar ? (
        <div {...stylex.props(styles.toolbar)}>
          {onOpenDiff ? (
            <>
              <Tabs.Root
                value="file"
                onValueChange={(value) => {
                  if (value === 'diff') {
                    onOpenDiff(normalizedPath);
                  }
                }}
              >
                <Tabs.List
                  size="small"
                  aria-label={t('sessions.fileDiff.viewModeLabel', 'View mode')}
                  xstyle={styles.segmentedTrack}
                >
                  <Tabs.Tab value="diff" xstyle={styles.segmentedViewTab}>
                    {t('sessions.fileDiff.viewModeDiff', 'Diff')}
                  </Tabs.Tab>
                  <Tabs.Tab value="file" xstyle={styles.segmentedViewTab}>
                    {t('sessions.fileDiff.viewModeFile', 'File')}
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.Root>
              <span aria-hidden="true" {...stylex.props(styles.toolbarDivider)} />
              <span {...stylex.props(styles.toolbarPath)} title={normalizedPath}>
                {normalizedPath}
              </span>
            </>
          ) : null}
          <div {...stylex.props(styles.toolbarActions)}>
            {showPreviewToggle ? (
              <FilePreviewToggle
                active={filePreviewActive}
                onToggle={() => {
                  if (fileEditor) {
                    setSourcePath(showFileEditor ? normalizedPath : undefined);
                    return;
                  }
                  if (!filePreviewActive) {
                    capturePostHogEvent(postHog, 'file_preview/opened', {
                      file_kind: getAnalyticsFileKind(normalizedPath),
                      source: 'preview_toggle',
                    });
                  }
                  if (isSvgTextFile) {
                    setSvgRenderMode((mode) => (mode === 'rendered' ? 'code' : 'rendered'));
                  } else if (isMarkdownTextFile) {
                    setMarkdownRenderMode((mode) => (mode === 'rendered' ? 'code' : 'rendered'));
                  } else if (isCsvTextFile) {
                    setCsvRenderMode((mode) => (mode === 'rendered' ? 'code' : 'rendered'));
                  } else {
                    setHtmlAnnotationEnabled(false);
                    setHtmlRenderMode((mode) => (mode === 'rendered' ? 'code' : 'rendered'));
                  }
                }}
                showLabel={
                  !fileEditor &&
                  canPreviewHtml &&
                  !localHtmlHostPath &&
                  htmlScriptSupport === 'automatic'
                    ? t('sessions.fileViewer.htmlPreview.show', 'Preview HTML (runs scripts)')
                    : t('sessions.fileViewer.preview.show', 'Preview')
                }
                hideLabel={t('sessions.fileViewer.preview.hide', 'Hide preview')}
              />
            ) : null}
            {isMarkdownTextFile ? (
              <button
                type="button"
                onClick={() => void handleCopyMarkdown()}
                disabled={!canCopyFullMarkdown}
                title={
                  canCopyFullMarkdown
                    ? t('sessions.fileViewer.copyMarkdown', 'Copy full Markdown')
                    : t(
                        'sessions.fileViewer.markdownCopyTruncated',
                        'Full Markdown is unavailable because this preview is truncated'
                      )
                }
                aria-label={t('sessions.fileViewer.copyMarkdown', 'Copy full Markdown')}
                {...stylex.props(styles.toolButton)}
              >
                <Copy {...stylex.props(styles.icon)} aria-hidden="true" />
              </button>
            ) : null}
            {showHtmlRendered && !useLocalHtml && htmlScriptSupport === 'opt-in' ? (
              <button
                type="button"
                aria-pressed={htmlScriptsOptedIn}
                onClick={() => {
                  setHtmlAnnotationEnabled(false);
                  toggleHtmlScriptsOptIn();
                }}
                title={
                  htmlScriptsOptedIn
                    ? t('sessions.fileViewer.htmlPreview.stopScripts', 'Stop scripts')
                    : t('sessions.fileViewer.htmlPreview.runScripts', 'Run scripts')
                }
                aria-label={
                  htmlScriptsOptedIn
                    ? t('sessions.fileViewer.htmlPreview.stopScripts', 'Stop scripts')
                    : t('sessions.fileViewer.htmlPreview.runScripts', 'Run scripts')
                }
                {...stylex.props(styles.toolButton, htmlScriptsOptedIn && styles.toolButtonActive)}
              >
                {htmlScriptsOptedIn ? (
                  <Square {...stylex.props(styles.icon)} aria-hidden="true" />
                ) : (
                  <Play {...stylex.props(styles.icon)} aria-hidden="true" />
                )}
              </button>
            ) : null}
            {showHtmlRendered && !useLocalHtml && supportsHtmlPreview ? (
              <button
                type="button"
                aria-pressed={htmlAnnotationEnabled}
                onClick={() => setHtmlAnnotationEnabled((enabled) => !enabled)}
                disabled={!htmlAnnotationAvailable}
                title={t('sessions.preview.annotation.addComment', 'Add comment')}
                aria-label={t('sessions.preview.annotation.addComment', 'Add comment')}
                {...stylex.props(
                  styles.toolButton,
                  htmlAnnotationEnabled && styles.toolButtonActive
                )}
              >
                <MessageCircle {...stylex.props(styles.icon)} aria-hidden="true" />
              </button>
            ) : null}
            {showHtmlRendered &&
            (useLocalHtml ? localHtmlPreview.state.status === 'ready' : supportsHtmlPreview) ? (
              <button
                type="button"
                onClick={useLocalHtml ? localHtmlPreview.reload : handleReloadHtmlPreview}
                disabled={isRefreshing}
                title={t('sessions.browser.reload', 'Reload')}
                aria-label={t('sessions.browser.reload', 'Reload')}
                aria-busy={isRefreshing}
                {...stylex.props(styles.toolButton)}
              >
                <Spinner
                  icon={RefreshCw}
                  spinning={isRefreshing}
                  {...stylex.props(styles.spinner14)}
                  aria-hidden="true"
                />
              </button>
            ) : null}
            {isHtmlFile && isTextFileReady ? (
              <button
                type="button"
                onClick={handleDownloadHtml}
                title={t('sessions.fileActions.download', 'Download file')}
                aria-label={t('sessions.fileActions.download', 'Download file')}
                {...stylex.props(styles.toolButton)}
              >
                <Download {...stylex.props(styles.icon)} aria-hidden="true" />
              </button>
            ) : null}
            {showWordWrapButton ? (
              <button
                type="button"
                aria-pressed={wordWrapEnabled}
                onClick={() => setWordWrapEnabled((enabled) => !enabled)}
                title={
                  wordWrapEnabled
                    ? t('sessions.fileViewer.wordWrapDisable', 'Disable line wrap')
                    : t('sessions.fileViewer.wordWrapEnable', 'Wrap long lines')
                }
                aria-label={t('sessions.fileViewer.wordWrap', 'Wrap lines')}
                {...stylex.props(styles.toolButton, wordWrapEnabled && styles.toolButtonActive)}
              >
                <WrapText {...stylex.props(styles.icon)} aria-hidden="true" />
              </button>
            ) : null}
            {showSearchButton ? (
              <button
                type="button"
                onClick={() => setFindRequestSeq((seq) => seq + 1)}
                title={t('sessions.fileViewer.search', 'Search')}
                aria-label={t('sessions.fileViewer.search', 'Search')}
                {...stylex.props(styles.toolButton)}
              >
                <Search {...stylex.props(styles.icon)} aria-hidden="true" />
              </button>
            ) : null}
            {showEditModeButton ? (
              <Button
                type="button"
                variant="ghost"
                icon
                aria-pressed={editingEnabled}
                aria-label={
                  editingEnabled
                    ? t('sessions.fileViewer.readOnly', 'Switch to read-only')
                    : t('sessions.fileViewer.edit', 'Edit file')
                }
                title={
                  editingEnabled
                    ? t('sessions.fileViewer.readOnly', 'Switch to read-only')
                    : t('sessions.fileViewer.edit', 'Edit file')
                }
                onClick={() => {
                  setEditingTarget(editingEnabled ? null : contentTargetKey);
                  if (!editingEnabled) {
                    setSvgRenderMode('code');
                    setMarkdownRenderMode('code');
                    setCsvRenderMode('code');
                    setHtmlAnnotationEnabled(false);
                    setHtmlRenderMode('code');
                  }
                }}
              >
                {editingEnabled ? (
                  <LockKeyhole {...stylex.props(styles.icon)} aria-hidden="true" />
                ) : (
                  <Pencil {...stylex.props(styles.icon)} aria-hidden="true" />
                )}
              </Button>
            ) : null}
            {showSaveButton ? (
              <button
                type="button"
                onClick={handleProviderSave}
                disabled={!canSaveProviderEditor}
                title={
                  saveStatus.kind === 'conflict'
                    ? t('sessions.fileViewer.save.conflict', 'Resolve the save conflict first')
                    : t('sessions.fileViewer.save.withShortcut', 'Save (⌘S / Ctrl+S)')
                }
                aria-label={t('sessions.fileViewer.save', 'Save')}
                {...stylex.props(styles.toolButton, canSaveProviderEditor && styles.saveAvailable)}
              >
                {saveStatus.kind === 'saving' ? (
                  <Spinner {...stylex.props(styles.spinner14)} aria-hidden="true" />
                ) : (
                  <Save {...stylex.props(styles.icon)} aria-hidden="true" />
                )}
              </button>
            ) : null}
            {showRefreshButton ? (
              <button
                type="button"
                onClick={handleProviderRefresh}
                disabled={
                  isProviderEditorDirty ||
                  isRefreshing ||
                  !shouldUseProviderFileContent ||
                  !fileProvider
                }
                title={
                  isProviderEditorDirty
                    ? t(
                        'sessions.fileViewer.refresh.dirty',
                        'Save or discard edits before refreshing'
                      )
                    : t('sessions.fileViewer.refresh', 'Refresh')
                }
                aria-label={t('sessions.fileViewer.refresh', 'Refresh')}
                aria-busy={isRefreshing}
                {...stylex.props(styles.toolButton)}
              >
                <Spinner
                  icon={RefreshCw}
                  spinning={isRefreshing}
                  {...stylex.props(styles.spinner14)}
                  aria-hidden="true"
                />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div {...stylex.props(styles.contentBody)}>
        {bodyUsesNativeScrolling ? (
          <div {...stylex.props(styles.fullSize)}>{body}</div>
        ) : (
          <ScrollArea viewportRef={scrollViewportRef} {...stylex.props(styles.fullSize)}>
            <div {...stylex.props(styles.fullMinContent)}>{body}</div>
          </ScrollArea>
        )}
      </div>
      {isActiveSurface && isProviderFileWritable && saveStatus.kind === 'conflict' ? (
        <SessionFileConflictActionRow onResolveConflict={handleSaveConflictResolve} t={t} />
      ) : null}
      {showRealtimeStatusBar ? (
        <SessionFileRealtimeStatusBar
          saveStatus={saveStatus}
          liveStatus={liveStatus}
          showSaveStatus={isActiveSurface && isProviderFileWritable}
          machineOffline={
            shouldWaitForFileProvider || shouldUseProviderFileContent
              ? isSessionMachineOffline
              : false
          }
          t={t}
        />
      ) : null}
      {useLocalHtml && localHtmlPreview.state.status === 'confirming' ? (
        <LocalHtmlPreviewConsentDialog
          key={localHtmlHostPath}
          open
          fileName={normalizedPath.split('/').pop() ?? normalizedPath}
          onConfirm={localHtmlPreview.confirm}
          onCancel={localHtmlPreview.cancel}
        />
      ) : null}
    </div>
  );
}

export const SessionFileContentView = memo(SessionFileContentViewImpl);

function NativeMarkdownSource({
  text,
  readOnly,
  wordWrap,
  selectedLines,
  externalTextUpdate,
  onContentChange,
  onSelectionChange,
  onExternalTextUpdateApplied,
  ariaLabel,
}: {
  readonly text: string;
  readonly readOnly: boolean;
  readonly wordWrap: boolean;
  readonly selectedLines?: SessionMonacoSelectedLines;
  readonly externalTextUpdate?: SessionMonacoExternalTextUpdate;
  readonly onContentChange?: (text: string) => void;
  readonly onSelectionChange?: (state: ProviderEditorSelectionState) => void;
  readonly onExternalTextUpdateApplied?: (result: 'applied' | 'no-op') => void;
  readonly ariaLabel: string;
}) {
  const [value, setValue] = useState(text);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastAppliedSeqRef = useRef<number | undefined>(undefined);
  const pendingSelectionRestoreRef = useRef<SessionMonacoSelectionRestore | null>(null);

  useEffect(() => {
    if (!readOnly) return;
    setValue(text);
  }, [readOnly, text]);

  useEffect(() => {
    if (!externalTextUpdate || lastAppliedSeqRef.current === externalTextUpdate.seq) return;
    lastAppliedSeqRef.current = externalTextUpdate.seq;
    const result = value === externalTextUpdate.text ? 'no-op' : 'applied';
    if (result === 'applied') {
      pendingSelectionRestoreRef.current = externalTextUpdate.restoreSelection ?? null;
      setValue(externalTextUpdate.text);
    }
    onExternalTextUpdateApplied?.(result);
  }, [externalTextUpdate, onExternalTextUpdateApplied, value]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const currentValue = textarea.value;
    const lineCount = currentValue.split('\n').length;
    const range = normalizeSessionMonacoSelectedLines(selectedLines, lineCount);
    if (!range) return;
    const lineStarts = [0];
    for (let index = 0; index < currentValue.length; index += 1) {
      if (currentValue[index] === '\n') lineStarts.push(index + 1);
    }
    const startOffset = lineStarts[range.startLineNumber - 1] ?? 0;
    const nextLineOffset = lineStarts[range.endLineNumber];
    const endOffset =
      nextLineOffset === undefined
        ? currentValue.length
        : Math.max(startOffset, nextLineOffset - 1);
    textarea.setSelectionRange(startOffset, endOffset);
    textarea.scrollTop = Math.max(0, range.startLineNumber - 1) * 20;
  }, [selectedLines]);

  useEffect(() => {
    const textarea = textareaRef.current;
    const restore = pendingSelectionRestoreRef.current;
    if (!textarea || !restore) return;
    pendingSelectionRestoreRef.current = null;
    const anchor = Math.min(value.length, Math.max(0, restore.anchorOffset));
    const head = Math.min(value.length, Math.max(0, restore.headOffset));
    textarea.setSelectionRange(
      Math.min(anchor, head),
      Math.max(anchor, head),
      anchor > head ? 'backward' : 'forward'
    );
  }, [value]);

  return (
    <textarea
      ref={textareaRef}
      value={value}
      readOnly={readOnly}
      wrap={wordWrap ? 'soft' : 'off'}
      spellCheck={false}
      aria-label={ariaLabel}
      data-text-selectable
      {...stylex.props(styles.sourceTextarea)}
      onChange={(event) => {
        const nextValue = event.currentTarget.value;
        setValue(nextValue);
        onContentChange?.(nextValue);
      }}
      onSelect={(event) => {
        const textarea = event.currentTarget;
        const selectionStart = textarea.selectionStart;
        const selectionEnd = textarea.selectionEnd;
        const backwards = textarea.selectionDirection === 'backward';
        onSelectionChange?.({
          anchorOffset: backwards ? selectionEnd : selectionStart,
          headOffset: backwards ? selectionStart : selectionEnd,
          isEmpty: selectionStart === selectionEnd,
        });
      }}
    />
  );
}

// Eye-icon preview toggle for text files that also have a rendered preview
// (SVG, Markdown). Click commits the render mode; hover only shows a tooltip
// (no transient markdown/SVG render on hover).
function FilePreviewToggle({
  active,
  onToggle,
  showLabel,
  hideLabel,
}: {
  readonly active: boolean;
  readonly onToggle: () => void;
  readonly showLabel: string;
  readonly hideLabel: string;
}): ReactNode {
  const Icon = active ? EyeClosed : Eye;
  const label = active ? hideLabel : showLabel;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={300}
        render={
          <button
            type="button"
            aria-pressed={active}
            onClick={onToggle}
            aria-label={label}
            {...stylex.props(
              styles.previewToggle,
              active ? styles.previewToggleActive : styles.previewToggleInactive
            )}
          >
            {/* lucide's open Eye packs the iris + almond into 14px, so at stroke-width
              2 it reads ~26% denser than the neighbouring Search glyph and looks
              darker at the same color. Thin it to 1.5 to match Search's optical
              weight (measured ink coverage 20.2% vs 20.9%). The closed Eye has no
              iris (already lighter) and is shown alone in the active color, so it
              keeps the default weight. */}
            <Icon
              {...stylex.props(styles.icon)}
              strokeWidth={active ? 2 : 1.5}
              aria-hidden="true"
            />
          </button>
        }
      />
      <Tooltip.Content
        side="bottom"
        className={stylex.props(styles.previewToggleTooltip).className}
      >
        {label}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

type SessionFileContentViewTranslation = (
  key: string,
  defaultValue: string,
  options?: Record<string, unknown>
) => string;

type RealtimeStatusItem = {
  readonly key: string;
  readonly label: string;
  readonly title?: string;
  readonly icon?: 'cloud-offline';
  readonly iconOnly?: boolean;
  readonly tone: 'positive' | 'muted' | 'warning' | 'danger';
};

export function SessionFileRealtimeStatusBar({
  saveStatus,
  liveStatus,
  showSaveStatus,
  machineOffline,
  t,
}: {
  readonly saveStatus?: SessionFileSaveStatus;
  readonly liveStatus?: SessionFileLiveSyncStatus;
  readonly showSaveStatus?: boolean;
  readonly machineOffline?: boolean;
  readonly t: SessionFileContentViewTranslation;
}): ReactNode {
  const machineItem = machineOffline === true ? machineOfflineStatusItem(t) : null;
  const saveItem = showSaveStatus === true && saveStatus ? saveStatusItem(saveStatus, t) : null;
  const liveItem = showSaveStatus === true && liveStatus ? liveStatusItem(liveStatus, t) : null;
  const items = [machineItem, saveItem, liveItem].filter(
    (item): item is RealtimeStatusItem => item !== null
  );

  if (items.length === 0) return null;

  return (
    <div data-testid="session-file-realtime-status-bar" {...stylex.props(styles.statusBar)}>
      <div {...stylex.props(styles.statusItems)}>
        {items.map((item, index) => (
          <span key={item.key} {...stylex.props(styles.statusItem)}>
            {index > 0 ? <span {...stylex.props(styles.statusSeparator)}>·</span> : null}
            {item.icon === 'cloud-offline' ? (
              <FamiconsCloudOfflineOutline
                {...stylex.props(styles.iconSmall, styles.muted)}
                aria-hidden="true"
              />
            ) : (
              <span {...stylex.props(styles.statusDot, realtimeStatusDotStyle(item.tone))} />
            )}
            <span
              {...stylex.props(
                item.iconOnly === true ? styles.screenReaderOnly : styles.truncate,
                item.tone === 'danger'
                  ? styles.statusDanger
                  : item.tone === 'warning'
                    ? styles.statusWarning
                    : item.tone === 'positive'
                      ? styles.statusPositive
                      : null
              )}
              title={item.title ?? item.label}
            >
              {item.label}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

function machineOfflineStatusItem(t: SessionFileContentViewTranslation): RealtimeStatusItem {
  return {
    key: 'machine-offline',
    label: t('sessions.offline', 'Offline'),
    title: t('sessions.machineOffline', 'Machine is offline'),
    icon: 'cloud-offline',
    iconOnly: true,
    tone: 'muted',
  };
}

function saveStatusItem(
  status: SessionFileSaveStatus,
  t: SessionFileContentViewTranslation
): RealtimeStatusItem | null {
  switch (status.kind) {
    case 'idle':
      // A freshly opened file has never been saved — show nothing rather
      // than a misleading "Saved". Mirrors liveStatusItem's idle handling.
      return null;
    case 'saved':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactSaved', 'Saved'),
        tone: 'positive',
      };
    case 'pending':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactPending', 'Unsaved'),
        tone: 'warning',
      };
    case 'saving':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactSaving', 'Saving'),
        tone: 'muted',
      };
    case 'error':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactError', 'Save failed'),
        title: `${t('sessions.fileSave.compactError', 'Save failed')}: ${saveErrorDetail(status, t)}`,
        tone: 'danger',
      };
    case 'conflict_pending':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactConflictPending', 'External change detected'),
        ...(status.message === undefined ? {} : { title: status.message }),
        tone: 'warning',
      };
    case 'conflict':
      return {
        key: 'save',
        label: t('sessions.fileSave.compactConflict', 'Save conflict'),
        tone: 'warning',
      };
  }
  return assertNever(status);
}

function saveErrorDetail(
  status: Extract<SessionFileSaveStatus, { kind: 'error' }>,
  t: SessionFileContentViewTranslation
): string {
  switch (status.messageCode) {
    case 'save-unavailable':
      return t('sessions.fileSave.unavailable', 'The file could not be saved right now.');
    case 'conflict-resolution-unsupported':
      return t(
        'sessions.fileSave.conflictResolutionUnsupported',
        'This file source cannot resolve save conflicts.'
      );
    case 'conflict-id-missing':
      return t(
        'sessions.fileSave.conflictIdMissing',
        'The save conflict changed. Save again to see the latest conflict.'
      );
    case undefined:
      return status.message;
  }
}

function liveStatusItem(
  status: SessionFileLiveSyncStatus,
  t: SessionFileContentViewTranslation
): RealtimeStatusItem | null {
  switch (status.kind) {
    case 'idle':
    case 'synced':
      return null;
    case 'pending':
    case 'syncing':
      return {
        key: 'live-sync',
        label: t('sessions.fileLiveSync.compactSyncing', 'Syncing live'),
        tone: 'muted',
      };
    case 'delayed':
      return {
        key: 'live-sync',
        label: t('sessions.fileLiveSync.compactDelayed', 'Live sync delayed'),
        title: t(
          'sessions.fileLiveSync.delayedDetail',
          'Realtime sync is delayed; disk save will still retry.'
        ),
        tone: 'warning',
      };
  }
  return assertNever(status);
}

function realtimeStatusDotStyle(tone: RealtimeStatusItem['tone']) {
  switch (tone) {
    case 'positive':
      return styles.statusPositiveDot;
    case 'muted':
      return styles.statusMutedDot;
    case 'warning':
      return styles.statusWarningDot;
    case 'danger':
      return styles.statusDangerDot;
  }
  return assertNever(tone);
}

function assertNever(value: never): never {
  throw new Error(`Unhandled session file content view value: ${String(value)}`);
}

function createSelectedLines(
  startLine: number | undefined,
  endLine: number | undefined,
  _focusRequestSeq: number | undefined
): SessionMonacoSelectedLines {
  return startLine == null
    ? null
    : {
        start: startLine,
        end: endLine ?? startLine,
      };
}

function createStableProviderEditorSelection(input: {
  readonly fileId: string;
  readonly selection: ProviderEditorSelectionState;
}): StableProviderEditorSelection {
  return {
    fileId: input.fileId,
    anchorOffset: input.selection.anchorOffset,
    headOffset: input.selection.headOffset,
  };
}

function resolveStableProviderEditorSelection(input: {
  readonly fileId: string | null;
  readonly selection: StableProviderEditorSelection | null;
}): SessionMonacoSelectionRestore | undefined {
  if (!input.fileId || !input.selection || input.selection.fileId !== input.fileId) {
    return undefined;
  }
  return {
    anchorOffset: input.selection.anchorOffset,
    headOffset: input.selection.headOffset,
  };
}

// "Overwrite disk" is destructive: it discards whatever changed on
// disk under our edits, which may include another peer's work. The
// action row therefore puts the overwrite path behind an inline
// confirm step, while "Discard my edits" and "Insert conflict markers"
// stay one-click because their loss model is confined to the local user.
export function SessionFileConflictActionRow({
  onResolveConflict,
  t,
}: {
  readonly onResolveConflict: (
    resolution: 'override' | 'discard' | 'load_with_conflicts'
  ) => Promise<void>;
  readonly t: (key: string, defaultValue: string, options?: Record<string, unknown>) => string;
}): ReactNode {
  const [pendingOverride, setPendingOverride] = useState(false);
  return (
    <div {...stylex.props(styles.conflictBanner)}>
      <span {...stylex.props(styles.conflictCopy)}>
        {pendingOverride
          ? t(
              'sessions.fileSave.conflictOverrideWarn',
              'Overwriting disk discards changes made by others or by the agent. Continue?'
            )
          : t(
              'sessions.fileSave.conflictDetail',
              'The file changed on disk while you were editing. Choose how to reconcile.'
            )}
      </span>
      <span {...stylex.props(styles.conflictActions)}>
        {pendingOverride ? (
          <>
            <Button variant="ghost" size="small" onClick={() => setPendingOverride(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              variant="destructive"
              size="small"
              onClick={() => {
                setPendingOverride(false);
                void onResolveConflict('override');
              }}
            >
              {t('sessions.fileSave.conflictOverrideConfirm', 'Confirm: overwrite disk')}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              title={t(
                'sessions.fileSave.conflictDiscardHint',
                'Throw away your local edits and reload from disk.'
              )}
              size="small"
              onClick={() => void onResolveConflict('discard')}
            >
              {t('sessions.fileSave.conflictDiscard', 'Discard my edits')}
            </Button>
            <Button
              variant="ghost"
              title={t(
                'sessions.fileSave.conflictMarkersHint',
                'Reload with <<<<<<< / >>>>>>> conflict markers so you can resolve by hand.'
              )}
              size="small"
              onClick={() => void onResolveConflict('load_with_conflicts')}
            >
              {t('sessions.fileSave.conflictMarkers', 'Insert conflict markers')}
            </Button>
            <Button
              title={t(
                'sessions.fileSave.conflictOverrideHint',
                'Replace the disk version with your edits. Concurrent changes will be lost.'
              )}
              size="small"
              onClick={() => setPendingOverride(true)}
            >
              {t('sessions.fileSave.conflictOverride', 'Overwrite disk')}
            </Button>
          </>
        )}
      </span>
    </div>
  );
}

function SessionFileLspPanel({
  state,
  t,
  onDismiss,
  currentFileId,
  onOpenLocation,
}: {
  readonly state: CodeCollabLspState;
  readonly t: (key: string, defaultValue: string, options?: Record<string, unknown>) => string;
  readonly onDismiss: () => void;
  readonly currentFileId?: string | null;
  // Optional cross-file opener. When wired, every result becomes a
  // clickable button that routes through the session's viewer-tab
  // manager. Cross-file results are highlighted so the user sees the
  // affordance is non-trivial (it'll open a new tab, not just scroll).
  readonly onOpenLocation?: (target: {
    readonly filePath: string;
    readonly fileId?: string;
    readonly line?: number;
    readonly character?: number;
  }) => void;
}): ReactNode {
  if (state.kind === 'idle') return null;
  const actionLabel =
    state.action === 'definition'
      ? t('sessions.lsp.definitionTitle', 'Go to Definition')
      : t('sessions.lsp.referencesTitle', 'Find References');
  return (
    <div {...stylex.props(styles.lspPanel)}>
      <div {...stylex.props(styles.lspHeader)}>
        <span {...stylex.props(styles.lspTitle)}>{actionLabel}</span>
        <Button variant="ghost" size="small" onClick={onDismiss}>
          {t('sessions.lsp.dismiss', 'Dismiss')}
        </Button>
      </div>
      {state.kind === 'pending' ? (
        <span {...stylex.props(styles.muted)}>
          {t('sessions.lsp.pending', 'Querying host language service…')}
        </span>
      ) : null}
      {state.kind === 'error' ? (
        <span {...stylex.props(styles.destructive)}>
          {t('sessions.lsp.error', 'LSP request failed')}: {state.message}
        </span>
      ) : null}
      {state.kind === 'result' && state.result.status === 'unsupported' ? (
        <span {...stylex.props(styles.muted)}>
          {t('sessions.lsp.unsupported', 'Host language service does not support this file')}:{' '}
          {state.result.message}
        </span>
      ) : null}
      {state.kind === 'result' && state.result.status === 'ready' ? (
        state.result.locations.length === 0 ? (
          <span {...stylex.props(styles.muted)}>
            {t('sessions.lsp.empty', 'No locations found')}
          </span>
        ) : (
          <ul {...stylex.props(styles.lspList)}>
            {state.result.locations.map((location, index) => {
              const isCrossFile =
                currentFileId !== undefined &&
                currentFileId !== null &&
                location.fileId !== currentFileId;
              const titleHint = `${location.path}:${location.range.start.line + 1}:${
                location.range.start.character + 1
              }${isCrossFile ? ` — ${t('sessions.lsp.crossFileHint', 'opens in this tab')}` : ''}`;
              if (!onOpenLocation) {
                return (
                  <li
                    key={`${location.fileId}:${location.range.start.line}:${location.range.start.character}:${index}`}
                    {...stylex.props(styles.truncate, styles.muted)}
                    title={titleHint}
                  >
                    <span {...stylex.props(styles.foreground)}>{location.path}</span>
                    <span>
                      :{location.range.start.line + 1}:{location.range.start.character + 1}
                    </span>
                  </li>
                );
              }
              return (
                <li
                  key={`${location.fileId}:${location.range.start.line}:${location.range.start.character}:${index}`}
                  {...stylex.props(styles.truncate)}
                >
                  <button
                    type="button"
                    title={titleHint}
                    onClick={() =>
                      onOpenLocation({
                        filePath: location.path,
                        fileId: location.fileId,
                        line: location.range.start.line,
                        character: location.range.start.character,
                      })
                    }
                    {...stylex.props(styles.locationButton, isCrossFile && styles.crossFile)}
                  >
                    <span {...stylex.props(styles.foreground)}>{location.path}</span>
                    <span>
                      :{location.range.start.line + 1}:{location.range.start.character + 1}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </div>
  );
}

function LazyProviderTextMonacoViewer(props: SessionTextMonacoViewerProps) {
  return <LazySessionMonacoTextViewer {...props} />;
}

function LazyTextMonacoViewer(props: SessionTextMonacoViewerProps) {
  return <LazySessionMonacoTextViewer {...props} />;
}

type SessionTextMonacoViewerProps = {
  readonly text: string;
  readonly language: string;
  readonly selectedLines: SessionMonacoSelectedLines;
  readonly resolvedTheme: 'light' | 'dark';
  readonly vscodeTheme: import('@/lib/vscode-theme').LodyResolvedVSCodeTheme | null;
  readonly readOnly: boolean;
  readonly onContentChange?: (text: string) => void;
  readonly onSelectionChange?: (state: {
    readonly anchorOffset: number;
    readonly headOffset: number;
    readonly isEmpty: boolean;
  }) => void;
  readonly onGoToDefinition?: (position: {
    readonly line: number;
    readonly character: number;
  }) => void;
  readonly onFindReferences?: (position: {
    readonly line: number;
    readonly character: number;
  }) => void;
  readonly externalTextUpdate?: SessionMonacoExternalTextUpdate;
  readonly onExternalTextUpdateApplied?: (result: 'applied' | 'no-op') => void;
  readonly findRequestSeq?: number;
  // Serialized `code-collab://` model URI; kept as a string so this module
  // never needs the `monaco-editor` import.
  readonly modelUri?: string;
};

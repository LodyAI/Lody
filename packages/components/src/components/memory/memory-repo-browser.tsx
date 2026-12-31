import {
  MEMORY_INDEX_FILE,
  MEMORY_SOUL_FILE,
  extractMemoryWikiLinks,
  validateMemoryRelativePath,
  type MachineId,
  type MemoryRepoCommit,
  type MemoryRepoDoc,
  type MemoryRepoEntry,
  type MemoryRepoSearchHit,
} from '@lody/shared';
import { Badge, Button, Input, Spinner, Textarea } from '@lody/ui';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { QueryClientContext } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  History,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { SkillMarkdownFallback } from '@/components/settings/skill-markdown';
import { useMemoryRepoActions } from '@/hooks/use-memory-catalog';
import { useAppCapability } from '@/lib/app-platform';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { MACHINE_RPC_DEFAULT_GC_TIME_MS, machineRpcKeys } from '@/lib/query-client';
import {
  normalizeSessionFileActionPlatform,
  resolveOpenFolderInFileManagerLabel,
  resolveSessionFileActionAvailability,
} from '@/lib/session-file-actions';
import { toast } from '@/lib/toast';

type FileTreeFolder = {
  readonly kind: 'folder';
  readonly name: string;
  readonly path: string;
  readonly children: FileTreeNode[];
};

type FileTreeFile = {
  readonly kind: 'file';
  readonly name: string;
  readonly path: string;
  readonly entry: MemoryRepoEntry;
};

type FileTreeNode = FileTreeFolder | FileTreeFile;

export interface MemoryRepoBrowserProps {
  readonly repo: MemoryRepoDoc;
  readonly machineId: MachineId | null;
  readonly machineOnline?: boolean;
  readonly machineLabel?: string;
  readonly initialPath?: string;
  readonly compact?: boolean;
  readonly active?: boolean;
  readonly onOpenRepoSettings?: () => void;
}

const PINNED_RANK = (filePath: string): number => {
  if (filePath === MEMORY_SOUL_FILE) return 0;
  if (filePath === MEMORY_INDEX_FILE) return 1;
  return 2;
};

function sortFileEntries(entries: readonly MemoryRepoEntry[]): MemoryRepoEntry[] {
  return entries
    .filter((entry) => entry.kind === 'file')
    .slice()
    .sort((left, right) => {
      const rankDiff = PINNED_RANK(left.path) - PINNED_RANK(right.path);
      return rankDiff !== 0 ? rankDiff : left.path.localeCompare(right.path);
    });
}

function buildFileTree(files: readonly MemoryRepoEntry[]): FileTreeNode[] {
  const pinned: FileTreeFile[] = [];
  const rootChildren: FileTreeNode[] = [];
  const foldersByPath = new Map<string, FileTreeFolder>();

  const ensureFolder = (folderPath: string): FileTreeFolder => {
    const existing = foldersByPath.get(folderPath);
    if (existing) return existing;
    const slash = folderPath.lastIndexOf('/');
    const name = slash === -1 ? folderPath : folderPath.slice(slash + 1);
    const folder: FileTreeFolder = { kind: 'folder', name, path: folderPath, children: [] };
    foldersByPath.set(folderPath, folder);
    if (slash === -1) {
      rootChildren.push(folder);
    } else {
      ensureFolder(folderPath.slice(0, slash)).children.push(folder);
    }
    return folder;
  };

  for (const entry of files) {
    if (entry.path === MEMORY_SOUL_FILE || entry.path === MEMORY_INDEX_FILE) {
      pinned.push({ kind: 'file', name: entry.path, path: entry.path, entry });
      continue;
    }
    const slash = entry.path.lastIndexOf('/');
    const fileNode: FileTreeFile = {
      kind: 'file',
      name: slash === -1 ? entry.path : entry.path.slice(slash + 1),
      path: entry.path,
      entry,
    };
    if (slash === -1) {
      rootChildren.push(fileNode);
    } else {
      ensureFolder(entry.path.slice(0, slash)).children.push(fileNode);
    }
  }

  const sortNodes = (nodes: FileTreeNode[]) => {
    nodes.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
    for (const node of nodes) {
      if (node.kind === 'folder') sortNodes(node.children);
    }
  };
  sortNodes(rootChildren);
  return [...pinned, ...rootChildren];
}

function pickInitialFilePath(
  files: readonly MemoryRepoEntry[],
  preferred?: string | null
): string | null {
  if (preferred && files.some((entry) => entry.path === preferred)) {
    return preferred;
  }
  if (files.some((entry) => entry.path === MEMORY_SOUL_FILE)) return MEMORY_SOUL_FILE;
  if (files.some((entry) => entry.path === MEMORY_INDEX_FILE)) return MEMORY_INDEX_FILE;
  return files[0]?.path ?? null;
}

function formatCommitTimestamp(timestamp: string, locale: string): string {
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toLocaleString(locale);
}

const RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;
const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    height: '100%',
    overflow: 'hidden',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  rootCompact: {
    borderRadius: 0,
    boxShadow: 'none',
    backgroundColor: 'transparent',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: colors.secondaryBackground,
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
    minWidth: 0,
  },
  headerIdentity: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flexGrow: 1,
  },
  repoName: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  headerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  badgeIcon: {
    width: '100%',
    height: '100%',
  },
  body: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
  },
  bodyCompact: {
    flexDirection: 'column',
  },
  sidebar: {
    display: 'flex',
    flexDirection: 'column',
    width: '228px',
    flexShrink: 0,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.secondaryBackground,
    boxShadow: `inset -1px 0 0 ${colors.separator}`,
  },
  sidebarCompact: {
    width: '100%',
    maxHeight: '220px',
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  sidebarCompactCollapsed: {
    maxHeight: 'none',
  },
  sidebarToolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
    paddingInline: space[2],
    paddingTop: space[2],
    paddingBottom: space[1],
    flexShrink: 0,
  },
  sidebarToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    margin: 0,
    paddingInline: space[1],
    paddingBlock: '2px',
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.mini,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
  },
  sidebarHeading: {
    margin: 0,
    paddingInline: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  sidebarControls: {
    display: 'flex',
    alignItems: 'center',
    gap: '2px',
    flexShrink: 0,
  },
  searchBox: {
    paddingInline: space[2],
    paddingBottom: space[1.5],
    flexShrink: 0,
  },
  clearButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '18px',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.mini,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.tertiaryLabel,
    cursor: 'pointer',
    outlineStyle: 'none',
  },
  inlineForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingInline: space[2],
    paddingBottom: space[2],
    flexShrink: 0,
  },
  inlineFormActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1],
  },
  tree: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[1.5],
    paddingBottom: space[2],
  },
  treeRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    minWidth: 0,
    minHeight: control.small,
    paddingInlineEnd: space[2],
    paddingBlock: space[1],
    margin: 0,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  treeRowSelected: {
    backgroundColor: {
      default: colors.selectedFill,
      ':hover': colors.selectedFill,
    },
  },
  treeRowIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  treeRowIconPinned: {
    color: colors.accent,
  },
  treeRowLabel: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  searchHitRow: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    width: '100%',
    minWidth: 0,
    paddingInline: space[2],
    paddingBlock: space[1.5],
    margin: 0,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
  },
  searchHitPath: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  searchHitSnippet: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  sidebarNote: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    margin: 0,
    paddingInline: space[2],
    paddingBlock: space[3],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  editorPane: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
  },
  editorHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  editorPathGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    flexGrow: 1,
  },
  editorPath: {
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  renameRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    flexGrow: 1,
  },
  editorActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  modeSwitch: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  modeButton: {
    margin: 0,
    paddingInline: space[2],
    paddingBlock: '2px',
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
  },
  modeButtonActive: {
    backgroundColor: colors.trayRaised,
    color: colors.label,
    boxShadow: shadow.raised,
  },
  statusText: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  wikiBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[1.5],
    backgroundColor: colors.secondaryBackground,
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  wikiChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    maxWidth: '100%',
    margin: 0,
    paddingInline: space[2],
    paddingBlock: '2px',
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.accent} 12%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.accent} 20%)`,
    },
    color: colors.accent,
    fontFamily: MONO,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
  },
  banner: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  bannerWarning: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.warning} 12%)`,
    color: colors.label,
  },
  bannerError: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 10%)`,
    color: colors.destructive,
  },
  bannerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  editorSurface: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    padding: space[3],
    overflow: 'hidden',
  },
  textarea: {
    flexGrow: 1,
    minHeight: '180px',
    height: '100%',
    width: '100%',
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    lineHeight: 1.6,
  },
  preview: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[1],
  },
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    flexGrow: 1,
    minHeight: '180px',
    padding: space[6],
    textAlign: 'center',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  fullWidth: {
    width: '100%',
  },
  historyPanel: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
  },
  historyHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  historyHeaderLeft: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  historyTitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
  },
  historyList: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    padding: space[2],
    gap: space[1],
  },
  historyRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  historyRowBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '160px',
    minWidth: 0,
  },
  historyMessage: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  historyMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  historySha: {
    fontFamily: MONO,
  },
  historyRowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
    marginInlineStart: 'auto',
  },
});

const dynamic = stylex.create({
  indent: (depth: number) => ({
    paddingInlineStart: `${8 + Math.min(depth, 6) * 14}px`,
  }),
});

type CachedMemoryFile = {
  readonly path: string;
  readonly content: string;
  readonly revision: number;
};

/** Markdown repository browser and editor for a single Lody Memory repository. */
export function MemoryRepoBrowser({
  repo,
  machineId,
  machineOnline,
  machineLabel,
  initialPath,
  compact = false,
  active = true,
  onOpenRepoSettings,
}: MemoryRepoBrowserProps) {
  const { t, i18n } = useTranslation();
  const actions = useMemoryRepoActions();
  const queryClient = useContext(QueryClientContext);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtimeWorkspaceId = useAtomValue(activeWorkspaceRuntimeAtom)?.workspaceId ?? null;
  const workspaceId = currentWorkspaceId ?? runtimeWorkspaceId ?? 'local';
  const cloudMemory = useAppCapability('cloudMemory');
  const localMachineId = useAtomValue(localMachineIdAtom);
  const { copyTextToClipboard } = useWindowClipboard();

  const [entries, setEntries] = useState<MemoryRepoEntry[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadedFilePath, setLoadedFilePath] = useState<string | null>(null);
  const [loadedContent, setLoadedContent] = useState('');
  const [draft, setDraft] = useState('');
  const [loadedRevision, setLoadedRevision] = useState<number | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MemoryRepoSearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renamePath, setRenamePath] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [compactTreeOpen, setCompactTreeOpen] = useState(true);
  const [localPath, setLocalPath] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<'file' | 'all'>('all');
  const [historyCommits, setHistoryCommits] = useState<readonly MemoryRepoCommit[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [confirmRevertSha, setConfirmRevertSha] = useState<string | null>(null);
  const [revertingSha, setRevertingSha] = useState<string | null>(null);

  const listGenRef = useRef(0);
  const fileGenRef = useRef(0);
  const searchGenRef = useRef(0);
  const infoGenRef = useRef(0);
  const historyGenRef = useRef(0);
  const selectedPathRef = useRef<string | null>(null);
  const loadedFilePathRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const initialPathRef = useRef(initialPath);
  const lastInitialPathRef = useRef<string | undefined>(undefined);
  const scopeKeyRef = useRef('');

  const isCloud = repo.storage.kind === 'cloud';
  const canUseDirectCloud = isCloud && actions.canUseDirectCloud;
  const offline = canUseDirectCloud ? false : !machineId || machineOnline === false;
  const effectiveMachineId = canUseDirectCloud ? (machineId ?? null) : machineId;
  const cacheMachineKey = canUseDirectCloud ? 'cloud' : (effectiveMachineId ?? 'none');
  const canViewHistory = !offline;
  const dirty = selectedPath !== null && loadedFilePath === selectedPath && draft !== loadedContent;
  selectedPathRef.current = selectedPath;
  loadedFilePathRef.current = loadedFilePath;
  dirtyRef.current = dirty;
  initialPathRef.current = initialPath;

  const repoFilesQueryKeyPrefix = useMemo(
    () =>
      [...machineRpcKeys.machine(workspaceId, cacheMachineKey), 'memory-file', repo.id] as const,
    [cacheMachineKey, repo.id, workspaceId]
  );

  const getFileQueryKey = useCallback(
    (filePath: string) => [...repoFilesQueryKeyPrefix, filePath] as const,
    [repoFilesQueryKeyPrefix]
  );

  const fileEntries = useMemo(() => sortFileEntries(entries), [entries]);
  const treeNodes = useMemo(() => buildFileTree(fileEntries), [fileEntries]);
  const filteredFiles = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return fileEntries;
    return fileEntries.filter((entry) => entry.path.toLowerCase().includes(needle));
  }, [fileEntries, searchQuery]);
  const wikiLinks = useMemo(
    () => (selectedPath && loadedFilePath === selectedPath ? extractMemoryWikiLinks(draft) : []),
    [draft, loadedFilePath, selectedPath]
  );

  const openFile = useCallback(
    async (filePath: string, options?: { readonly ignoreCache?: boolean }) => {
      if (offline || (!canUseDirectCloud && !effectiveMachineId)) return;
      const gen = ++fileGenRef.current;
      const fileQueryKey = getFileQueryKey(filePath);
      const cached =
        !options?.ignoreCache && queryClient
          ? (queryClient.getQueryData<CachedMemoryFile>(fileQueryKey) ?? null)
          : null;

      selectedPathRef.current = filePath;
      setSelectedPath(filePath);
      setSaving(false);
      setError(null);
      setNotice(null);
      setConflict(false);
      setRenaming(false);
      setConfirmingDelete(false);

      const applyLoadedFile = (file: CachedMemoryFile) => {
        loadedFilePathRef.current = file.path;
        dirtyRef.current = false;
        setLoadedFilePath(file.path);
        setLoadedContent(file.content);
        setDraft(file.content);
        setLoadedRevision(file.revision);
      };

      if (cached) {
        applyLoadedFile(cached);
        setFileLoading(false);
      } else {
        setFileLoading(true);
      }

      const fetchFile = async (): Promise<CachedMemoryFile> => {
        const response = await actions.readFile(effectiveMachineId, {
          memoryId: repo.id,
          path: filePath,
        });
        if (!response.ok || !response.file) {
          throw new Error(
            (!response.ok ? response.error : undefined) ||
              t('memoryBrowser.readFailed', 'Could not read file.')
          );
        }
        return {
          path: response.file.path,
          content: response.file.content,
          revision: response.file.revision,
        };
      };

      try {
        const fresh = queryClient
          ? await queryClient.fetchQuery<CachedMemoryFile>({
              queryKey: fileQueryKey,
              staleTime: 0,
              gcTime: MACHINE_RPC_DEFAULT_GC_TIME_MS,
              retry: false,
              queryFn: fetchFile,
            })
          : await fetchFile();
        if (fileGenRef.current !== gen) return;
        setFileLoading(false);
        if (cached) {
          const changedRemotely =
            fresh.revision !== cached.revision || fresh.content !== cached.content;
          if (dirtyRef.current) {
            if (changedRemotely) setConflict(true);
            return;
          }
          if (!changedRemotely) return;
        }
        applyLoadedFile(fresh);
      } catch (readError) {
        if (fileGenRef.current !== gen) return;
        setFileLoading(false);
        if (cached) return;
        setError(
          readError instanceof Error
            ? readError.message
            : t('memoryBrowser.readFailed', 'Could not read file.')
        );
      }
    },
    [
      actions,
      canUseDirectCloud,
      effectiveMachineId,
      getFileQueryKey,
      offline,
      queryClient,
      repo.id,
      t,
    ]
  );

  const loadFiles = useCallback(
    async (options?: {
      readonly preferredPath?: string | null;
      readonly reloadOpen?: boolean;
      readonly forceReloadOpen?: boolean;
    }) => {
      if (offline || (!canUseDirectCloud && !effectiveMachineId)) return;
      const gen = ++listGenRef.current;
      setListLoading(true);
      setError(null);
      try {
        const response = await actions.listFiles(effectiveMachineId, { memoryId: repo.id });
        if (listGenRef.current !== gen) return;
        setListLoading(false);
        if (!response.ok) {
          setError(response.error || t('memoryBrowser.listFailed', 'Could not load files.'));
          return;
        }
        const sorted = sortFileEntries(response.entries ?? []);
        setEntries(sorted);
        const currentSelected = selectedPathRef.current;
        const nextSelected =
          options?.preferredPath !== undefined
            ? pickInitialFilePath(sorted, options.preferredPath)
            : currentSelected && sorted.some((entry) => entry.path === currentSelected)
              ? currentSelected
              : pickInitialFilePath(sorted, initialPathRef.current);

        if (!nextSelected) {
          fileGenRef.current += 1;
          selectedPathRef.current = null;
          loadedFilePathRef.current = null;
          setSelectedPath(null);
          setLoadedFilePath(null);
          setLoadedContent('');
          setDraft('');
          setLoadedRevision(null);
          setFileLoading(false);
          setConflict(false);
          return;
        }
        if (
          nextSelected !== loadedFilePathRef.current ||
          options?.forceReloadOpen ||
          (options?.reloadOpen && !dirtyRef.current)
        ) {
          void openFile(nextSelected, { ignoreCache: Boolean(options?.forceReloadOpen) });
        } else if (nextSelected !== currentSelected) {
          setSelectedPath(nextSelected);
        }
      } catch (listError) {
        if (listGenRef.current !== gen) return;
        setListLoading(false);
        setError(
          listError instanceof Error
            ? listError.message
            : t('memoryBrowser.listFailed', 'Could not load files.')
        );
      }
    },
    [actions, canUseDirectCloud, effectiveMachineId, offline, openFile, repo.id, t]
  );

  useEffect(() => {
    const scopeKey = `${repo.id}:${effectiveMachineId ?? ''}:${canUseDirectCloud ? 'cloud' : 'rpc'}`;
    if (scopeKeyRef.current !== scopeKey) {
      scopeKeyRef.current = scopeKey;
      lastInitialPathRef.current = initialPathRef.current;
      listGenRef.current += 1;
      fileGenRef.current += 1;
      searchGenRef.current += 1;
      selectedPathRef.current = null;
      loadedFilePathRef.current = null;
      setEntries([]);
      setListLoading(false);
      setSelectedPath(null);
      setLoadedFilePath(null);
      setLoadedContent('');
      setDraft('');
      setLoadedRevision(null);
      setFileLoading(false);
      setSaving(false);
      setConflict(false);
      setError(null);
      setNotice(null);
      setSearchQuery('');
      setSearchHits(null);
      setSearching(false);
      setCreating(false);
      setCreatingBusy(false);
      setNewFilePath('');
      setRenaming(false);
      setRenameBusy(false);
      setRenamePath('');
      setConfirmingDelete(false);
      setDeleteBusy(false);
      setCollapsedDirs(new Set());
      historyGenRef.current += 1;
      setHistoryOpen(false);
      setHistoryScope('all');
      setHistoryCommits([]);
      setHistoryLoading(false);
      setHistoryError(null);
      setConfirmRevertSha(null);
      setRevertingSha(null);
    }
    if (!active || offline) {
      listGenRef.current += 1;
      fileGenRef.current += 1;
      searchGenRef.current += 1;
      return;
    }
    void loadFiles();
  }, [active, canUseDirectCloud, effectiveMachineId, loadFiles, offline, repo.id]);

  useEffect(() => {
    if (!active || offline || !initialPath || lastInitialPathRef.current === initialPath) return;
    lastInitialPathRef.current = initialPath;
    if (fileEntries.some((entry) => entry.path === initialPath)) {
      void openFile(initialPath);
    }
  }, [active, fileEntries, initialPath, offline, openFile]);

  useEffect(() => {
    const gen = ++infoGenRef.current;
    setLocalPath(null);
    if (!active || isCloud || offline || !machineId) {
      return undefined;
    }
    void actions
      .getRepoInfo(machineId, { memoryId: repo.id })
      .then((response) => {
        if (infoGenRef.current !== gen) return;
        setLocalPath(response.ok && response.localPath ? response.localPath : null);
      })
      .catch(() => {
        if (infoGenRef.current === gen) setLocalPath(null);
      });
    return () => {
      infoGenRef.current += 1;
    };
  }, [actions, active, isCloud, machineId, offline, repo.id]);

  const effectiveHistoryScope: 'file' | 'all' =
    historyScope === 'file' && selectedPath ? 'file' : 'all';
  const historyTargetPath = effectiveHistoryScope === 'file' ? selectedPath : null;

  const loadHistory = useCallback(async () => {
    if (!canViewHistory || (!canUseDirectCloud && !effectiveMachineId)) return;
    const gen = ++historyGenRef.current;
    setHistoryLoading(true);
    setHistoryError(null);
    setConfirmRevertSha(null);
    try {
      const response = await actions.listHistory(effectiveMachineId, {
        memoryId: repo.id,
        ...(historyTargetPath ? { path: historyTargetPath } : {}),
        limit: 30,
      });
      if (historyGenRef.current !== gen) return;
      setHistoryLoading(false);
      if (!response.ok) {
        setHistoryCommits([]);
        setHistoryError(
          response.error || t('memoryBrowser.historyLoadFailed', 'Could not load history.')
        );
        return;
      }
      setHistoryCommits(response.commits ?? []);
    } catch (loadError) {
      if (historyGenRef.current !== gen) return;
      setHistoryLoading(false);
      setHistoryCommits([]);
      setHistoryError(
        loadError instanceof Error
          ? loadError.message
          : t('memoryBrowser.historyLoadFailed', 'Could not load history.')
      );
    }
  }, [
    actions,
    canUseDirectCloud,
    canViewHistory,
    effectiveMachineId,
    historyTargetPath,
    repo.id,
    t,
  ]);

  useEffect(() => {
    if (!active || !canViewHistory || !historyOpen) {
      historyGenRef.current += 1;
      return;
    }
    void loadHistory();
  }, [active, canViewHistory, historyOpen, loadHistory]);

  const isElectron = isElectronRenderer();
  const fileActionPlatform = normalizeSessionFileActionPlatform(
    typeof window === 'undefined' ? undefined : window.__LODY_PLATFORM__?.os
  );
  const openFolderLabel = resolveOpenFolderInFileManagerLabel(fileActionPlatform, t);
  const { localHost: canOpenLocalFolder } = resolveSessionFileActionAvailability({
    isElectronRenderer: isElectron,
    isLocalMachine: Boolean(localMachineId && machineId === localMachineId),
    hasHostPath: Boolean(localPath),
    hasFileProvider: false,
  });

  const handleCopyPath = useCallback(async () => {
    if (!localPath) return;
    try {
      await copyTextToClipboard(localPath);
      toast.success(t('memoryBrowser.pathCopied', 'Path copied'));
    } catch {
      toast.error(t('sessions.pathCopyFailed', 'Failed to copy path'));
    }
  }, [copyTextToClipboard, localPath, t]);

  const handleOpenLocalFolder = useCallback(async () => {
    if (!localPath || !canOpenLocalFolder) return;
    const services = getIpcServices();
    if (!services) {
      toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
      return;
    }
    try {
      const result = await services.app.openLocalPath(localPath);
      if (!result.opened) {
        toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
      }
    } catch {
      toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
    }
  }, [canOpenLocalFolder, localPath, t]);

  const handleRevertCommit = useCallback(
    async (sha: string) => {
      if (!canViewHistory || (!canUseDirectCloud && !effectiveMachineId) || revertingSha) return;
      const scope = scopeKeyRef.current;
      const targetPath = historyTargetPath;
      setRevertingSha(sha);
      setHistoryError(null);
      try {
        const response = await actions.revertCommit(effectiveMachineId, {
          memoryId: repo.id,
          sha,
          ...(targetPath ? { path: targetPath } : {}),
        });
        if (scopeKeyRef.current !== scope) return;
        setRevertingSha(null);
        if (!response.ok) {
          setHistoryError(
            response.error || t('memoryBrowser.revertFailed', 'Could not restore snapshot.')
          );
          return;
        }
        setConfirmRevertSha(null);
        setHistoryOpen(false);
        setConflict(false);
        setError(null);
        setNotice(null);
        dirtyRef.current = false;
        if (targetPath) {
          queryClient?.removeQueries({ queryKey: getFileQueryKey(targetPath), exact: true });
        } else {
          queryClient?.removeQueries({
            queryKey: repoFilesQueryKeyPrefix,
          });
        }
        toast.success(
          targetPath
            ? t('memoryBrowser.revertFileSuccess', 'Restored {{path}}', { path: targetPath })
            : t('memoryBrowser.revertSuccess', 'Restored snapshot')
        );
        void loadFiles({ reloadOpen: true, forceReloadOpen: true });
      } catch (revertError) {
        if (scopeKeyRef.current !== scope) return;
        setRevertingSha(null);
        setHistoryError(
          revertError instanceof Error
            ? revertError.message
            : t('memoryBrowser.revertFailed', 'Could not restore snapshot.')
        );
      }
    },
    [
      actions,
      canUseDirectCloud,
      canViewHistory,
      effectiveMachineId,
      getFileQueryKey,
      historyTargetPath,
      loadFiles,
      queryClient,
      repo.id,
      repoFilesQueryKeyPrefix,
      revertingSha,
      t,
    ]
  );

  const handleSave = useCallback(
    async (overwrite = false) => {
      if (offline || (!canUseDirectCloud && !effectiveMachineId) || !selectedPath || saving) return;
      if (!overwrite && !dirty) return;
      const scope = scopeKeyRef.current;
      const gen = ++fileGenRef.current;
      const fileQueryKey = getFileQueryKey(selectedPath);
      void queryClient?.cancelQueries({ queryKey: fileQueryKey, exact: true });
      const contentToSave = draft;
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const response = await actions.writeFile(effectiveMachineId, {
          memoryId: repo.id,
          path: selectedPath,
          content: contentToSave,
          mode: 'replace',
          ...(!overwrite && loadedRevision !== null ? { expectedRevision: loadedRevision } : {}),
        });
        const nextRevision = response.ok
          ? (response.writeResult?.revision ?? response.revision ?? loadedRevision)
          : null;
        if (response.ok && nextRevision !== null && scopeKeyRef.current === scope) {
          queryClient?.setQueryData<CachedMemoryFile>(fileQueryKey, {
            path: selectedPath,
            content: contentToSave,
            revision: nextRevision,
          });
        }
        if (fileGenRef.current !== gen) return;
        setSaving(false);
        if (!response.ok) {
          if (response.errorCode === 'conflict') {
            setConflict(true);
            return;
          }
          setError(response.error || t('memoryBrowser.saveFailed', 'Could not save file.'));
          return;
        }
        setConflict(false);
        setLoadedContent(contentToSave);
        setLoadedRevision(nextRevision);
        setNotice(t('memoryBrowser.saved', 'Saved'));
      } catch (saveError) {
        if (fileGenRef.current !== gen) return;
        setSaving(false);
        setError(
          saveError instanceof Error
            ? saveError.message
            : t('memoryBrowser.saveFailed', 'Could not save file.')
        );
      }
    },
    [
      actions,
      canUseDirectCloud,
      dirty,
      draft,
      effectiveMachineId,
      getFileQueryKey,
      loadedRevision,
      offline,
      queryClient,
      repo.id,
      saving,
      selectedPath,
      t,
    ]
  );

  const handleCreateFile = useCallback(async () => {
    if (offline || (!canUseDirectCloud && !effectiveMachineId) || creatingBusy) return;
    const validated = validateMemoryRelativePath(newFilePath.trim());
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const scope = scopeKeyRef.current;
    setCreatingBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await actions.writeFile(effectiveMachineId, {
        memoryId: repo.id,
        path: validated.path,
        content: '',
        mode: 'create',
      });
      if (scopeKeyRef.current !== scope) return;
      setCreatingBusy(false);
      if (!response.ok) {
        setError(response.error || t('memoryBrowser.createFailed', 'Could not create file.'));
        return;
      }
      fileGenRef.current += 1;
      selectedPathRef.current = validated.path;
      loadedFilePathRef.current = validated.path;
      setSelectedPath(validated.path);
      setLoadedFilePath(validated.path);
      setLoadedContent('');
      setDraft('');
      const createdRevision = response.writeResult?.revision ?? response.revision ?? 0;
      setLoadedRevision(createdRevision);
      queryClient?.setQueryData<CachedMemoryFile>(getFileQueryKey(validated.path), {
        path: validated.path,
        content: '',
        revision: createdRevision,
      });
      setFileLoading(false);
      setConflict(false);
      setMode('edit');
      setCreating(false);
      setNewFilePath('');
      void loadFiles({ preferredPath: validated.path });
    } catch (createError) {
      if (scopeKeyRef.current !== scope) return;
      setCreatingBusy(false);
      setError(
        createError instanceof Error
          ? createError.message
          : t('memoryBrowser.createFailed', 'Could not create file.')
      );
    }
  }, [
    actions,
    canUseDirectCloud,
    creatingBusy,
    effectiveMachineId,
    getFileQueryKey,
    loadFiles,
    newFilePath,
    offline,
    queryClient,
    repo.id,
    t,
  ]);

  const handleRenameFile = useCallback(async () => {
    if (
      offline ||
      (!canUseDirectCloud && !effectiveMachineId) ||
      !selectedPath ||
      selectedPath === MEMORY_INDEX_FILE ||
      renameBusy
    )
      return;
    const validated = validateMemoryRelativePath(renamePath.trim());
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    if (validated.path === selectedPath) {
      setRenaming(false);
      return;
    }
    const scope = scopeKeyRef.current;
    const sourcePath = selectedPath;
    setRenameBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await actions.moveFile(effectiveMachineId, {
        memoryId: repo.id,
        fromPath: sourcePath,
        toPath: validated.path,
        ...(loadedRevision !== null ? { expectedRevision: loadedRevision } : {}),
      });
      if (scopeKeyRef.current !== scope) return;
      setRenameBusy(false);
      if (!response.ok) {
        setError(response.error || t('memoryBrowser.renameFailed', 'Could not rename file.'));
        return;
      }
      setRenaming(false);
      setRenamePath('');
      queryClient?.removeQueries({ queryKey: getFileQueryKey(sourcePath), exact: true });
      if (selectedPathRef.current === sourcePath) {
        fileGenRef.current += 1;
        selectedPathRef.current = validated.path;
        loadedFilePathRef.current = validated.path;
        setSelectedPath(validated.path);
        setLoadedFilePath(validated.path);
        const nextRevision = response.writeResult?.revision ?? response.revision;
        if (nextRevision !== undefined) {
          setLoadedRevision(nextRevision);
          queryClient?.setQueryData<CachedMemoryFile>(getFileQueryKey(validated.path), {
            path: validated.path,
            content: loadedContent,
            revision: nextRevision,
          });
        }
        void loadFiles({ preferredPath: validated.path });
      } else {
        void loadFiles();
      }
    } catch (renameError) {
      if (scopeKeyRef.current !== scope) return;
      setRenameBusy(false);
      setError(
        renameError instanceof Error
          ? renameError.message
          : t('memoryBrowser.renameFailed', 'Could not rename file.')
      );
    }
  }, [
    actions,
    canUseDirectCloud,
    effectiveMachineId,
    getFileQueryKey,
    loadFiles,
    loadedContent,
    loadedRevision,
    offline,
    queryClient,
    renameBusy,
    renamePath,
    repo.id,
    selectedPath,
    t,
  ]);

  const handleDeleteFile = useCallback(async () => {
    if (
      offline ||
      (!canUseDirectCloud && !effectiveMachineId) ||
      !selectedPath ||
      selectedPath === MEMORY_INDEX_FILE ||
      deleteBusy
    )
      return;
    const scope = scopeKeyRef.current;
    const targetPath = selectedPath;
    setDeleteBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await actions.deleteFile(effectiveMachineId, {
        memoryId: repo.id,
        path: targetPath,
        ...(loadedRevision !== null ? { expectedRevision: loadedRevision } : {}),
      });
      if (scopeKeyRef.current !== scope) return;
      setDeleteBusy(false);
      if (!response.ok) {
        if (response.errorCode === 'conflict') {
          setConflict(true);
          setConfirmingDelete(false);
          return;
        }
        setError(response.error || t('memoryBrowser.deleteFailed', 'Could not delete file.'));
        return;
      }
      setConfirmingDelete(false);
      queryClient?.removeQueries({ queryKey: getFileQueryKey(targetPath), exact: true });
      if (selectedPathRef.current === targetPath) {
        selectedPathRef.current = null;
        loadedFilePathRef.current = null;
        void loadFiles({ preferredPath: null });
      } else {
        void loadFiles();
      }
    } catch (deleteError) {
      if (scopeKeyRef.current !== scope) return;
      setDeleteBusy(false);
      setError(
        deleteError instanceof Error
          ? deleteError.message
          : t('memoryBrowser.deleteFailed', 'Could not delete file.')
      );
    }
  }, [
    actions,
    canUseDirectCloud,
    deleteBusy,
    effectiveMachineId,
    getFileQueryKey,
    loadFiles,
    loadedRevision,
    offline,
    queryClient,
    repo.id,
    selectedPath,
    t,
  ]);

  const handleSearchSubmit = useCallback(async () => {
    const query = searchQuery.trim();
    if (offline || (!canUseDirectCloud && !effectiveMachineId) || !query) return;
    const gen = ++searchGenRef.current;
    setSearching(true);
    setSearchHits([]);
    setError(null);
    try {
      const response = await actions.search(effectiveMachineId, { memoryId: repo.id, query });
      if (searchGenRef.current !== gen) return;
      setSearching(false);
      if (!response.ok) {
        setSearchHits(null);
        setError(response.error || t('memoryBrowser.searchFailed', 'Could not search memory.'));
        return;
      }
      setSearchHits(response.hits ?? []);
    } catch (searchError) {
      if (searchGenRef.current !== gen) return;
      setSearching(false);
      setSearchHits(null);
      setError(
        searchError instanceof Error
          ? searchError.message
          : t('memoryBrowser.searchFailed', 'Could not search memory.')
      );
    }
  }, [actions, canUseDirectCloud, effectiveMachineId, offline, repo.id, searchQuery, t]);

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void handleSave(false);
    }
  };

  const handleWikiLinkClick = (target: string) => {
    const exact = fileEntries.find((entry) => entry.path === target);
    const withExtension = exact ?? fileEntries.find((entry) => entry.path === `${target}.md`);
    if (withExtension) {
      void openFile(withExtension.path);
      return;
    }
    setNotice(t('memoryBrowser.wikilinkMissing', 'File not found: {{target}}', { target }));
  };

  const toggleDirectory = (dirPath: string) => {
    setCollapsedDirs((previous) => {
      const next = new Set(previous);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  };

  const renderFileIcon = (filePath: string) => {
    if (filePath === MEMORY_SOUL_FILE) {
      return (
        <span {...stylex.props(styles.treeRowIcon, styles.treeRowIconPinned)}>
          <Sparkles size={13} />
        </span>
      );
    }
    if (filePath === MEMORY_INDEX_FILE) {
      return (
        <span {...stylex.props(styles.treeRowIcon, styles.treeRowIconPinned)}>
          <BookOpen size={13} />
        </span>
      );
    }
    return (
      <span {...stylex.props(styles.treeRowIcon)}>
        <FileText size={13} />
      </span>
    );
  };

  const renderTreeNodes = (nodes: readonly FileTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const collapsed = collapsedDirs.has(node.path);
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={() => toggleDirectory(node.path)}
              {...stylex.props(styles.treeRow, dynamic.indent(depth))}
            >
              <span {...stylex.props(styles.treeRowIcon)}>
                {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              </span>
              <span {...stylex.props(styles.treeRowIcon)}>
                {collapsed ? <Folder size={13} /> : <FolderOpen size={13} />}
              </span>
              <span {...stylex.props(styles.treeRowLabel)}>{node.name}</span>
            </button>
            {collapsed ? null : renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }
      const selected = selectedPath === node.path;
      return (
        <button
          key={node.path}
          type="button"
          data-memory-file={node.path}
          aria-current={selected ? 'true' : undefined}
          title={node.path}
          onClick={() => void openFile(node.path)}
          {...stylex.props(
            styles.treeRow,
            selected && styles.treeRowSelected,
            dynamic.indent(depth)
          )}
        >
          {renderFileIcon(node.path)}
          <span {...stylex.props(styles.treeRowLabel)}>{node.name}</span>
        </button>
      );
    });

  const canMutateSelected = selectedPath !== null && selectedPath !== MEMORY_INDEX_FILE;
  const trimmedSearch = searchQuery.trim();
  const showTreeBody = !compact || compactTreeOpen;
  const copyPathLabel = t('sessions.copyPath', 'Copy path');
  const historyLabel = t('memoryBrowser.history', 'History');
  const dateLocale = toIntlLocaleOrEn(i18n.language);

  return (
    <div data-memory-browser="" {...stylex.props(styles.root, compact && styles.rootCompact)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerIdentity)}>
          <h3 {...stylex.props(styles.repoName)} title={repo.name}>
            {repo.name}
          </h3>
          {cloudMemory || isCloud ? (
            <Badge
              icon={
                isCloud ? (
                  <Cloud {...stylex.props(styles.badgeIcon)} />
                ) : (
                  <HardDrive {...stylex.props(styles.badgeIcon)} />
                )
              }
            >
              {isCloud
                ? t('memoryBrowser.storageCloud', 'Cloud')
                : t('memoryBrowser.storageLocal', 'Local')}
            </Badge>
          ) : null}
        </div>
        <div {...stylex.props(styles.headerActions)}>
          {localPath ? (
            <>
              <Button
                type="button"
                size="mini"
                variant="ghost"
                icon
                data-memory-copy-path=""
                aria-label={copyPathLabel}
                title={copyPathLabel}
                onClick={() => void handleCopyPath()}
              >
                <Copy size={13} />
              </Button>
              {canOpenLocalFolder ? (
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  data-memory-open-folder=""
                  aria-label={openFolderLabel}
                  title={openFolderLabel}
                  onClick={() => void handleOpenLocalFolder()}
                >
                  <FolderOpen size={13} />
                </Button>
              ) : null}
            </>
          ) : null}
          {canViewHistory ? (
            <Button
              type="button"
              size="mini"
              variant={historyOpen ? 'secondary' : 'ghost'}
              icon
              data-memory-history-toggle=""
              aria-pressed={historyOpen}
              aria-label={historyLabel}
              title={historyLabel}
              onClick={() => {
                setHistoryOpen((open) => {
                  if (open) {
                    setConfirmRevertSha(null);
                    setHistoryError(null);
                  }
                  return !open;
                });
              }}
            >
              <History size={13} />
            </Button>
          ) : null}
          {onOpenRepoSettings ? (
            <Button
              type="button"
              size="mini"
              variant="ghost"
              icon
              aria-label={t('memoryBrowser.repoSettings', 'Repository settings')}
              onClick={onOpenRepoSettings}
            >
              <Settings size={14} />
            </Button>
          ) : null}
        </div>
      </div>

      {offline ? (
        <div data-memory-offline="" {...stylex.props(styles.emptyState)}>
          <p>
            {machineLabel
              ? t(
                  'memoryBrowser.offlineNamed',
                  '{{machine}} is offline. Bring it online to browse and edit this memory.',
                  { machine: machineLabel }
                )
              : t(
                  'memoryBrowser.offline',
                  'Host machine is offline. Bring it online to browse and edit this memory.'
                )}
          </p>
        </div>
      ) : (
        <div {...stylex.props(styles.body, compact && styles.bodyCompact)}>
          <aside
            {...stylex.props(
              styles.sidebar,
              compact && styles.sidebarCompact,
              compact && !compactTreeOpen && styles.sidebarCompactCollapsed
            )}
          >
            <div {...stylex.props(styles.sidebarToolbar)}>
              {compact ? (
                <button
                  type="button"
                  aria-expanded={compactTreeOpen}
                  aria-label={t('memoryBrowser.toggleFiles', 'Toggle file list')}
                  onClick={() => setCompactTreeOpen((open) => !open)}
                  {...stylex.props(styles.sidebarToggle)}
                >
                  {compactTreeOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>
                    {t('memoryBrowser.filesCount', 'Files ({{count}})', {
                      count: fileEntries.length,
                    })}
                  </span>
                </button>
              ) : (
                <span {...stylex.props(styles.sidebarHeading)}>
                  {t('memoryBrowser.filesHeading', 'Files')}
                </span>
              )}
              <div {...stylex.props(styles.sidebarControls)}>
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  disabled={listLoading}
                  aria-label={t('common.refresh', 'Refresh')}
                  onClick={() => void loadFiles({ reloadOpen: true })}
                >
                  <RefreshCw size={13} />
                </Button>
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  data-memory-new-file=""
                  aria-label={t('memoryBrowser.newFile', 'New file')}
                  onClick={() => {
                    if (compact) setCompactTreeOpen(true);
                    setCreating(true);
                    setNewFilePath('');
                    setError(null);
                  }}
                >
                  <Plus size={14} />
                </Button>
              </div>
            </div>

            {showTreeBody ? (
              <>
                <div {...stylex.props(styles.searchBox)}>
                  <Input
                    size="small"
                    data-memory-search-input=""
                    xstyle={styles.fullWidth}
                    leading={<Search size={13} />}
                    trailing={
                      searchQuery ? (
                        <button
                          type="button"
                          aria-label={t('memoryBrowser.clearSearch', 'Clear search')}
                          onClick={() => {
                            searchGenRef.current += 1;
                            setSearchQuery('');
                            setSearchHits(null);
                            setSearching(false);
                          }}
                          {...stylex.props(styles.clearButton)}
                        >
                          <X size={12} />
                        </button>
                      ) : undefined
                    }
                    value={searchQuery}
                    placeholder={t('memoryBrowser.searchPlaceholder', 'Search files…')}
                    aria-label={t('memoryBrowser.searchPlaceholder', 'Search files…')}
                    onChange={(event) => {
                      const next = event.target.value;
                      searchGenRef.current += 1;
                      setSearchQuery(next);
                      setSearchHits(null);
                      setSearching(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void handleSearchSubmit();
                      }
                    }}
                  />
                </div>

                {creating ? (
                  <div {...stylex.props(styles.inlineForm)}>
                    <Input
                      size="small"
                      autoFocus
                      data-memory-new-file-input=""
                      xstyle={styles.fullWidth}
                      value={newFilePath}
                      disabled={creatingBusy}
                      placeholder={t('memoryBrowser.newFilePlaceholder', 'notes/topic.md')}
                      aria-label={t('memoryBrowser.newFile', 'New file')}
                      onChange={(event) => setNewFilePath(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleCreateFile();
                        } else if (event.key === 'Escape') {
                          setCreating(false);
                          setNewFilePath('');
                        }
                      }}
                    />
                    <div {...stylex.props(styles.inlineFormActions)}>
                      <Button
                        type="button"
                        size="mini"
                        variant="ghost"
                        disabled={creatingBusy}
                        onClick={() => {
                          setCreating(false);
                          setNewFilePath('');
                        }}
                      >
                        {t('common.cancel', 'Cancel')}
                      </Button>
                      <Button
                        type="button"
                        size="mini"
                        variant="primary"
                        data-memory-new-file-submit=""
                        disabled={creatingBusy || !newFilePath.trim()}
                        onClick={() => void handleCreateFile()}
                      >
                        {t('common.create', 'Create')}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div data-memory-file-tree="" {...stylex.props(styles.tree)}>
                  {listLoading && fileEntries.length === 0 ? (
                    <div {...stylex.props(styles.sidebarNote)}>
                      <Spinner size="small" />
                      <span>{t('common.loading', 'Loading...')}</span>
                    </div>
                  ) : searchHits !== null ? (
                    searching ? (
                      <div {...stylex.props(styles.sidebarNote)}>
                        <Spinner size="small" />
                        <span>{t('common.loading', 'Loading...')}</span>
                      </div>
                    ) : searchHits.length === 0 ? (
                      <p {...stylex.props(styles.sidebarNote)}>
                        {t('memoryBrowser.noSearchResults', 'No matching results.')}
                      </p>
                    ) : (
                      searchHits.map((hit, index) => (
                        <button
                          key={`${hit.path}:${hit.line ?? index}`}
                          type="button"
                          onClick={() => void openFile(hit.path)}
                          {...stylex.props(styles.searchHitRow)}
                        >
                          <span {...stylex.props(styles.searchHitPath)}>
                            {hit.line !== undefined ? `${hit.path}:${hit.line}` : hit.path}
                          </span>
                          <span {...stylex.props(styles.searchHitSnippet)}>{hit.snippet}</span>
                        </button>
                      ))
                    )
                  ) : trimmedSearch ? (
                    filteredFiles.length === 0 ? (
                      <p {...stylex.props(styles.sidebarNote)}>
                        {t('memoryBrowser.noMatchingFiles', 'No matching files.')}
                      </p>
                    ) : (
                      filteredFiles.map((entry) => {
                        const selected = selectedPath === entry.path;
                        return (
                          <button
                            key={entry.path}
                            type="button"
                            data-memory-file={entry.path}
                            aria-current={selected ? 'true' : undefined}
                            title={entry.path}
                            onClick={() => void openFile(entry.path)}
                            {...stylex.props(
                              styles.treeRow,
                              selected && styles.treeRowSelected,
                              dynamic.indent(0)
                            )}
                          >
                            {renderFileIcon(entry.path)}
                            <span {...stylex.props(styles.treeRowLabel)}>{entry.path}</span>
                          </button>
                        );
                      })
                    )
                  ) : treeNodes.length === 0 ? (
                    <p {...stylex.props(styles.sidebarNote)}>
                      {t('memoryBrowser.emptyRepo', 'No files yet.')}
                    </p>
                  ) : (
                    renderTreeNodes(treeNodes, 0)
                  )}
                </div>
              </>
            ) : null}
          </aside>

          <section {...stylex.props(styles.editorPane)}>
            {error ? (
              <div
                role="alert"
                data-memory-error=""
                {...stylex.props(styles.banner, styles.bannerError)}
              >
                <span>{error}</span>
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  aria-label={t('common.close', 'Close')}
                  onClick={() => setError(null)}
                >
                  <X size={13} />
                </Button>
              </div>
            ) : null}

            {historyOpen && canViewHistory ? (
              <div data-memory-history-panel="" {...stylex.props(styles.historyPanel)}>
                <div {...stylex.props(styles.historyHeader)}>
                  <div {...stylex.props(styles.historyHeaderLeft)}>
                    <span {...stylex.props(styles.historyTitle)}>{historyLabel}</span>
                    {selectedPath ? (
                      <div role="tablist" {...stylex.props(styles.modeSwitch)}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={effectiveHistoryScope === 'file'}
                          onClick={() => {
                            setHistoryScope('file');
                            setConfirmRevertSha(null);
                            setHistoryError(null);
                          }}
                          {...stylex.props(
                            styles.modeButton,
                            effectiveHistoryScope === 'file' && styles.modeButtonActive
                          )}
                        >
                          {t('memoryBrowser.historyScopeFile', 'This file')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={effectiveHistoryScope === 'all'}
                          onClick={() => {
                            setHistoryScope('all');
                            setConfirmRevertSha(null);
                            setHistoryError(null);
                          }}
                          {...stylex.props(
                            styles.modeButton,
                            effectiveHistoryScope === 'all' && styles.modeButtonActive
                          )}
                        >
                          {t('memoryBrowser.historyScopeAll', 'All changes')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <div {...stylex.props(styles.editorActions)}>
                    <Button
                      type="button"
                      size="mini"
                      variant="ghost"
                      icon
                      disabled={historyLoading || Boolean(revertingSha)}
                      aria-label={t('common.refresh', 'Refresh')}
                      onClick={() => void loadHistory()}
                    >
                      <RefreshCw size={13} />
                    </Button>
                    <Button
                      type="button"
                      size="mini"
                      variant="ghost"
                      icon
                      disabled={Boolean(revertingSha)}
                      aria-label={t('common.close', 'Close')}
                      onClick={() => {
                        setHistoryOpen(false);
                        setConfirmRevertSha(null);
                        setHistoryError(null);
                      }}
                    >
                      <X size={13} />
                    </Button>
                  </div>
                </div>
                {historyError ? (
                  <div role="alert" {...stylex.props(styles.banner, styles.bannerError)}>
                    <span>{historyError}</span>
                    <Button
                      type="button"
                      size="mini"
                      variant="ghost"
                      icon
                      aria-label={t('common.close', 'Close')}
                      onClick={() => setHistoryError(null)}
                    >
                      <X size={13} />
                    </Button>
                  </div>
                ) : null}
                <div {...stylex.props(styles.historyList)}>
                  {historyLoading && historyCommits.length === 0 ? (
                    <div {...stylex.props(styles.emptyState)}>
                      <Spinner size="small" />
                      <span>{t('common.loading', 'Loading...')}</span>
                    </div>
                  ) : historyCommits.length === 0 ? (
                    <div {...stylex.props(styles.emptyState)}>
                      <p>{t('memoryBrowser.historyEmpty', 'No commits yet.')}</p>
                    </div>
                  ) : (
                    historyCommits.map((commit) => {
                      const confirming = confirmRevertSha === commit.sha;
                      const reverting = revertingSha === commit.sha;
                      return (
                        <div
                          key={commit.sha}
                          data-memory-commit={commit.sha}
                          {...stylex.props(styles.historyRow)}
                        >
                          <div {...stylex.props(styles.historyRowBody)}>
                            <span {...stylex.props(styles.historyMessage)}>{commit.message}</span>
                            <span {...stylex.props(styles.historyMeta)}>
                              <span {...stylex.props(styles.historySha)}>{commit.shortSha}</span>
                              <span>·</span>
                              <span>{formatCommitTimestamp(commit.timestamp, dateLocale)}</span>
                            </span>
                          </div>
                          <div {...stylex.props(styles.historyRowActions)}>
                            {confirming ? (
                              <>
                                <Button
                                  type="button"
                                  size="mini"
                                  variant="destructive"
                                  data-memory-revert-confirm=""
                                  disabled={Boolean(revertingSha)}
                                  onClick={() => void handleRevertCommit(commit.sha)}
                                >
                                  {reverting ? <Spinner size="small" label={null} /> : null}
                                  {t('memoryBrowser.confirmRestore', 'Confirm restore')}
                                </Button>
                                <Button
                                  type="button"
                                  size="mini"
                                  variant="ghost"
                                  disabled={Boolean(revertingSha)}
                                  onClick={() => setConfirmRevertSha(null)}
                                >
                                  {t('common.cancel', 'Cancel')}
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                size="mini"
                                variant="ghost"
                                data-memory-revert={commit.sha}
                                disabled={Boolean(revertingSha)}
                                onClick={() => {
                                  setConfirmRevertSha(commit.sha);
                                  setHistoryError(null);
                                }}
                              >
                                <RotateCcw size={12} />
                                {t('memoryBrowser.restore', 'Restore')}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : selectedPath ? (
              <>
                <div {...stylex.props(styles.editorHeader)}>
                  <div {...stylex.props(styles.editorPathGroup)}>
                    {renaming ? (
                      <div {...stylex.props(styles.renameRow)}>
                        <Input
                          size="small"
                          autoFocus
                          xstyle={styles.fullWidth}
                          value={renamePath}
                          disabled={renameBusy}
                          placeholder={t('memoryBrowser.renamePlaceholder', 'New file path')}
                          aria-label={t('memoryBrowser.rename', 'Rename')}
                          onChange={(event) => setRenamePath(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void handleRenameFile();
                            } else if (event.key === 'Escape') {
                              setRenaming(false);
                              setRenamePath('');
                            }
                          }}
                        />
                        <Button
                          type="button"
                          size="mini"
                          variant="primary"
                          disabled={renameBusy || !renamePath.trim()}
                          onClick={() => void handleRenameFile()}
                        >
                          {t('common.save', 'Save')}
                        </Button>
                        <Button
                          type="button"
                          size="mini"
                          variant="ghost"
                          disabled={renameBusy}
                          onClick={() => {
                            setRenaming(false);
                            setRenamePath('');
                          }}
                        >
                          {t('common.cancel', 'Cancel')}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <span {...stylex.props(styles.editorPath)} title={selectedPath}>
                          {selectedPath}
                        </span>
                        {dirty ? (
                          <Badge tone="warning">{t('memoryBrowser.unsaved', 'Unsaved')}</Badge>
                        ) : null}
                        {notice ? (
                          <span role="status" {...stylex.props(styles.statusText)}>
                            {notice}
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>

                  {!renaming ? (
                    <div {...stylex.props(styles.editorActions)}>
                      <div role="tablist" {...stylex.props(styles.modeSwitch)}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === 'edit'}
                          onClick={() => setMode('edit')}
                          {...stylex.props(
                            styles.modeButton,
                            mode === 'edit' && styles.modeButtonActive
                          )}
                        >
                          {t('common.edit', 'Edit')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === 'preview'}
                          onClick={() => setMode('preview')}
                          {...stylex.props(
                            styles.modeButton,
                            mode === 'preview' && styles.modeButtonActive
                          )}
                        >
                          {t('memoryBrowser.preview', 'Preview')}
                        </button>
                      </div>

                      {canMutateSelected ? (
                        confirmingDelete ? (
                          <>
                            <Button
                              type="button"
                              size="mini"
                              variant="destructive"
                              disabled={deleteBusy}
                              onClick={() => void handleDeleteFile()}
                            >
                              {t('memoryBrowser.confirmDelete', 'Confirm delete')}
                            </Button>
                            <Button
                              type="button"
                              size="mini"
                              variant="ghost"
                              disabled={deleteBusy}
                              onClick={() => setConfirmingDelete(false)}
                            >
                              {t('common.cancel', 'Cancel')}
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="mini"
                              variant="ghost"
                              icon
                              data-memory-rename-file=""
                              aria-label={t('memoryBrowser.rename', 'Rename')}
                              onClick={() => {
                                setRenamePath(selectedPath);
                                setRenaming(true);
                                setConfirmingDelete(false);
                                setError(null);
                              }}
                            >
                              <Pencil size={13} />
                            </Button>
                            <Button
                              type="button"
                              size="mini"
                              variant="ghost"
                              tone="destructive"
                              icon
                              data-memory-delete-file=""
                              aria-label={t('common.delete', 'Delete')}
                              onClick={() => setConfirmingDelete(true)}
                            >
                              <Trash2 size={13} />
                            </Button>
                          </>
                        )
                      ) : null}

                      <Button
                        type="button"
                        size="mini"
                        variant="primary"
                        data-memory-save=""
                        disabled={!dirty || saving || fileLoading}
                        onClick={() => void handleSave(false)}
                      >
                        <Save size={13} />
                        {saving ? t('common.saving', 'Saving…') : t('common.save', 'Save')}
                      </Button>
                    </div>
                  ) : null}
                </div>

                {wikiLinks.length > 0 ? (
                  <div {...stylex.props(styles.wikiBar)}>
                    {wikiLinks.map((target) => (
                      <button
                        key={target}
                        type="button"
                        data-memory-wikilink={target}
                        onClick={() => handleWikiLinkClick(target)}
                        {...stylex.props(styles.wikiChip)}
                      >
                        <Link2 size={11} />
                        <span>{`[[${target}]]`}</span>
                      </button>
                    ))}
                  </div>
                ) : null}

                {conflict ? (
                  <div
                    role="alert"
                    data-memory-conflict-banner=""
                    {...stylex.props(styles.banner, styles.bannerWarning)}
                  >
                    <span>
                      {t('memoryBrowser.conflict', 'This file changed since you opened it.')}
                    </span>
                    <div {...stylex.props(styles.bannerActions)}>
                      <Button
                        type="button"
                        size="mini"
                        variant="secondary"
                        data-memory-conflict-reload=""
                        disabled={saving}
                        onClick={() => void openFile(selectedPath, { ignoreCache: true })}
                      >
                        {t('memoryBrowser.reloadLatest', 'Reload latest')}
                      </Button>
                      <Button
                        type="button"
                        size="mini"
                        variant="destructive"
                        data-memory-conflict-overwrite=""
                        disabled={saving}
                        onClick={() => void handleSave(true)}
                      >
                        {t('memoryBrowser.overwrite', 'Overwrite')}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div {...stylex.props(styles.editorSurface)}>
                  {fileLoading ? (
                    <div {...stylex.props(styles.emptyState)}>
                      <Spinner size="small" />
                      <span>{t('common.loading', 'Loading...')}</span>
                    </div>
                  ) : mode === 'edit' ? (
                    <Textarea
                      data-memory-editor=""
                      resize="none"
                      xstyle={styles.textarea}
                      value={draft}
                      placeholder={t('memoryBrowser.editorPlaceholder', 'Write Markdown notes…')}
                      aria-label={selectedPath}
                      onChange={(event) => {
                        setDraft(event.target.value);
                        if (notice) setNotice(null);
                      }}
                      onKeyDown={handleEditorKeyDown}
                    />
                  ) : (
                    <div data-text-selectable="" {...stylex.props(styles.preview)}>
                      {draft.trim() ? (
                        <SkillMarkdownFallback content={draft} />
                      ) : (
                        <p {...stylex.props(styles.statusText)}>
                          {t('memoryBrowser.emptyPreview', 'Nothing to preview.')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div {...stylex.props(styles.emptyState)}>
                <p>{t('memoryBrowser.selectFile', 'Select a file to view or edit.')}</p>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

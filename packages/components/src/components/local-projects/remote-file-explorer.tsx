import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  Download,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Home,
  Lock,
  Monitor,
  MonitorSmartphone,
  Pencil,
  RefreshCw,
  Search,
  Star,
  X,
  type LucideIcon,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { ContextMenu } from '@lody/ui/context-menu';
import { Input } from '@lody/ui/input';
import { Skeleton } from '@lody/ui/skeleton';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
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
import type { LocalProjectBrowseDirectoryEntry } from '@lody/shared';
import { useKeyScope } from '@/lib/commands/use-commands';
import { withClassName } from '@/lib/stylex';
import { Spinner } from '@/ui/spinner';
import { DirectoryStatusPanel } from './directory-status-panel';
import { explorerIcon, explorerRowMarker } from './explorer.stylex';
import { FolderGlyph } from './folder-glyph';
import { LocalAgentDisabledActions } from './local-agent-disabled-actions';
import { PathField } from './path-field';
import {
  NewFolderNameInput,
  RemoteDirectoryNewFolderAction,
} from './remote-directory-new-folder-control';
import {
  canAddProjectsToPickerMachine,
  describeBrowseError,
  describeCreateDirectoryError,
  getBrowseFolderName,
  getTailPriorityBreadcrumbs,
  isSameBrowsePath,
  splitBreadcrumbs,
  type RemoteDirectoryPickerController,
} from './use-remote-directory-picker';

/** The sidebar is the region rung: a fill with no edge. */
const REGION = `color-mix(in oklab, transparent, ${colors.label} 3%)`;
/** A row's answer to the pointer, a film over whatever it sits on. */
const ROW_HOVER = `color-mix(in oklab, transparent, ${colors.label} 5%)`;
const ROW_CURRENT = `color-mix(in oklab, transparent, ${colors.label} 9%)`;
const ROW_SELECTED = `color-mix(in oklab, transparent, ${colors.accent} 26%)`;
const INSET_RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;
const ROW_HEIGHT = '30px';
const NAME_FIELD_HEIGHT = '24px';
const KIND_WIDTH = '128px';
const EXPLORER_KEYS = ['Mod+l', 'Mod+Shift+g', 'Mod+[', 'Mod+]', '/'];
const TYPE_AHEAD_MS = 800;
const LONG_TRAIL_LENGTH = 30;

const styles = stylex.create({
  truncate: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  icon14: { flexShrink: 0, width: '14px', height: '14px' },
  icon16: { flexShrink: 0, width: '16px', height: '16px' },
  iconFill: { width: '100%', height: '100%' },
  secondary: { color: colors.secondaryLabel },
  hint: { color: colors.tertiaryLabel },

  explorer: { display: 'flex', flexGrow: 1, width: '100%', minWidth: 0, minHeight: 0 },

  sidebar: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    gap: space[4],
    width: '196px',
    paddingInline: space[2],
    paddingTop: space[4],
    paddingBottom: space[3],
    overflowY: 'auto',
    backgroundColor: REGION,
  },
  heading: { paddingInline: space[2], minWidth: 0 },
  headingTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  headingMachine: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  sectionLabel: {
    margin: 0,
    paddingInline: space[2],
    paddingBottom: space[1],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    color: colors.tertiaryLabel,
  },
  list: { margin: 0, padding: 0, listStyleType: 'none' },
  placeItem: { position: 'relative' },
  place: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    height: '28px',
    margin: 0,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: { default: 'transparent', ':hover': ROW_HOVER },
    boxShadow: { default: 'none', ':focus-visible': INSET_RING },
    outlineStyle: 'none',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  placeCurrent: { backgroundColor: { default: ROW_CURRENT, ':hover': ROW_CURRENT } },
  placeDisabled: {
    backgroundColor: { default: 'transparent', ':hover': 'transparent' },
    opacity: control.disabledOpacity,
    cursor: 'not-allowed',
  },
  placeWithAction: { paddingInlineEnd: '28px' },
  placeAction: { position: 'absolute', insetBlock: 0, insetInlineEnd: '4px', display: 'flex' },

  main: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
  },
  /** Clears the panel's close cross, which sits in this row's end corner. */
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    paddingTop: space[4],
    paddingBottom: space[3],
    paddingInlineStart: space[3],
    paddingInlineEnd: '48px',
  },
  address: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    flexGrow: 1,
    flexBasis: '0%',
    gap: '1px',
    minWidth: 0,
    height: control.small,
    marginInlineStart: space[1],
    paddingInline: '3px',
    borderRadius: radius.small,
    // The search field beside it is a round-cornered well, so this one is too.
    cornerShape: corner.round,
    backgroundColor: field.background,
    boxShadow: field.well,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  search: { flexShrink: 0, width: '168px', marginInlineStart: space[1] },
  searchIcon: { width: '14px', height: '14px', color: colors.tertiaryLabel },
  crumb: { display: 'flex', alignItems: 'center', flexShrink: 1, minWidth: 0 },
  crumbFixed: { flexShrink: 0 },
  crumbSeparator: { flexShrink: 0, width: '12px', height: '12px', color: colors.tertiaryLabel },
  crumbButton: {
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    height: '22px',
    margin: 0,
    paddingInline: '5px',
    borderWidth: 0,
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: { default: 'transparent', ':hover': ROW_HOVER },
    boxShadow: { default: 'none', ':focus-visible': INSET_RING },
    outlineStyle: 'none',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    cursor: 'pointer',
  },
  crumbCurrent: { fontWeight: 500, color: colors.label },
  /** The rest of the address bar: pressing it turns the path into text. */
  addressRest: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexGrow: 1,
    flexShrink: 0,
    minWidth: '22px',
    height: '22px',
    margin: 0,
    paddingInline: '5px',
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: 'transparent',
    boxShadow: { default: 'none', ':focus-visible': INSET_RING },
    outlineStyle: 'none',
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    cursor: 'text',
  },
  addressGlyph: { width: '12px', height: '12px' },

  columns: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: '20px',
    paddingBottom: space[1],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  columnName: { flexGrow: 1 },
  columnKind: { flexShrink: 0, width: KIND_WIDTH },
  columnEnd: { flexShrink: 0, width: '48px' },

  listing: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexBasis: '0%',
    minHeight: 0,
    paddingInline: space[2],
    paddingBottom: space[2],
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    boxShadow: { default: 'none', ':focus-visible': INSET_RING },
    outlineStyle: 'none',
  },
  rows: {
    opacity: 1,
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  rowsNavigating: { pointerEvents: 'none', opacity: 0.5 },
  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: ROW_HEIGHT,
    paddingInline: space[3],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: { default: 'transparent', ':hover': ROW_HOVER },
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    cursor: 'default',
    // Two quick taps open a folder instead of zooming the page.
    touchAction: 'manipulation',
  },
  rowSelected: { backgroundColor: { default: ROW_SELECTED, ':hover': ROW_SELECTED } },
  rowDisabled: {
    backgroundColor: { default: 'transparent', ':hover': 'transparent' },
    opacity: control.disabledOpacity,
    cursor: 'not-allowed',
  },
  rowName: { display: 'flex', alignItems: 'center', gap: space[2], flexGrow: 1, minWidth: 0 },
  rowKind: {
    flexShrink: 0,
    width: KIND_WIDTH,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  rowActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexShrink: 0,
    width: '48px',
  },
  quietButton: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '24px',
    height: '100%',
    minHeight: '24px',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: 'transparent',
    boxShadow: { default: 'none', ':focus-visible': INSET_RING },
    outlineStyle: 'none',
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    cursor: { default: 'pointer', ':disabled': 'default' },
  },
  quietButtonReady: { color: colors.label },
  revealed: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover', explorerRowMarker)]: 1,
      ':focus-visible': 1,
      '@media (hover: none)': 1,
    },
  },
  starred: { fill: 'currentColor', color: explorerIcon.star },

  /** A row like the others, so its glyph, name and kind sit in their columns. */
  newFolderRow: { backgroundColor: 'transparent' },
  // Pulled back by its own padding, so the typed name starts where names do.
  newFolderName: {
    flexGrow: 1,
    flexBasis: '0%',
    width: 'auto',
    marginInlineStart: '-4px',
    paddingInline: '4px',
    borderRadius: radius.mini,
    fontWeight: 'inherit',
    letterSpacing: 'inherit',
  },
  newFolderError: {
    margin: 0,
    paddingInlineStart: '38px',
    paddingInlineEnd: space[3],
    paddingBottom: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    flexGrow: 1,
    padding: space[6],
    textAlign: 'center',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  emptyText: { margin: 0 },
  loadMore: { paddingBlock: space[1] },
  skeletonRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: ROW_HEIGHT,
    paddingInline: space[3],
  },
  skeletonLine: (width: string) => ({ width }),

  footer: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingInline: space[4],
    paddingTop: space[3],
    paddingBottom: space[4],
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
  },

  /** A message is a tint and a mark, never a bordered box. */
  message: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  messageWarning: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.warning} 10%)`,
    color: colors.label,
  },
  messageError: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)`,
    color: colors.destructive,
  },
  messageMark: { marginTop: '1px' },
  markWarning: { color: colors.warning },
});

const PLACE_ICONS: Record<string, LucideIcon> = {
  Desktop: Monitor,
  Documents: FileText,
  Downloads: Download,
};

/**
 * The desktop folder browser for a machine the operating system cannot browse
 * itself. It behaves as a file manager does: places on the side, one click
 * selects, two open, and the history and address bar walk the tree.
 */
export function RemoteFileExplorer({
  controller: c,
  title,
  selectionOnly = false,
}: {
  controller: RemoteDirectoryPickerController;
  title: string;
  selectionOnly?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  // The app binds these too, to the page behind this dialog.
  useKeyScope('remote-file-explorer', rootRef, { claims: EXPLORER_KEYS });

  // The walking shortcuts work wherever the focus is, except that a text field
  // keeps its own word and line keys.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const action = navigationShortcut(event, c);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  };
  // A mouse's own back and forward buttons.
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    if (event.button === 3) c.goBack();
    else c.goForward();
  };
  return (
    <div
      ref={rootRef}
      {...stylex.props(styles.explorer)}
      onKeyDown={onKeyDown}
      onMouseUp={onMouseUp}
    >
      <ExplorerSidebar controller={c} title={title} />
      <div {...stylex.props(styles.main)}>
        <ExplorerToolbar controller={c} />
        <ExplorerListing controller={c} />
        <ExplorerFooter controller={c} selectionOnly={selectionOnly} />
      </div>
    </div>
  );
}

function navigationShortcut(
  event: KeyboardEvent,
  c: RemoteDirectoryPickerController
): (() => void) | null {
  const { altKey, metaKey, ctrlKey, shiftKey, key } = event;
  // Cmd/Ctrl+L as in a browser, Cmd+Shift+G as in Finder.
  const command = (metaKey || ctrlKey) && !altKey;
  if (command && !shiftKey && key.toLowerCase() === 'l') return c.startEditPath;
  if (metaKey && shiftKey && key.toLowerCase() === 'g') return c.startEditPath;
  if ((event.target as Element).closest('input, textarea')) return null;
  if (metaKey && !shiftKey && key === '[') return c.goBack;
  if (metaKey && !shiftKey && key === ']') return c.goForward;
  if (altKey && key === 'ArrowLeft') return c.goBack;
  if (altKey && key === 'ArrowRight') return c.goForward;
  if ((altKey || metaKey) && key === 'ArrowUp') return c.goUp;
  const entry = c.selectedEntry;
  if (metaKey && key === 'ArrowDown' && entry) return () => c.entryClick(entry);
  return null;
}

function ExplorerSidebar({
  controller: c,
  title,
}: {
  controller: RemoteDirectoryPickerController;
  title: string;
}) {
  const { t } = useTranslation();
  const machines = c.machines.filter((machine) => canAddProjectsToPickerMachine(machine));
  const isCurrent = (path: string) =>
    c.current !== null && isSameBrowsePath(c.current.path, path, c.sep);
  const drives = c.roots?.drives ?? [];
  const removeLabel = t('localProjects.explorer.removeFavorite', 'Remove from favorites');

  return (
    // `scrollbar-pro` is the global sheet's scrollbar skin (pseudo-elements).
    <nav
      aria-label={t('localProjects.explorer.locations', 'Locations')}
      {...withClassName(stylex.props(styles.sidebar), 'scrollbar-pro')}
    >
      <div {...stylex.props(styles.heading)}>
        <p {...stylex.props(styles.headingTitle, styles.truncate)}>{title}</p>
        {c.selectedMachine ? (
          <p {...stylex.props(styles.headingMachine, styles.truncate)}>{c.selectedMachine.name}</p>
        ) : null}
      </div>

      {c.favorites.length > 0 ? (
        <SidebarSection label={t('localProjects.explorer.favorites', 'Favorites')}>
          {c.favorites.map((path) => (
            <SidebarPlace
              key={path}
              icon={<FolderGlyph />}
              label={getBrowseFolderName(path)}
              title={path}
              current={isCurrent(path)}
              onClick={() => c.navigate(path)}
              action={
                <button
                  type="button"
                  aria-label={`${removeLabel}: ${getBrowseFolderName(path)}`}
                  title={removeLabel}
                  onClick={() => c.toggleFavorite(path)}
                  {...stylex.props(styles.quietButton, styles.revealed)}
                >
                  <Star {...stylex.props(styles.icon14, styles.starred)} />
                </button>
              }
            />
          ))}
        </SidebarSection>
      ) : null}

      {c.roots ? (
        <SidebarSection label={t('localProjects.explorer.places', 'Places')}>
          <SidebarPlace
            icon={<Home {...stylex.props(styles.icon16, styles.secondary)} />}
            label={t('localProjects.explorer.home', 'Home')}
            title={c.roots.homeDir}
            current={isCurrent(c.roots.homeDir)}
            onClick={() => c.roots && c.navigate(c.roots.homeDir)}
          />
          {c.homePlaces.map((place) => {
            const Icon = PLACE_ICONS[place.name] ?? FolderOpen;
            return (
              <SidebarPlace
                key={place.path}
                icon={<Icon {...stylex.props(styles.icon16, styles.secondary)} />}
                label={place.name}
                title={place.path}
                current={isCurrent(place.path)}
                onClick={() => c.navigate(place.path)}
              />
            );
          })}
          {(drives.length > 0 ? drives : ['/']).map((drive) => (
            <SidebarPlace
              key={drive}
              icon={<HardDrive {...stylex.props(styles.icon16, styles.secondary)} />}
              label={drive === '/' ? t('localProjects.add.root', 'Root') : drive}
              title={drive}
              current={isCurrent(drive)}
              onClick={() => c.navigate(drive)}
            />
          ))}
        </SidebarSection>
      ) : null}

      {machines.length > 1 ? (
        <SidebarSection label={t('localProjects.explorer.machines', 'Machines')}>
          {machines.map((machine) => (
            <SidebarPlace
              key={machine.id}
              icon={<MonitorSmartphone {...stylex.props(styles.icon16, styles.secondary)} />}
              label={machine.name}
              title={
                machine.online
                  ? machine.name
                  : `${machine.name} · ${t('localProjects.add.offline', 'Offline')}`
              }
              current={machine.id === c.selectedMachine?.id}
              disabled={!machine.online}
              onClick={() => {
                if (machine.id !== c.selectedMachine?.id) c.selectMachine(machine.id);
              }}
            />
          ))}
        </SidebarSection>
      ) : null}
    </nav>
  );
}

function SidebarSection({ label, children }: { label: string; children: ReactNode }) {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId}>
      <p id={labelId} {...stylex.props(styles.sectionLabel)}>
        {label}
      </p>
      <ul {...stylex.props(styles.list)}>{children}</ul>
    </section>
  );
}

function SidebarPlace({
  icon,
  label,
  title,
  current,
  disabled = false,
  onClick,
  action,
}: {
  icon: ReactNode;
  label: string;
  title: string;
  current: boolean;
  disabled?: boolean;
  onClick: () => void;
  action?: ReactNode;
}) {
  return (
    <li {...stylex.props(styles.placeItem, explorerRowMarker)}>
      <button
        type="button"
        title={title}
        aria-current={current ? 'location' : undefined}
        disabled={disabled}
        onClick={onClick}
        {...stylex.props(
          styles.place,
          current && styles.placeCurrent,
          disabled && styles.placeDisabled,
          action !== undefined && styles.placeWithAction
        )}
      >
        {icon}
        <span {...stylex.props(styles.truncate)}>{label}</span>
      </button>
      {action ? <span {...stylex.props(styles.placeAction)}>{action}</span> : null}
    </li>
  );
}

function ExplorerToolbar({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.toolbar)}>
      <ToolbarButton
        label={t('localProjects.explorer.back', 'Back')}
        icon={ChevronLeft}
        disabled={!c.canGoBack}
        onClick={c.goBack}
      />
      <ToolbarButton
        label={t('localProjects.explorer.forward', 'Forward')}
        icon={ChevronRight}
        disabled={!c.canGoForward}
        onClick={c.goForward}
      />
      <ToolbarButton
        label={t('localProjects.explorer.up', 'Up one level')}
        icon={ArrowUp}
        disabled={!c.current?.parentPath}
        onClick={c.goUp}
      />
      {c.editingPath ? <PathField controller={c} /> : <AddressBar controller={c} />}
      <RemoteDirectoryNewFolderAction controller={c} />
      <div {...stylex.props(styles.search)}>
        <FolderSearch controller={c} />
      </div>
    </div>
  );
}

function ToolbarButton({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="small"
      icon
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon {...stylex.props(styles.iconFill)} />
    </Button>
  );
}

function AddressBar({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const crumbs = c.current ? splitBreadcrumbs(c.current.path, c.sep) : [];
  // Long names keep one folder above the open one, not two slivers of it.
  const tailLength = crumbs.slice(-3).reduce((sum, crumb) => sum + crumb.label.length, 0);
  const trail = getTailPriorityBreadcrumbs(crumbs, tailLength > LONG_TRAIL_LENGTH ? 2 : 3);
  const hiddenParent = trail.hiddenPrefix ? crumbs[trail.startIndex - 1] : undefined;
  const editLabel = t('localProjects.add.editPath', 'Edit path');
  return (
    <div {...stylex.props(styles.address)}>
      {trail.hiddenPrefix ? (
        <button
          type="button"
          title={hiddenParent?.path}
          aria-label={hiddenParent?.label}
          onClick={() => hiddenParent && c.navigate(hiddenParent.path)}
          {...stylex.props(styles.crumbButton, styles.crumbFixed)}
        >
          …
        </button>
      ) : null}
      {trail.visibleCrumbs.map((crumb, index) => {
        const isRoot = trail.startIndex + index === 0;
        const isLast = trail.startIndex + index === crumbs.length - 1;
        return (
          <span key={crumb.path} {...stylex.props(styles.crumb, isRoot && styles.crumbFixed)}>
            {index > 0 || trail.hiddenPrefix ? (
              <ChevronRight {...stylex.props(styles.crumbSeparator)} aria-hidden />
            ) : null}
            <button
              type="button"
              title={crumb.path}
              aria-label={isRoot ? t('localProjects.add.root', 'Root') : undefined}
              onClick={() => c.navigate(crumb.path)}
              {...stylex.props(styles.crumbButton, isLast && styles.crumbCurrent)}
            >
              {isRoot && c.sep === '/' ? (
                <HardDrive {...stylex.props(styles.icon14)} />
              ) : (
                <span {...stylex.props(styles.truncate)}>{crumb.label}</span>
              )}
            </button>
          </span>
        );
      })}
      <button
        type="button"
        aria-label={editLabel}
        title={editLabel}
        disabled={!c.current}
        onClick={c.startEditPath}
        {...stylex.props(styles.addressRest)}
      >
        {c.status === 'loading' ? (
          <Spinner {...stylex.props(styles.addressGlyph)} aria-hidden />
        ) : (
          <Pencil {...stylex.props(styles.addressGlyph)} aria-hidden />
        )}
      </button>
      {c.current ? <FavoriteButton controller={c} path={c.current.path} /> : null}
    </div>
  );
}

function FavoriteButton({
  controller: c,
  path,
  revealed = false,
}: {
  controller: RemoteDirectoryPickerController;
  path: string;
  /** Inside a list row: hidden until the pointer is on the row, unless it is set. */
  revealed?: boolean;
}) {
  const { t } = useTranslation();
  const favorite = c.isFavorite(path);
  const label = favorite
    ? t('localProjects.explorer.removeFavorite', 'Remove from favorites')
    : t('localProjects.explorer.addFavorite', 'Add to favorites');
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={favorite}
      title={label}
      // A list row is one option; its keyboard path is the row's menu.
      tabIndex={revealed ? -1 : undefined}
      onClick={(event) => {
        event.stopPropagation();
        c.toggleFavorite(path);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      {...stylex.props(styles.quietButton, revealed && !favorite && styles.revealed)}
    >
      <Star {...stylex.props(styles.icon14, favorite && styles.starred)} />
    </button>
  );
}

function FolderSearch({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const label = t('localProjects.add.searchFolders', 'Search folders');
  return (
    <Input
      size="small"
      enterKeyHint="go"
      autoComplete="off"
      spellCheck={false}
      leading={<Search {...stylex.props(styles.searchIcon)} aria-hidden="true" />}
      aria-label={label}
      placeholder={label}
      value={c.entryQuery}
      disabled={!c.current}
      onChange={(event) => c.setEntryQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          const first = c.visibleEntries.find((entry) => entry.error !== 'unreadable');
          if (c.entryQuery.trim() && first) {
            event.preventDefault();
            c.entryClick(first);
          }
        } else if (event.key === 'Escape' && c.entryQuery) {
          // Clears the query first; a second Escape closes the dialog.
          event.preventDefault();
          event.stopPropagation();
          c.setEntryQuery('');
        }
      }}
    />
  );
}

function ExplorerListing({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const typeAhead = useRef({ text: '', at: 0 });
  const errorView = c.browseError
    ? describeBrowseError(c.browseError.code, c.browseError.message, t)
    : null;
  const failed = c.status === 'error' && errorView !== null;
  const navigating = c.status === 'loading' && c.current !== null;
  const entries = failed || !c.current ? [] : c.visibleEntries;
  const selectedIndex = c.selectedEntry ? entries.indexOf(c.selectedEntry) : -1;
  const optionId = (index: number) => `${listId}-${index}`;

  // The list takes the keyboard when the browser opens, as a file dialog's does.
  useEffect(() => listRef.current?.focus({ preventScroll: true }), []);

  // What had the focus may be gone: the address field, a new folder's name, a
  // row of the folder just left. The list takes it back, so the keys go on working.
  const path = c.current?.path;
  const typing = c.editingPath || c.newFolderOpen;
  useEffect(() => {
    const list = listRef.current;
    if (!list || typing) return;
    const document = list.ownerDocument;
    const reclaim = () => {
      const active = document.activeElement;
      if (!active || (active !== list && active.contains(list)))
        list.focus({ preventScroll: true });
    };
    reclaim();
    // The dialog picks up a lost focus for itself, and may do so after this.
    document.addEventListener('focusin', reclaim);
    return () => document.removeEventListener('focusin', reclaim);
  }, [path, typing, c.status]);

  // A new folder is read from its top.
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [path]);

  const selectAt = useCallback(
    (index: number) => {
      const entry = entries[index];
      if (!entry) return;
      c.selectEntry(entry);
      document.getElementById(`${listId}-${index}`)?.scrollIntoView?.({ block: 'nearest' });
    },
    [c, entries, listId]
  );

  const step = (from: number, by: 1 | -1) => {
    for (let index = from; index >= 0 && index < entries.length; index += by) {
      if (entries[index]?.error !== 'unreadable') return index;
    }
    return -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || c.newFolderOpen) return;
    // Left to the explorer's own shortcuts.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const run = (action: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      action();
    };
    switch (event.key) {
      case 'ArrowDown':
        return run(() => selectAt(step(selectedIndex + 1, 1)));
      case 'ArrowUp':
        return run(() =>
          selectAt(step(selectedIndex < 0 ? entries.length - 1 : selectedIndex - 1, -1))
        );
      case 'Home':
        return run(() => selectAt(step(0, 1)));
      case 'End':
        return run(() => selectAt(step(entries.length - 1, -1)));
      case 'Backspace':
        return run(c.goUp);
      // The start of a path, as in Finder, rather than of a folder's name.
      case '/':
      case '~': {
        const text = event.key;
        return run(() => c.startTypingPath(text));
      }
      case 'Enter': {
        const entry = c.selectedEntry;
        if (entry) run(() => c.entryClick(entry));
        return;
      }
      default:
    }
    if (event.key.length !== 1 || event.key === ' ') return;
    run(() => {
      const fresh = event.timeStamp - typeAhead.current.at > TYPE_AHEAD_MS;
      const prefix = (fresh ? '' : typeAhead.current.text) + event.key.toLowerCase();
      typeAhead.current = { text: prefix, at: event.timeStamp };
      selectAt(
        entries.findIndex(
          (entry) => entry.error !== 'unreadable' && entry.name.toLowerCase().startsWith(prefix)
        )
      );
    });
  };

  const clearSelection = (event: MouseEvent) => {
    if (!(event.target as Element).closest('[role="option"], form')) c.selectEntry(null);
  };

  const onContextMenu = (event: MouseEvent) => {
    // The menu key presses no button: its menu is for the selected folder.
    if (event.button !== -1) clearSelection(event);
  };

  return (
    <>
      <div {...stylex.props(styles.columns)} aria-hidden="true">
        <span {...stylex.props(styles.columnName)}>{t('localProjects.explorer.name', 'Name')}</span>
        <span {...stylex.props(styles.columnKind)}>{t('localProjects.explorer.kind', 'Kind')}</span>
        <span {...stylex.props(styles.columnEnd)} />
      </div>
      <ContextMenu.Root>
        <ContextMenu.Trigger
          render={
            <div
              ref={listRef}
              role="listbox"
              tabIndex={0}
              aria-label={t('localProjects.explorer.folders', 'Folders')}
              aria-busy={c.status === 'loading'}
              aria-activedescendant={selectedIndex >= 0 ? optionId(selectedIndex) : undefined}
              onKeyDown={onKeyDown}
              onClick={clearSelection}
              onContextMenu={onContextMenu}
              {...withClassName(stylex.props(styles.listing), 'scrollbar-pro')}
            />
          }
        >
          {c.newFolderOpen ? <NewFolderRow controller={c} /> : null}
          {failed && errorView ? (
            <DirectoryStatusPanel
              icon={errorView.icon}
              title={errorView.title}
              description={errorView.description}
              action={
                errorView.localAgentDisabled ? (
                  <LocalAgentDisabledActions onReady={c.retry} />
                ) : (
                  <Button type="button" variant="secondary" size="small" onClick={c.retry}>
                    <RefreshCw {...stylex.props(styles.icon14)} />
                    {t('common.retry', 'Retry')}
                  </Button>
                )
              }
            />
          ) : !c.current ? (
            <ListingSkeleton />
          ) : c.current.entries.length === 0 ? (
            navigating ? null : (
              <div {...stylex.props(styles.empty)}>
                {t('localProjects.add.emptyFolder', 'This folder has no subfolders.')}
              </div>
            )
          ) : entries.length === 0 ? (
            <div {...stylex.props(styles.empty)} role="status">
              <p {...stylex.props(styles.emptyText)}>
                {c.current.truncated
                  ? t(
                      'localProjects.add.noMatchingFoldersLoaded',
                      'No loaded folders match “{{query}}”. Load more to search the rest.',
                      { query: c.entryQuery.trim() }
                    )
                  : t('localProjects.add.noMatchingFolders', 'No folders match “{{query}}”.', {
                      query: c.entryQuery.trim(),
                    })}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => c.setEntryQuery('')}
              >
                {t('common.clear', 'Clear')}
              </Button>
            </div>
          ) : (
            <div
              role="presentation"
              {...stylex.props(styles.rows, navigating && styles.rowsNavigating)}
            >
              {entries.map((entry, index) => (
                <FolderRow
                  key={entry.absolutePath}
                  id={optionId(index)}
                  controller={c}
                  entry={entry}
                  selected={index === selectedIndex}
                />
              ))}
            </div>
          )}
          {!failed && c.current?.truncated ? (
            <div {...stylex.props(styles.loadMore)}>
              <Button
                type="button"
                variant="ghost"
                size="small"
                width="100%"
                disabled={c.loadingMore}
                onClick={() => void c.loadMore()}
              >
                {c.loadingMore ? (
                  <Spinner {...stylex.props(styles.icon14)} />
                ) : (
                  t('localProjects.add.loadMore', 'Load more')
                )}
              </Button>
            </div>
          ) : null}
        </ContextMenu.Trigger>
        <ListingMenu controller={c} />
      </ContextMenu.Root>
    </>
  );
}

/** Acts on the selected folder, or on the open one when the blank area was pressed. */
function ListingMenu({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const entry = c.selectedEntry;
  const path = c.targetPath;
  return (
    <ContextMenu.Content>
      {entry ? (
        <ContextMenu.Item
          icon={<FolderOpen {...stylex.props(styles.iconFill)} />}
          onClick={() => c.entryClick(entry)}
        >
          {t('localProjects.explorer.open', 'Open')}
        </ContextMenu.Item>
      ) : c.selectedMachine?.supportsCreateDirectory ? (
        <ContextMenu.Item
          icon={<FolderPlus {...stylex.props(styles.iconFill)} />}
          disabled={!c.canCreateFolder}
          onClick={c.startNewFolder}
        >
          {t('localProjects.add.newFolder', 'New folder')}
        </ContextMenu.Item>
      ) : null}
      <ContextMenu.Item
        icon={<Star {...stylex.props(styles.iconFill)} />}
        disabled={!path}
        onClick={() => path && c.toggleFavorite(path)}
      >
        {path && c.isFavorite(path)
          ? t('localProjects.explorer.removeFavorite', 'Remove from favorites')
          : t('localProjects.explorer.addFavorite', 'Add to favorites')}
      </ContextMenu.Item>
    </ContextMenu.Content>
  );
}

function FolderRow({
  id,
  controller: c,
  entry,
  selected,
}: {
  id: string;
  controller: RemoteDirectoryPickerController;
  entry: LocalProjectBrowseDirectoryEntry;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const unreadable = entry.error === 'unreadable';
  const git = entry.hints?.git === true;
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={unreadable || undefined}
      onClick={() => c.selectEntry(entry)}
      onDoubleClick={() => c.entryClick(entry)}
      onContextMenu={() => c.selectEntry(unreadable ? null : entry)}
      {...stylex.props(
        styles.row,
        explorerRowMarker,
        selected && styles.rowSelected,
        unreadable && styles.rowDisabled
      )}
    >
      <span {...stylex.props(styles.rowName)}>
        <FolderGlyph git={git} hidden={entry.hidden} />
        <span {...stylex.props(styles.truncate)} title={entry.name}>
          {entry.name}
        </span>
        {entry.registeredProjectId ? (
          <Badge tone="success" icon={<Check {...stylex.props(styles.iconFill)} />}>
            {t('localProjects.add.added', 'Added')}
          </Badge>
        ) : null}
      </span>
      <span {...stylex.props(styles.rowKind, styles.truncate)}>
        {unreadable
          ? t('localProjects.explorer.kindUnreadable', 'No access')
          : git
            ? t('localProjects.explorer.kindGit', 'Git repository')
            : t('localProjects.explorer.kindFolder', 'Folder')}
      </span>
      <span {...stylex.props(styles.rowActions)}>
        {unreadable ? (
          <span {...stylex.props(styles.quietButton)} aria-hidden="true">
            <Lock {...stylex.props(styles.icon14)} />
          </span>
        ) : (
          <>
            <FavoriteButton controller={c} path={entry.absolutePath} revealed />
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('localProjects.explorer.openNamed', 'Open {{name}}', {
                name: entry.name,
              })}
              onClick={(event) => {
                event.stopPropagation();
                c.entryClick(entry);
              }}
              onDoubleClick={(event) => event.stopPropagation()}
              {...stylex.props(styles.quietButton)}
            >
              <ChevronRight {...stylex.props(styles.icon14)} />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

/** The folder being created, named in place: Enter creates it, Escape drops it. */
function NewFolderRow({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const errorId = useId();
  const cancelLabel = t('common.cancel', 'Cancel');
  const createLabel = t('localProjects.add.createFolder', 'Create');
  const ready = c.canCreateFolder && Boolean(c.folderName.trim());
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void c.createFolder();
      }}
    >
      <div {...stylex.props(styles.row, styles.newFolderRow)}>
        <span {...stylex.props(styles.rowName)}>
          <FolderGlyph />
          <NewFolderNameInput
            controller={c}
            errorId={errorId}
            size="small"
            controlHeight={NAME_FIELD_HEIGHT}
            xstyle={styles.newFolderName}
          />
        </span>
        <span {...stylex.props(styles.rowKind, styles.truncate)}>
          {t('localProjects.explorer.kindFolder', 'Folder')}
        </span>
        <span {...stylex.props(styles.rowActions)}>
          <button
            type="button"
            title={cancelLabel}
            aria-label={cancelLabel}
            disabled={c.creating}
            onClick={c.cancelNewFolder}
            {...stylex.props(styles.quietButton)}
          >
            <X {...stylex.props(styles.icon14)} />
          </button>
          <button
            type="submit"
            title={createLabel}
            aria-label={createLabel}
            disabled={!ready}
            {...stylex.props(styles.quietButton, ready && styles.quietButtonReady)}
          >
            {c.creating ? (
              <Spinner {...stylex.props(styles.icon14)} />
            ) : (
              <Check {...stylex.props(styles.icon14)} />
            )}
          </button>
        </span>
      </div>
      {c.createError ? (
        <p id={errorId} role="alert" {...stylex.props(styles.newFolderError)}>
          {describeCreateDirectoryError(c.createError.code, c.createError.message, t)}
        </p>
      ) : null}
    </form>
  );
}

function ListingSkeleton() {
  return (
    <div aria-hidden="true">
      {Array.from({ length: 9 }).map((_, index) => (
        <div key={index} {...stylex.props(styles.skeletonRow)}>
          <Skeleton width={18} height={16} />
          <div {...stylex.props(styles.skeletonLine(`${38 - ((index * 7) % 18)}%`))}>
            <Skeleton width="100%" height={12} />
          </div>
        </div>
      ))}
    </div>
  );
}

function ExplorerFooter({
  controller: c,
  selectionOnly,
}: {
  controller: RemoteDirectoryPickerController;
  selectionOnly: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.footer)}>
      {c.homeFolderConfirmPending ? (
        <p role="alert" {...stylex.props(styles.message, styles.messageWarning)}>
          <AlertTriangle {...stylex.props(styles.icon14, styles.messageMark, styles.markWarning)} />
          {t(
            'localProjects.add.homeFolderWarning',
            'This is your home folder. An agent working here can reach all of your files. Open the folder you want to work in, or press again to use the home folder anyway.'
          )}
        </p>
      ) : null}
      {c.addError ? (
        <p role="alert" {...stylex.props(styles.message, styles.messageError)}>
          <AlertTriangle {...stylex.props(styles.icon14, styles.messageMark)} />
          {c.addError}
        </p>
      ) : null}
      <div {...stylex.props(styles.actions)}>
        <Button
          type="button"
          variant="secondary"
          size="small"
          onClick={c.close}
          disabled={c.adding || c.creating}
        >
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button
          type="button"
          size="small"
          title={c.targetPath ?? undefined}
          disabled={!c.canAddCurrentFolder}
          onClick={() => void c.addCurrentFolder()}
        >
          {c.adding ? <Spinner {...stylex.props(styles.icon16)} /> : null}
          {c.homeFolderConfirmPending
            ? selectionOnly
              ? t('settings.projectGroups.selectHomeFolderAnyway')
              : t('localProjects.add.addHomeFolderAnyway', 'Add home folder anyway')
            : selectionOnly
              ? t('settings.projectGroups.selectFolder')
              : t('localProjects.add.useThisFolder', 'Add')}
        </Button>
      </div>
    </div>
  );
}

import { colors } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { WorkspaceFeatureReasonText } from '@/components/workspace-feature-notice';
import { useWorkspaceFeatureReason } from '@/hooks/use-workspace-feature';
import { useRef, useState } from 'react';
import { Clock, ChevronLeft, ChevronRight, Paperclip, Plug, Plus, Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import {
  describeMcpConnection,
  describeMcpServer,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { Menu } from '@/ui/menu';
import { MCP_TRANSPORT_LABELS } from '@/components/shared/mcp-transport';
import { McpAvailabilityDot, mcpAvailabilityTone } from '@/components/settings/mcp-machine-access';
import { summarizeMcpSelection, type McpAvailability } from '@/components/settings/mcp-row-state';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontSize, themeSpace } from '../../style/theme-scale.stylex';

/** Per-turn or per-schedule MCP selection, surfaced as a second level of the "+" menu. */
export interface AttachmentAddMenuMcp {
  servers: readonly WorkspaceMcpServerMeta[];
  selectedIds: readonly McpServerId[];
  onSelectedIdsChange: (ids: McpServerId[]) => void;
  missingServerIds?: readonly McpServerId[];
  existingSession?: boolean;
  menuLabel?: string;
  followDefault?: {
    active: boolean;
    detail?: string;
    onSelect: () => void;
  };
  disableAll?: {
    active: boolean;
    label?: string;
    hint?: string;
    onSelect: () => void;
  };
  footerHint?: string;
  onManageMcp?: () => void;
  onOpenServer?: (serverId: McpServerId) => void;
  disabled?: boolean;
  /**
   * The machine this turn or schedule runs on and what it last observed of each
   * server. A checkbox is only a wish; this is what says whether it will load.
   */
  target?: {
    machineName: string;
    availability: ReadonlyMap<string, McpAvailability>;
  };
}

export interface AttachmentAddMenuProps {
  /** Larger trigger + roomier items for touch; desktop and mobile both use the
   *  same popover dropdown. */
  isMobile: boolean;
  /** Smaller trigger for the landing composer variant. */
  isLanding?: boolean;
  isSheet?: boolean;
  /** Direction the menu opens relative to the "+" button. Defaults to "top" for bottom-anchored composers. */
  menuSide?: 'top' | 'bottom';
  /** Disables the whole trigger (e.g. the prompt is disabled). */
  disabled?: boolean;
  /** Omit the callback to hide the attachment item entirely. The picker is
   * intentionally unfiltered; its owner routes the selected files by MIME. */
  onAddAttachment?: () => void;
  attachmentDisabled?: boolean;
  onScheduleSend?: () => void;
  scheduleDisabledReason?: string;
  /** Omit (or pass an empty catalog with no overrides) to hide the MCP entry entirely. */
  mcp?: AttachmentAddMenuMcp;
}

const enterFromRight = stylex.keyframes({
  from: { opacity: 0, transform: 'translate3d(0.5rem, 0, 0)' },
  to: { opacity: 1, transform: 'none' },
});
const enterFromLeft = stylex.keyframes({
  from: { opacity: 0, transform: 'translate3d(-0.5rem, 0, 0)' },
  to: { opacity: 1, transform: 'none' },
});

const styles = stylex.create({
  trigger: {
    [button.ghostHover]: popup.highlight,
    backgroundColor: {
      default: null,
      ':is([data-popup-open], [data-state="open"])': popup.highlight,
    },
    color: { default: null, ':is([data-popup-open], [data-state="open"])': colors.label },
  },
  sheetTrigger: { borderRadius: 'calc(infinity * 1px)' },
  item: { cursor: 'pointer' },
  itemMobile: {
    gap: 'calc(var(--spacing) * 2.5)',
    paddingBlock: 'calc(var(--spacing) * 2.5)',
    fontSize: '15px',
  },
  back: { fontWeight: 'var(--font-weight-medium)' },
  content: { width: 'max-content' },
  mcpContent: { width: '20rem', maxWidth: 'calc(100vw - 2rem)' },
  /** The pushed MCP panel enters from the right; the root returns from the left. */
  panelFromRight: {
    animationName: enterFromRight,
    animationDuration: '150ms',
    animationTimingFunction: 'ease',
    animationDelay: '0s',
    animationIterationCount: 1,
    animationDirection: 'normal',
    animationFillMode: 'none',
  },
  panelFromLeft: {
    animationName: enterFromLeft,
    animationDuration: '150ms',
    animationTimingFunction: 'ease',
    animationDelay: '0s',
    animationIterationCount: 1,
    animationDirection: 'normal',
    animationFillMode: 'none',
  },
  plusLarge: { width: themeSpace[6], height: themeSpace[6] },
  plusSmall: { width: themeSpace[4], height: themeSpace[4] },
  chevron: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  rowBody: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
    whiteSpace: 'normal',
  },
  rowName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowNameMobile: { fontSize: '15px' },
  rowDetail: {
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    whiteSpace: 'normal',
    overflowWrap: 'break-word',
    fontSize: themeFontSize.xs,
    lineHeight: '1.375',
    color: themeColors.mutedForeground,
  },
  fullHint: { display: 'block' },
  rowMono: {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
  },
  rowWarning: { color: 'hsl(var(--status-warning) / 1)' },
  hint: {
    userSelect: 'none',
    paddingInline: themeSpace[2.5],
    paddingBottom: themeSpace[1.5],
    paddingTop: themeSpace[1.5],
    fontSize: '11px',
    lineHeight: '1.375',
    color: themeColors.mutedForeground,
  },
  target: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    margin: 0,
    paddingInline: themeSpace[2.5],
    paddingBlock: themeSpace[1.5],
    fontSize: themeFontSize.xs,
    lineHeight: '1.375',
    color: themeColors.mutedForeground,
    userSelect: 'none',
  },
  targetMachine: { color: themeColors.foreground, fontWeight: 'var(--font-weight-medium)' },
  tally: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: themeSpace[2] },
  tallyItem: { display: 'inline-flex', alignItems: 'center', gap: themeSpace[1] },
  /** Name on the left, this machine's state on the right of the same line. */
  rowLine: {
    display: 'flex',
    alignItems: 'baseline',
    gap: themeSpace[2],
    minWidth: 0,
  },
  rowState: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: themeSpace[1],
    marginInlineStart: 'auto',
    fontSize: themeFontSize.xs,
    lineHeight: '1.375',
    whiteSpace: 'nowrap',
    color: themeColors.mutedForeground,
  },
  rowStateAttention: { color: 'hsl(var(--status-warning) / 1)' },
  rowStateError: { color: themeColors.destructive },
  checkboxMobile: { paddingBlock: 'calc(var(--spacing) * 2.5)' },
  emptyNote: {
    margin: 0,
    paddingInline: themeSpace[2.5],
    paddingBlock: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: '1.375',
    color: themeColors.mutedForeground,
  },
});

/**
 * The single bottom-left "+" entry point for the composer. One rounded "+" that
 * opens an upward popover dropdown with one attachment picker plus the per-turn
 * MCP selection. Same dropdown on desktop and mobile (mobile just gets larger
 * touch targets).
 *
 * MCP is a second level, not a flat list, because a workspace can register many
 * servers and they are multi-select. Desktop opens it as a hover submenu;
 * touch has no hover, so mobile PUSHES the panel onto the same surface (a
 * back row returns) rather than flying a submenu out past the screen edge.
 *
 * Otherwise pure/presentational: the unfiltered file picker lives in
 * onAddAttachment. Drag/drop and paste bypass this menu entirely.
 */
export function AttachmentAddMenu({
  isMobile,
  isLanding,
  isSheet,
  menuSide = 'top',
  disabled,
  onAddAttachment,
  attachmentDisabled,
  onScheduleSend,
  scheduleDisabledReason,
  mcp,
}: AttachmentAddMenuProps) {
  const scheduleFeatureReason = useWorkspaceFeatureReason('schedules');
  const attachmentFeatureReason = useWorkspaceFeatureReason('attachments');
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // Mobile's pushed panel. Desktop uses a real submenu and stays on 'root'.
  const [view, setView] = useState<'root' | 'mcp'>('root');
  // iOS dismisses the file picker as soon as the prompt regains focus (the
  // keyboard returns instead), so choosing the picker skips the composer
  // focus restore every other selection gets.
  const filePickerOpenedRef = useRef(false);
  const triggerLabel =
    onAddAttachment || onScheduleSend
      ? t('sessions.addAttachmentMenu', 'Add attachment')
      : t('session.mcp.title', 'MCP servers');

  const mcpServers = mcp?.servers ?? [];
  const missingServerIds = mcp?.missingServerIds ?? [];
  const hasMcp =
    Boolean(mcp) &&
    (mcpServers.length > 0 ||
      missingServerIds.length > 0 ||
      Boolean(mcp?.followDefault && !mcp.followDefault.active));
  if (!onAddAttachment && !hasMcp && !onScheduleSend) {
    return null;
  }

  const triggerSize =
    !isLanding && isMobile ? 'calc(var(--spacing) * 9)' : 'calc(var(--spacing) * 7)';
  const plusClassName = stylex.props(isMobile ? styles.plusLarge : styles.plusSmall).className;
  const selectedCount = mcp
    ? mcp.selectedIds.filter((id) => mcpServers.some((server) => server.id === id)).length
    : 0;
  const mcpLabel =
    mcp?.menuLabel ??
    (selectedCount > 0
      ? t('session.mcp.selectedCount', { count: selectedCount })
      : t('session.mcp.selectedNone'));

  const scheduleDisabled = Boolean(scheduleFeatureReason || scheduleDisabledReason);
  const scheduleItem = onScheduleSend ? (
    <Menu.Item
      icon={Clock}
      onClick={onScheduleSend}
      disabled={scheduleDisabled}
      xstyle={[styles.item, isMobile && styles.itemMobile]}
    >
      {scheduleFeatureReason ? (
        <WorkspaceFeatureReasonText reason={scheduleFeatureReason} />
      ) : (
        t('scheduledMessage.menu')
      )}
    </Menu.Item>
  ) : null;

  // A disabled menu row does not receive pointer events, so a `title` on it can
  // never show. Keep the row disabled and put the hover target on a wrapper that
  // owns the same box; the tooltip then explains the state without making the
  // command clickable.
  const scheduleEntry =
    scheduleItem && scheduleDisabled && !scheduleFeatureReason ? (
      <Tooltip.Root>
        <Tooltip.Trigger delay={0} render={<div />}>
          {scheduleItem}
        </Tooltip.Trigger>
        <Tooltip.Content side="right">{scheduleDisabledReason}</Tooltip.Content>
      </Tooltip.Root>
    ) : (
      scheduleItem
    );

  return (
    <Menu.Root
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) filePickerOpenedRef.current = false;
        // Always reopen at the root level; a stale pushed panel would hide the
        // upload actions behind a back row.
        if (!nextOpen) setView('root');
      }}
    >
      <Menu.Trigger
        render={
          <Button
            type="button"
            variant={isSheet ? 'secondary' : 'ghost'}
            icon
            disabled={disabled}
            aria-label={triggerLabel}
            width={triggerSize}
            height={triggerSize}
            xstyle={[styles.trigger, isSheet && styles.sheetTrigger]}
          >
            <Plus strokeWidth={1.5} className={plusClassName} />
          </Button>
        }
      >
        <Button
          type="button"
          variant={isSheet ? 'secondary' : 'ghost'}
          icon
          disabled={disabled}
          aria-label={triggerLabel}
          width={triggerSize}
          height={triggerSize}
          xstyle={[styles.trigger, isSheet && styles.sheetTrigger]}
        >
          <Plus strokeWidth={1.5} className={plusClassName} />
        </Button>
      </Menu.Trigger>
      <Menu.Content
        align="start"
        side={menuSide}
        finalFocus={() => !filePickerOpenedRef.current}
        /* Size to the widest item (`w-max`) so short attachment labels don't
           leave a wide blank gutter; a small floor keeps it from
           collapsing too narrow. The pushed MCP panel needs room for server
           names, so it takes its own floor and ceiling. */
        minWidth={view === 'mcp' ? undefined : isMobile ? 160 : 140}
        xstyle={view === 'mcp' ? styles.mcpContent : styles.content}
      >
        {view === 'mcp' && mcp ? (
          // Keyed so the panel swap replays the slide: the pushed level enters
          // from the right, the root returns from the left.
          <div key="mcp" {...stylex.props(styles.panelFromRight)}>
            <Menu.Item
              xstyle={[styles.item, isMobile && styles.itemMobile, styles.back]}
              closeOnClick={false}
              onClick={() => setView('root')}
              icon={ChevronLeft}
            >
              {t('session.mcp.title')}
            </Menu.Item>
            <Menu.Separator />
            <McpServerItems mcp={mcp} isMobile={isMobile} />
          </div>
        ) : (
          <div key="root" {...stylex.props(styles.panelFromLeft)}>
            {onAddAttachment ? (
              <Menu.Item
                onClick={() => {
                  filePickerOpenedRef.current = true;
                  onAddAttachment();
                }}
                disabled={attachmentDisabled || !!attachmentFeatureReason}
                title={attachmentFeatureReason}
                xstyle={[styles.item, isMobile && styles.itemMobile]}
                icon={Paperclip}
              >
                {attachmentFeatureReason ? (
                  <WorkspaceFeatureReasonText reason={attachmentFeatureReason} />
                ) : (
                  triggerLabel
                )}
              </Menu.Item>
            ) : null}
            {scheduleEntry}
            {hasMcp && mcp ? (
              <>
                {onAddAttachment || scheduleEntry ? <Menu.Separator /> : null}
                {isMobile ? (
                  <Menu.Item
                    xstyle={[styles.item, isMobile && styles.itemMobile]}
                    disabled={mcp.disabled}
                    closeOnClick={false}
                    onClick={() => setView('mcp')}
                    icon={Plug}
                    endContent={
                      <ChevronRight {...stylex.props(styles.chevron)} aria-hidden="true" />
                    }
                  >
                    {mcpLabel}
                  </Menu.Item>
                ) : (
                  <Menu.Submenu>
                    <Menu.SubmenuTrigger
                      xstyle={[styles.item, isMobile && styles.itemMobile]}
                      disabled={mcp.disabled}
                      icon={Plug}
                    >
                      {mcpLabel}
                    </Menu.SubmenuTrigger>
                    {/* `end` keeps the panel above a bottom-anchored composer toolbar;
                        `start` keeps a top-anchored schedule editor's panel downward. */}
                    <Menu.Content
                      align={menuSide === 'bottom' ? 'start' : 'end'}
                      sideOffset={8}
                      xstyle={styles.mcpContent}
                    >
                      <McpServerItems mcp={mcp} isMobile={isMobile} />
                    </Menu.Content>
                  </Menu.Submenu>
                )}
              </>
            ) : null}
          </div>
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

/** The multi-select rows themselves, shared by the desktop submenu and the
 *  mobile pushed panel. Toggling keeps the menu open — that is the feedback. */
function McpServerItems({ mcp, isMobile }: { mcp: AttachmentAddMenuMcp; isMobile: boolean }) {
  const { t, i18n } = useTranslation();
  const missingServerIds = mcp.missingServerIds ?? [];
  const hasPresets = Boolean(mcp.followDefault || mcp.disableAll);
  const hasServers = mcp.servers.length > 0 || missingServerIds.length > 0;
  const footerHint =
    mcp.footerHint ?? (mcp.existingSession ? t('session.mcp.nextStartHint') : undefined);
  const selected = new Set(mcp.selectedIds);
  const toggle = (id: McpServerId, checked: boolean) => {
    mcp.onSelectedIdsChange(
      checked
        ? [...mcp.selectedIds.filter((selectedId) => selectedId !== id), id]
        : mcp.selectedIds.filter((selectedId) => selectedId !== id)
    );
  };

  const target = mcp.target;
  return (
    <>
      {target ? (
        <>
          <McpTargetHeader
            machineName={target.machineName}
            summary={summarizeMcpSelection(mcp.servers, mcp.selectedIds, target.availability)}
          />
          <Menu.Separator />
        </>
      ) : null}
      {mcp.followDefault ? (
        <Menu.CheckboxItem
          checked={mcp.followDefault.active}
          disabled={mcp.disabled}
          xstyle={isMobile && styles.checkboxMobile}
          closeOnClick={false}
          onCheckedChange={() => mcp.followDefault?.onSelect()}
        >
          <span {...stylex.props(styles.rowBody)}>
            <span {...stylex.props(styles.rowName, isMobile && styles.rowNameMobile)}>
              {t('schedules.mcp.followDefault', 'Follow default')}
            </span>
            {mcp.followDefault.detail ? (
              <span {...stylex.props(styles.rowDetail)}>{mcp.followDefault.detail}</span>
            ) : null}
          </span>
        </Menu.CheckboxItem>
      ) : null}
      {mcp.disableAll ? (
        <Menu.CheckboxItem
          checked={mcp.disableAll.active}
          disabled={mcp.disabled}
          xstyle={isMobile && styles.checkboxMobile}
          closeOnClick={false}
          onCheckedChange={() => mcp.disableAll?.onSelect()}
        >
          <span {...stylex.props(styles.rowBody)}>
            <span {...stylex.props(styles.rowName, isMobile && styles.rowNameMobile)}>
              {mcp.disableAll.label ?? t('schedules.mcp.disableAll', 'None (disable external MCP)')}
            </span>
            {mcp.disableAll.hint ? (
              <span {...stylex.props(styles.rowDetail, styles.fullHint)}>
                {mcp.disableAll.hint}
              </span>
            ) : null}
          </span>
        </Menu.CheckboxItem>
      ) : null}
      {hasPresets ? <Menu.Separator /> : null}
      {hasServers ? (
        <>
          {mcp.servers.map((server) => {
            const missingConnection = !server.connection;
            const opensServerSettings =
              missingConnection && !selected.has(server.id) && mcp.onOpenServer !== undefined;
            const description = describeMcpServer(server, i18n.language);
            const state = target?.availability.get(server.id);
            const detail = missingConnection
              ? t('schedules.mcp.missingConnection', 'No connection configured')
              : (description ??
                describeMcpConnection(server.connection) ??
                MCP_TRANSPORT_LABELS[server.transport]);
            return (
              <Menu.CheckboxItem
                key={server.id}
                title={target && !missingConnection ? detail : undefined}
                checked={selected.has(server.id)}
                disabled={mcp.disabled}
                xstyle={isMobile && styles.checkboxMobile}
                closeOnClick={opensServerSettings}
                onCheckedChange={(checked) => {
                  if (opensServerSettings) {
                    mcp.onOpenServer?.(server.id);
                    return;
                  }
                  toggle(server.id, checked === true);
                }}
              >
                <span {...stylex.props(styles.rowBody)}>
                  <span {...stylex.props(styles.rowLine)}>
                    <span {...stylex.props(styles.rowName, isMobile && styles.rowNameMobile)}>
                      {server.name}
                    </span>
                    {state && target && !missingConnection ? (
                      <span
                        {...stylex.props(
                          styles.rowState,
                          mcpAvailabilityTone(state) === 'error' && styles.rowStateError,
                          mcpAvailabilityTone(state) === 'attention' && styles.rowStateAttention
                        )}
                        data-mcp-availability={state}
                      >
                        <McpAvailabilityDot state={state} />
                        {t(`settings.mcp.availability.${state}`)}
                      </span>
                    ) : null}
                  </span>
                  {missingConnection || !target ? (
                    <span
                      {...stylex.props(
                        styles.rowDetail,
                        !missingConnection && !description && styles.rowMono,
                        missingConnection && styles.rowWarning
                      )}
                    >
                      {detail}
                    </span>
                  ) : null}
                </span>
              </Menu.CheckboxItem>
            );
          })}
          {missingServerIds.map((id) => (
            <Menu.CheckboxItem
              key={`missing:${id}`}
              checked={selected.has(id)}
              disabled={mcp.disabled}
              xstyle={isMobile && styles.checkboxMobile}
              closeOnClick={false}
              onCheckedChange={(checked) => toggle(id, checked === true)}
            >
              <span {...stylex.props(styles.rowBody)}>
                <span
                  {...stylex.props(
                    styles.rowName,
                    styles.rowMono,
                    isMobile && styles.rowNameMobile
                  )}
                >
                  {id}
                </span>
                <span {...stylex.props(styles.rowDetail, styles.rowWarning)}>
                  {t('schedules.mcp.removedServer', 'Removed from workspace')}
                </span>
              </span>
            </Menu.CheckboxItem>
          ))}
          {footerHint ? (
            <>
              <Menu.Separator />
              <p {...stylex.props(styles.hint)}>{footerHint}</p>
            </>
          ) : null}
        </>
      ) : (
        <p {...stylex.props(styles.emptyNote)}>
          {t('schedules.mcp.empty', 'No MCP servers configured in this workspace.')}
        </p>
      )}
      {mcp.onManageMcp ? (
        <>
          <Menu.Separator />
          <Menu.Item
            icon={Settings2}
            xstyle={[styles.item, isMobile && styles.itemMobile]}
            onClick={mcp.onManageMcp}
          >
            {t('workspace.projects.defaultMcp.manage', 'Manage MCP servers')}
          </Menu.Item>
        </>
      ) : null}
    </>
  );
}

/**
 * The machine, once, and what is known of the selection on it: how many the
 * machine listed recently, how many it reported a problem with, and how many
 * nothing is known about. Unknown is never folded into "not available".
 */
function McpTargetHeader({
  machineName,
  summary,
}: {
  machineName: string;
  summary: ReturnType<typeof summarizeMcpSelection>;
}) {
  const { t } = useTranslation();
  const { selectedCount, availableCount, issues, unknownCount } = summary;
  const parts: { key: string; state: McpAvailability; text: string }[] = [];
  if (availableCount > 0)
    parts.push({
      key: 'available',
      state: 'available',
      text: t('session.mcp.tally.available', { count: availableCount }),
    });
  if (issues.length > 0)
    parts.push({
      key: 'attention',
      state: 'needs_sign_in',
      text: t('session.mcp.tally.attention', { count: issues.length }),
    });
  if (unknownCount > 0)
    parts.push({
      key: 'unknown',
      state: 'not_reported',
      text: t('session.mcp.tally.unknown', { count: unknownCount }),
    });
  return (
    <div {...stylex.props(styles.target)} data-mcp-target>
      <span {...stylex.props(styles.targetMachine)}>
        {t('session.mcp.targetMachine', { machine: machineName })}
      </span>
      {selectedCount === 0 ? (
        <span>{t('session.mcp.selectedNone')}</span>
      ) : unknownCount === selectedCount ? (
        <span data-mcp-tally="unknown-only">
          {t('session.mcp.tally.allUnknown', { count: selectedCount })}
        </span>
      ) : (
        <span {...stylex.props(styles.tally)} data-mcp-tally="mixed">
          {parts.map((part) => (
            <span key={part.key} {...stylex.props(styles.tallyItem)} data-mcp-tally-part={part.key}>
              <McpAvailabilityDot state={part.state} />
              {part.text}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

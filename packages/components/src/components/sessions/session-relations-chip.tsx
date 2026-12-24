import { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { ScrollArea } from '@lody/ui/scroll-area';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { CircleStop, GitBranchPlus, MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  getSessionLaunchConfigLegacyFields,
  hasUnseenFailedLatestTurn,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { useBotProfileForSession } from '@/hooks/use-workspace-bots-catalog';

import { getAgentMetaByIdAtomFamily } from '@/atoms/agents';
import { allActiveSessionsAtom } from '@/atoms/doc-meta';
import { sessionLiveStatusAtomFamily } from '@/atoms/presence';
import { BotAuthorAvatar } from '@/components/ai-gui/message-author-identity';
import { AgentIcon } from '@/components/icons/agent-icon';
import { SessionRowStatusIndicator } from '@/components/sidebar-row-shared';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  buildSessionRelationTree,
  countSessionRelationTree,
  hasSessionRelations,
  type SessionRelationTreeNode,
} from '@/lib/session-relation-tree';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { StaticWorkingMark, useWorkingHandOver } from '@/ui/working-status-mark';
import type { EffectiveSessionActivitySummary } from './session-list-rows';
import { PopoverActionChip } from './info-chip';
import { useOpenParentConversationPicker } from './parent-conversation-picker-dialog';

// Branches meet a 28px pill's centre (2px gap + 2px row inset + 14px); the
// trunk runs under the parent's agent icon (2px inset + 8px padding + 7px).
const ROW_CENTER = '18px';
const TRUNK_INSET = '17px';

const styles = stylex.create({
  relationRow: { display: 'flex', minWidth: 0, gap: themeSpace[1] },
  children: { marginLeft: TRUNK_INSET },
  child: { position: 'relative', paddingLeft: themeSpace[4], paddingTop: '2px' },
  trunk: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: '1px',
    backgroundColor: themeColors.border,
  },
  branch: {
    position: 'absolute',
    left: 0,
    top: ROW_CENTER,
    height: '1px',
    width: themeSpace[3],
    backgroundColor: themeColors.border,
  },
  /** The last child turns the trunk into a rounded elbow instead of a T. */
  elbow: {
    position: 'absolute',
    left: 0,
    top: 0,
    height: ROW_CENTER,
    width: themeSpace[3],
    borderLeftWidth: '1px',
    borderBottomWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    borderTopWidth: 0,
    borderRightWidth: 0,
    borderBottomLeftRadius: '6px',
  },
  pill: {
    display: 'flex',
    height: themeSpace[7],
    minWidth: '18ch',
    flex: '1 1 0%',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    borderWidth: 0,
    paddingInline: themeSpace[2],
    textAlign: 'left',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
    outlineOffset: '-1px',
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  panelRow: {
    width: '100%',
    minWidth: 0,
    flex: 'none',
    color: colors.label,
    height: themeSpace[8],
  },
  settledRow: {
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
      ':focus-visible': colors.label,
    },
  },
  settledAgent: { color: colors.tertiaryLabel },
  current: {
    backgroundColor: 'hsl(var(--foreground) / 0.1)',
    color: themeColors.foreground,
    fontWeight: themeFontWeight.medium,
  },
  other: {
    backgroundColor: {
      default: 'hsl(var(--muted-foreground) / 0.04)',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.12)' },
    },
    color: {
      default: themeColors.mutedForeground,
      '@media (hover: hover)': { ':hover': themeColors.foreground },
    },
  },
  agent: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  title: {
    minWidth: 0,
    width: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: themeSpace[9],
    paddingBlock: space[1],
    paddingInlineStart: space[4],
    paddingInlineEnd: space[1.5],
    flexWrap: 'wrap',
  },
  label: { fontSize: text.footnoteSize, color: colors.secondaryLabel },
  /** Muted until reached for; the confirmation carries the warning. */
  headerActions: { display: 'flex', alignItems: 'center', gap: space[1] },
  editParent: {
    gap: space[1],
    color: { default: colors.secondaryLabel, ':hover': colors.label },
  },
  stop: {
    gap: space[1],
    // Button's `xstyle` accepts only flat conditions, not nested `@media`.
    color: { default: colors.secondaryLabel, ':hover': colors.destructive },
  },
  stopIcon: { width: 12, height: 12, flexShrink: 0 },
  confirmation: { display: 'flex', flexDirection: 'column', gap: space[3], maxWidth: 320 },
  actions: { display: 'flex', justifyContent: 'flex-end', gap: space[2] },
  status: {
    marginInline: space[2],
    marginBottom: space[1],
    paddingBlock: space[1.5],
    paddingInline: space[2],
    borderRadius: themeRadius.md,
    backgroundColor: 'hsl(var(--muted-foreground) / 0.08)',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  error: { padding: space[2], fontSize: text.footnoteSize, color: colors.destructive },
  tree: {
    maxHeight: 320,
    overflowY: 'auto',
    paddingInline: space[1.5],
    paddingBottom: space[1.5],
  },
  scroll: { minWidth: 0, width: '100%' },
  hiddenTrack: { display: 'none' },
  row: { display: 'flex', gap: space[1], padding: '2px' },
  fade: (left: string, right: string) => ({
    maskImage: `linear-gradient(to right, transparent, black ${left}, black calc(100% - ${right}), transparent)`,
  }),
});

/**
 * Whether the current Session sits in an opened-by tree worth showing. A
 * boolean selection, so the page re-renders only when that answer flips —
 * never for a related Session's status churn.
 */
export function useHasSessionRelations(sessionId: SessionId): boolean {
  const hasRelationsAtom = useMemo(
    () =>
      selectAtom(allActiveSessionsAtom, (sessions) =>
        hasSessionRelations(buildSessionRelationTree(sessions, sessionId))
      ),
    [sessionId]
  );
  return useAtomValue(hasRelationsAtom);
}

/**
 * Info-bar chip for the opened-by relationship (`SessionMeta.openedBySessionId`,
 * written when `lody_session_create` runs inside a Session). The in-stream
 * creation cards scroll away with the conversation; this chip keeps the whole
 * tree — every ancestor and descendant — one click away. The tree is built
 * here, in the leaf.
 */
export function CurrentSessionRelationsChip({
  sessionId,
  readOnly = false,
  onOpenSession,
}: {
  sessionId: SessionId;
  readOnly?: boolean;
  onOpenSession: (target: SessionNavigationTarget) => void;
}) {
  const sessions = useAtomValue(allActiveSessionsAtom);
  const { setTreeCollaborationStopped } = useSessionActions();
  const openParentPicker = useOpenParentConversationPicker();
  const tree = useMemo(() => buildSessionRelationTree(sessions, sessionId), [sessions, sessionId]);
  const currentSession = useMemo(
    () => sessions.find((session) => session.id === sessionId) ?? null,
    [sessions, sessionId]
  );
  const canEditParent = Boolean(
    !readOnly && currentSession && !currentSession.parentSessionId && !currentSession.isArchived
  );
  return tree ? (
    <SessionRelationsChip
      key={tree.session.id}
      tree={tree}
      currentSessionId={sessionId}
      onOpenSession={onOpenSession}
      onSetCollaborationStopped={(stopped) => setTreeCollaborationStopped(tree.session.id, stopped)}
      onEditParent={
        canEditParent && currentSession
          ? () =>
              openParentPicker({
                sessionId: currentSession.id,
                sessionTitle: currentSession.title ?? '',
              })
          : undefined
      }
    />
  ) : null;
}

export function SessionRelationsChip({
  tree,
  currentSessionId,
  onOpenSession,
  defaultOpen,
  onSetCollaborationStopped,
  onEditParent,
}: {
  tree: SessionRelationTreeNode;
  currentSessionId: SessionId;
  onOpenSession: (target: SessionNavigationTarget) => void;
  /** Storybook/testing aid. */
  defaultOpen?: boolean;
  onSetCollaborationStopped?: (stopped: boolean) => Promise<void>;
  onEditParent?: () => void;
}) {
  const { t } = useTranslation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const inFlight = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const stopped = tree.session.collaborationStopped === true;
  const apply = async (next: boolean) => {
    if (inFlight.current || !onSetCollaborationStopped) return;
    inFlight.current = true;
    setPending(true);
    setError(false);
    try {
      await onSetCollaborationStopped(next);
      setConfirmOpen(false);
    } catch {
      setError(true);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return (
    <PopoverActionChip
      icon={MessagesSquare}
      label={t('sessions.relations.label', 'Related sessions')}
      // Everything in the tree except the current Session.
      value={String(countSessionRelationTree(tree) - 1)}
      defaultOpen={defaultOpen}
      content={
        <div>
          <div {...stylex.props(styles.header)}>
            <span {...stylex.props(styles.label)}>
              {t('sessions.relations.label', 'Related sessions')}
            </span>
            <div {...stylex.props(styles.headerActions)}>
              {onEditParent ? (
                <Button
                  size="mini"
                  variant="ghost"
                  xstyle={styles.editParent}
                  onClick={onEditParent}
                >
                  <GitBranchPlus aria-hidden="true" {...stylex.props(styles.stopIcon)} />
                  {t('sessions.relations.changeParent', 'Parent…')}
                </Button>
              ) : null}
              {onSetCollaborationStopped ? (
                stopped ? (
                  <Button
                    size="mini"
                    variant="secondary"
                    disabled={pending}
                    onClick={() => void apply(false)}
                  >
                    {t('sessions.relations.resumeCollaboration', 'Restore collaboration')}
                  </Button>
                ) : (
                  <Popover.Root
                    open={confirmOpen}
                    onOpenChange={(open) => {
                      if (!pending) setConfirmOpen(open);
                    }}
                  >
                    <Popover.Trigger
                      render={<Button size="mini" variant="ghost" xstyle={styles.stop} />}
                    >
                      <CircleStop aria-hidden="true" {...stylex.props(styles.stopIcon)} />
                      {t(
                        'sessions.relations.stopCollaboration',
                        'Stop all conversation collaboration'
                      )}
                    </Popover.Trigger>
                    <Popover.Content side="top" align="end" initialFocus={cancelRef}>
                      <div {...stylex.props(styles.confirmation)}>
                        <Popover.Title>
                          {t(
                            'sessions.relations.stopConfirmation',
                            'This will stop all conversations in the conversation tree.'
                          )}
                        </Popover.Title>
                        <Popover.Description>
                          {t(
                            'sessions.relations.stopDetails',
                            'Execution stays blocked until you restore collaboration. Offline machines stop after reconnecting.'
                          )}
                        </Popover.Description>
                        {error ? (
                          <p role="alert" {...stylex.props(styles.error)}>
                            {t(
                              'sessions.relations.controlFailed',
                              'Could not update the whole tree. Check the connection and update all machines, then retry.'
                            )}
                          </p>
                        ) : null}
                        <div {...stylex.props(styles.actions)}>
                          <Button
                            ref={cancelRef}
                            size="small"
                            variant="secondary"
                            disabled={pending}
                            onClick={() => setConfirmOpen(false)}
                          >
                            {t('sessions.relations.cancel', 'Cancel')}
                          </Button>
                          <Button
                            size="small"
                            variant="destructive"
                            disabled={pending}
                            onClick={() => void apply(true)}
                          >
                            {t('sessions.relations.confirm', 'Confirm')}
                          </Button>
                        </div>
                      </div>
                    </Popover.Content>
                  </Popover.Root>
                )
              ) : null}
            </div>
          </div>
          {stopped ? (
            <p role="status" {...stylex.props(styles.status)}>
              {t(
                'sessions.relations.stopped',
                'Collaboration stopped. Restore it here before continuing. Offline machines apply the stop after reconnecting.'
              )}
            </p>
          ) : null}
          {error && !confirmOpen ? (
            <p role="alert" {...stylex.props(styles.error)}>
              {t(
                'sessions.relations.controlFailed',
                'Could not update the whole tree. Check the connection and update all machines, then retry.'
              )}
            </p>
          ) : null}
          <div {...stylex.props(styles.tree)}>
            <RelationTreeRow
              node={tree}
              currentSessionId={currentSessionId}
              onOpenSession={onOpenSession}
            />
          </div>
        </div>
      }
    />
  );
}

/**
 * One row: the root Session, then its Tabs as equal pills beside it. Rows
 * opened from it hang below on a trunk whose ticks meet each row's centre.
 */
function RelationTreeRow({
  node,
  currentSessionId,
  onOpenSession,
}: {
  node: SessionRelationTreeNode;
  currentSessionId: SessionId;
  onOpenSession: (target: SessionNavigationTarget) => void;
}) {
  const rootId = node.session.id;
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const update = () => {
      const offset = Math.abs(viewport.scrollLeft);
      const remaining = viewport.scrollWidth - viewport.clientWidth - offset;
      const rtl = getComputedStyle(viewport).direction === 'rtl';
      const next = {
        left: rtl ? remaining > 1 : offset > 1,
        right: rtl ? offset > 1 : remaining > 1,
      };
      setEdges((previous) =>
        previous.left === next.left && previous.right === next.right ? previous : next
      );
    };
    update();
    const stopViewportResize = observeResizeOnAnimationFrame(viewport, update);
    const stopContentResize = observeResizeOnAnimationFrame(content, update);
    viewport.addEventListener('scroll', update, { passive: true });
    return () => {
      stopViewportResize();
      stopContentResize();
      viewport.removeEventListener('scroll', update);
    };
  }, []);
  const fadeProps = stylex.props(
    (edges.left || edges.right) &&
      styles.fade(edges.left ? '12px' : '0px', edges.right ? '12px' : '0px')
  );
  return (
    <div>
      <ScrollArea
        axis="horizontal"
        viewportRef={viewportRef}
        className={stylex.props(styles.scroll).className}
        viewportClassName={fadeProps.className}
        viewportStyle={fadeProps.style}
        scrollbarClassName={stylex.props(styles.hiddenTrack).className}
      >
        <div ref={contentRef} {...stylex.props(styles.relationRow, styles.row)}>
          <RelationPill
            session={node.session}
            target={{ sessionId: rootId }}
            isCurrent={rootId === currentSessionId}
            onOpenSession={onOpenSession}
          />
          {node.tabs.map((tab) => (
            <RelationPill
              key={tab.id}
              session={tab}
              target={{ sessionId: rootId, tabSessionId: tab.id }}
              isCurrent={tab.id === currentSessionId}
              onOpenSession={onOpenSession}
            />
          ))}
        </div>
      </ScrollArea>
      {node.children.length > 0 ? (
        // The trunk sits under the parent row's agent icon.
        <div {...stylex.props(styles.children)}>
          {node.children.map((child, index) => (
            <div key={child.session.id} {...stylex.props(styles.child)}>
              {index === node.children.length - 1 ? (
                <span aria-hidden="true" {...stylex.props(styles.elbow)} />
              ) : (
                <>
                  <span aria-hidden="true" {...stylex.props(styles.trunk)} />
                  <span aria-hidden="true" {...stylex.props(styles.branch)} />
                </>
              )}
              <RelationTreeRow
                node={child}
                currentSessionId={currentSessionId}
                onOpenSession={onOpenSession}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type RelationPillProps = {
  session: SessionMeta;
  target: SessionNavigationTarget;
  isCurrent: boolean;
  onOpenSession: (target: SessionNavigationTarget) => void;
};

function RelationPill(props: RelationPillProps) {
  const { session, isCurrent } = props;
  const live = useAtomValue(sessionLiveStatusAtomFamily(session.id));
  return (
    <SessionRelationButton
      {...props}
      activity={{
        isWorking: live != null,
        isWaitingPermission: live?.type === 'requestPermission',
        hasUnreadMessages: !isCurrent && sessionHasUnreadMessages(session),
        hasFailedTurn: !isCurrent && hasUnseenFailedLatestTurn(session),
      }}
    />
  );
}

/** The panel folds Tabs into a row. The relation tree shows each Tab separately. */
export function SessionRelationButton({
  activity,
  panelRow,
  session,
  target,
  isCurrent,
  onOpenSession,
}: RelationPillProps & {
  activity: Omit<EffectiveSessionActivitySummary, 'latestMessageAt'>;
  panelRow?: 'active' | 'settled';
}) {
  const { t } = useTranslation();
  const agentConfig = useAtomValue(getAgentMetaByIdAtomFamily(session.agentConfigId));
  const botProfile = useBotProfileForSession(session);
  const title =
    botProfile?.name || session.title?.trim() || t('sessions.untitled', 'Untitled session');
  const {
    isWaitingPermission: waiting,
    hasUnreadMessages: unread,
    hasFailedTurn: failedTurn,
  } = activity;
  const working = useWorkingHandOver(activity.isWorking, unread, failedTurn);
  return (
    <button
      type="button"
      title={title}
      aria-current={isCurrent ? 'page' : undefined}
      data-session-relation-row={session.id}
      data-scope-item={panelRow ? 'row' : undefined}
      data-id={panelRow ? session.id : undefined}
      onClick={() => onOpenSession(target)}
      {...stylex.props(
        styles.pill,
        isCurrent ? styles.current : styles.other,
        panelRow && styles.panelRow,
        panelRow === 'settled' && styles.settledRow
      )}
    >
      {botProfile ? (
        <BotAuthorAvatar avatarUrl={botProfile.avatarUrl} size="mini" />
      ) : (
        <AgentIcon
          cliType={session.cliType}
          agentType={session.agentType}
          env={agentConfig?.env ?? getSessionLaunchConfigLegacyFields(session)?.env}
          {...stylex.props(styles.agent, panelRow === 'settled' && styles.settledAgent)}
        />
      )}
      <span {...stylex.props(styles.title)}>{title}</span>
      {/* `waiting > working > failed > unread`, tested in that order. */}
      {panelRow && working && !waiting ? (
        <StaticWorkingMark label={t('sessions.working', 'Working')} />
      ) : (
        <SessionRowStatusIndicator
          isWaitingPermission={waiting}
          statusLabel={
            waiting ? t('sessions.waitingPermission', 'Waiting for permission') : undefined
          }
          isWorking={working}
          hasFailedTurn={failedTurn}
          hasUnreadMessages={unread}
        />
      )}
    </button>
  );
}

import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import {
  findUnresolvedTicketBlockers,
  getServerNow,
  resolveSessionPullRequestViews,
  type BotBoardDoc,
  type BotBoardFolderDoc,
  type BotBoardStatusCategory,
  type BotId,
  type BotTicketDoc,
  type SessionId,
  type SessionPullRequestView,
  type SessionStatus,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { Bot, Folder, GitPullRequest, Lock, Play, Undo2, User } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  acquireBotBoardsRoom,
  acquireBotTicketsRoom,
  peekBotBoardsRoom,
  peekBotTicketsRoom,
} from '@/lib/bot-flock-rooms';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotTicket } from '@/lib/workspace-catalog-write';
import { botSurface } from './bot-surface';

export interface TicketBlockerSummary {
  readonly id: string;
  readonly label: string;
}

export function resolveTicketBlockerSummaries(
  board: BotBoardDoc,
  ticket: BotTicketDoc,
  ticketsMap: Readonly<Record<string, BotTicketDoc>>
): TicketBlockerSummary[] {
  return findUnresolvedTicketBlockers(board, ticket, ticketsMap).map((id) => ({
    id,
    label: ticketsMap[id]?.title ?? id,
  }));
}

export function buildReverseBlockerIndex(
  board: BotBoardDoc,
  ticketsMap: Readonly<Record<string, BotTicketDoc>>
): Map<string, BotTicketDoc[]> {
  const completedStatusIds = new Set(
    board.statuses.filter((status) => status.category === 'completed').map((status) => status.id)
  );
  const index = new Map<string, BotTicketDoc[]>();
  for (const ticket of Object.values(ticketsMap)) {
    if (ticket.boardId !== board.id || completedStatusIds.has(ticket.statusId)) continue;
    const seenPrereqs = new Set<string>();
    for (const prereqId of ticket.prerequisiteIds) {
      if (prereqId === ticket.id || seenPrereqs.has(prereqId)) continue;
      seenPrereqs.add(prereqId);
      const bucket = index.get(prereqId);
      if (bucket) {
        bucket.push(ticket);
      } else {
        index.set(prereqId, [ticket]);
      }
    }
  }
  for (const bucket of index.values()) {
    bucket.sort((a, b) => a.createdAt - b.createdAt);
  }
  return index;
}

export function filterBoardTicketsByFolder(
  tickets: readonly BotTicketDoc[],
  folderId: string | null
): BotTicketDoc[] {
  if (!folderId) return [...tickets];
  return tickets.filter((ticket) => ticket.folderId === folderId);
}

const MAX_INLINE_BLOCKER_LABELS = 2;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingInline: space[1],
  },
  pillStrip: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    overflowX: 'auto',
    minWidth: 0,
  },
  boardPill: {
    appearance: 'none',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    paddingBlock: 2,
    paddingInline: space[2],
    whiteSpace: 'nowrap',
  },
  boardPillActive: {
    borderColor: colors.accent,
    backgroundColor: colors.background,
    color: colors.label,
    fontWeight: 600,
  },
  folderPillButton: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    paddingBlock: 2,
    paddingInline: space[2],
    whiteSpace: 'nowrap',
  },
  folderPillButtonActive: {
    borderColor: colors.label,
    backgroundColor: colors.selectedFill,
    color: colors.label,
    fontWeight: 600,
  },
  columns: {
    display: 'flex',
    alignItems: 'stretch',
    gap: space[2],
    overflowX: 'auto',
    paddingBottom: space[1],
    minWidth: 0,
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 240,
    maxWidth: 384,
    flex: '1 0 288px',
    paddingInline: space[2],
    paddingBottom: space[2],
    borderRadius: radius.large,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    transitionProperty: 'background-color, border-color',
    transitionDuration: duration.fast,
  },
  columnDropActive: {
    borderColor: colors.accent,
    backgroundColor: `color-mix(in oklab, ${colors.background}, ${colors.accent} 8%)`,
  },
  columnHeader: {
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingTop: space[2],
    paddingBottom: space[1],
    borderTopLeftRadius: radius.large,
    borderTopRightRadius: radius.large,
    backgroundColor: colors.background,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  columnHeaderDropActive: {
    backgroundColor: `color-mix(in oklab, ${colors.background}, ${colors.accent} 8%)`,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    flexShrink: 0,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotStarted: { backgroundColor: colors.accent },
  statusDotCompleted: { backgroundColor: colors.success },
  statusDotWarning: { backgroundColor: colors.warning },
  count: {
    marginInlineStart: 'auto',
    fontWeight: 500,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    padding: space[2],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    cursor: 'grab',
  },
  cardDeferred: {
    contentVisibility: 'auto',
    containIntrinsicBlockSize: 'auto 96px',
  },
  cardDragging: {
    opacity: 0.65,
    cursor: 'grabbing',
  },
  cardBlocked: {
    borderColor: colors.warning,
  },
  cardTopRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
    minWidth: 0,
  },
  cardTopControls: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    marginInlineStart: 'auto',
    flexShrink: 0,
  },
  cardMainRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[1.5],
    minWidth: 0,
  },
  cardStatusDotWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    height: text.subheadlineLeading,
    flexShrink: 0,
  },
  cardTitle: {
    margin: 0,
    minWidth: 0,
    flex: 1,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  depRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 4,
    minWidth: 0,
  },
  bottomRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    paddingBlock: 1,
    paddingInline: 6,
    borderRadius: radius.full,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    maxWidth: '100%',
  },
  pillWarning: {
    borderColor: colors.warning,
    color: colors.warning,
  },
  blockerChip: {
    display: 'inline-block',
    maxWidth: 140,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingBlock: 1,
    paddingInline: 5,
    borderRadius: radius.small,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  sessionPillButton: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 1,
    paddingInline: 6,
    borderRadius: radius.full,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
    cursor: 'pointer',
  },
  linkButton: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    padding: 0,
    margin: 0,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.accent,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
  },
  statusSelect: {
    minWidth: 0,
    maxWidth: 112,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.small,
    paddingBlock: 1,
    paddingInline: 4,
  },
  emptyCol: {
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    paddingBlock: space[3],
    textAlign: 'center',
  },
});

const statusDotStyle = (category: BotBoardStatusCategory) =>
  category === 'started'
    ? styles.statusDotStarted
    : category === 'completed'
      ? styles.statusDotCompleted
      : undefined;

const sessionStatusDotStyle = (status: SessionStatus | undefined) => {
  if (!status) return undefined;
  if (status.type === 'running' || status.type === 'initializing') return styles.statusDotStarted;
  if (status.type === 'requestPermission') return styles.statusDotWarning;
  return undefined;
};

function useBotBoardsAndTickets(botId: BotId | null | undefined) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [boardsMap, setBoardsMap] = useState<Readonly<Record<string, BotBoardDoc>>>(
    () => peekBotBoardsRoom(runtime, botId) ?? {}
  );
  const [ticketsMap, setTicketsMap] = useState<Readonly<Record<string, BotTicketDoc>>>(
    () => peekBotTicketsRoom(runtime, botId) ?? {}
  );

  useEffect(() => {
    if (!runtime || !botId) {
      setBoardsMap({});
      setTicketsMap({});
      return;
    }
    const peekBoards = peekBotBoardsRoom(runtime, botId);
    if (peekBoards) setBoardsMap(peekBoards);
    const peekTickets = peekBotTicketsRoom(runtime, botId);
    if (peekTickets) setTicketsMap(peekTickets);

    const boardsSub = acquireBotBoardsRoom(runtime, botId, setBoardsMap);
    const ticketsSub = acquireBotTicketsRoom(runtime, botId, setTicketsMap);
    return () => {
      boardsSub.release();
      ticketsSub.release();
    };
  }, [botId, runtime]);

  return { runtime, boardsMap, ticketsMap };
}

export function BotKanbanSection({
  botId,
  onOpenSession,
  onOpenPr,
  onSendCoordinatorPrompt,
}: {
  botId: BotId | null | undefined;
  onOpenSession: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
}) {
  const { t } = useTranslation();
  const { runtime, boardsMap, ticketsMap } = useBotBoardsAndTickets(botId);
  const allSessions = useAtomValue(allSessionsIncludingArchivedAtom);
  const liveStatuses = useAtomValue(sessionLiveStatusesAtom);
  const [selectedBoardId, setSelectedBoardId] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [dragTicketId, setDragTicketId] = useState<string | null>(null);
  const [dropStatusId, setDropStatusId] = useState<string | null>(null);

  const boards = useMemo(
    () => Object.values(boardsMap).sort((a, b) => a.createdAt - b.createdAt),
    [boardsMap]
  );

  const activeBoard = useMemo(
    () => boards.find((b) => b.id === selectedBoardId) ?? boards[0] ?? null,
    [boards, selectedBoardId]
  );

  const activeFolderId = useMemo(() => {
    if (!activeBoard || !selectedFolderId) return null;
    return activeBoard.folders.some((f) => f.id === selectedFolderId) ? selectedFolderId : null;
  }, [activeBoard, selectedFolderId]);

  const folderById = useMemo(() => {
    const map = new Map<string, BotBoardFolderDoc>();
    if (!activeBoard) return map;
    for (const folder of activeBoard.folders) {
      map.set(folder.id, folder);
    }
    return map;
  }, [activeBoard]);

  const sessionById = useMemo(() => {
    const map = new Map<string, (typeof allSessions)[number]>();
    for (const s of allSessions) map.set(s.id, s);
    return map;
  }, [allSessions]);

  const allBoardTickets = useMemo(() => {
    if (!activeBoard) return [];
    return Object.values(ticketsMap)
      .filter((ticket) => ticket.boardId === activeBoard.id)
      .sort((a, b) => a.createdAt - b.createdAt);
  }, [activeBoard, ticketsMap]);

  const boardTickets = useMemo(
    () => filterBoardTicketsByFolder(allBoardTickets, activeFolderId),
    [allBoardTickets, activeFolderId]
  );

  const reverseBlockerIndex = useMemo(
    () =>
      activeBoard
        ? buildReverseBlockerIndex(activeBoard, ticketsMap)
        : new Map<string, BotTicketDoc[]>(),
    [activeBoard, ticketsMap]
  );

  const sessionStatusLabel = useCallback(
    (status: SessionStatus | undefined): string => {
      switch (status?.type) {
        case 'running':
          return t('bot.board.sessionRunning', 'Running');
        case 'requestPermission':
          return t('bot.board.sessionWaiting', 'Needs approval');
        case 'initializing':
          return t('bot.board.sessionStarting', 'Starting');
        default:
          return t('bot.board.sessionIdle', 'Idle');
      }
    },
    [t]
  );

  const handleMoveStatus = useCallback(
    async (ticket: BotTicketDoc, nextStatusId: string) => {
      if (!runtime || !botId || ticket.statusId === nextStatusId) return;
      try {
        await writeWorkspaceBotTicket(
          { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer },
          botId,
          {
            ...ticket,
            statusId: nextStatusId,
            updatedAt: getServerNow(),
          }
        );
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t('bot.board.ticketUpdateFailed', 'Could not update ticket.')
        );
      }
    },
    [botId, runtime, t]
  );

  const handleRelease = useCallback(
    async (ticket: BotTicketDoc) => {
      if (!runtime || !botId) return;
      const released: BotTicketDoc = {
        ...ticket,
        dispatchState: 'idle',
        updatedAt: getServerNow(),
      };
      delete (released as { sessionId?: SessionId }).sessionId;
      try {
        await writeWorkspaceBotTicket(
          { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer },
          botId,
          released
        );
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t('bot.board.ticketReleaseFailed', 'Could not release ticket.')
        );
      }
    },
    [botId, runtime, t]
  );

  const handleDispatch = useCallback(
    (ticket: BotTicketDoc) => {
      if (!onSendCoordinatorPrompt) return;
      onSendCoordinatorPrompt(
        `Dispatch ticket ${ticket.id} on board ${ticket.boardId}: ${ticket.title}`
      );
    },
    [onSendCoordinatorPrompt]
  );

  if (!activeBoard) return null;

  return (
    <section {...stylex.props(styles.root)} data-bot-kanban-board={activeBoard.id}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.pillStrip)}>
          {boards.map((b) => (
            <button
              key={b.id}
              type="button"
              onClick={() => {
                setSelectedBoardId(b.id);
                setSelectedFolderId(null);
              }}
              {...stylex.props(styles.boardPill, b.id === activeBoard.id && styles.boardPillActive)}
            >
              {b.name}
            </button>
          ))}
        </div>

        {activeBoard.folders.length > 0 ? (
          <div {...stylex.props(styles.pillStrip)} data-kanban-folder-filters="true">
            <button
              type="button"
              aria-pressed={activeFolderId === null}
              data-kanban-folder-filter="all"
              onClick={() => setSelectedFolderId(null)}
              {...stylex.props(
                styles.folderPillButton,
                activeFolderId === null && styles.folderPillButtonActive
              )}
            >
              {t('bot.board.allFolders', 'All')}
            </button>
            {activeBoard.folders.map((folder) => {
              const active = activeFolderId === folder.id;
              return (
                <button
                  key={folder.id}
                  type="button"
                  aria-pressed={active}
                  data-kanban-folder-filter={folder.id}
                  onClick={() => setSelectedFolderId(folder.id)}
                  {...stylex.props(
                    styles.folderPillButton,
                    active && styles.folderPillButtonActive
                  )}
                >
                  {folder.icon ? (
                    <span aria-hidden="true">{folder.icon}</span>
                  ) : (
                    <Folder size={10} aria-hidden="true" />
                  )}
                  <span>{folder.label}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      <div {...stylex.props(styles.columns)}>
        {activeBoard.statuses.map((status) => {
          const columnTickets = boardTickets.filter((ticket) => ticket.statusId === status.id);
          const isDropActive = dropStatusId === status.id;
          return (
            <div
              key={status.id}
              data-kanban-column={status.id}
              onDragOver={(e) => {
                if (!dragTicketId) return;
                e.preventDefault();
                if (dropStatusId !== status.id) setDropStatusId(status.id);
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dropStatusId === status.id) setDropStatusId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const id = dragTicketId || e.dataTransfer.getData('text/plain');
                setDragTicketId(null);
                setDropStatusId(null);
                const dragged = id ? ticketsMap[id] : undefined;
                if (dragged && dragged.boardId === activeBoard.id) {
                  void handleMoveStatus(dragged, status.id);
                }
              }}
              {...stylex.props(styles.column, isDropActive && styles.columnDropActive)}
            >
              <div
                {...stylex.props(
                  styles.columnHeader,
                  isDropActive && styles.columnHeaderDropActive
                )}
              >
                <span {...stylex.props(styles.statusDot, statusDotStyle(status.category))} />
                <span>{status.label}</span>
                <span {...stylex.props(styles.count)}>{columnTickets.length}</span>
              </div>

              {columnTickets.length === 0 ? (
                <div {...stylex.props(styles.emptyCol)}>{t('bot.board.emptyColumn', 'Empty')}</div>
              ) : (
                columnTickets.map((ticket) => {
                  const blockers = resolveTicketBlockerSummaries(activeBoard, ticket, ticketsMap);
                  const reverseBlockers = reverseBlockerIndex.get(ticket.id) ?? [];
                  const folder = ticket.folderId ? folderById.get(ticket.folderId) : undefined;
                  const linkedSession = ticket.sessionId
                    ? sessionById.get(ticket.sessionId)
                    : undefined;
                  const liveStatus = ticket.sessionId
                    ? liveStatuses.get(ticket.sessionId)
                    : undefined;
                  const linkedPr = linkedSession
                    ? resolveSessionPullRequestViews(linkedSession)[0]
                    : undefined;
                  const canDispatch =
                    ticket.dispatchState === 'idle' &&
                    !ticket.sessionId &&
                    blockers.length === 0 &&
                    Boolean(onSendCoordinatorPrompt);
                  const canRelease = ticket.dispatchState !== 'idle' || Boolean(ticket.sessionId);
                  const isDragging = dragTicketId === ticket.id;
                  const hasBottomRow = Boolean(linkedSession || (linkedPr && onOpenPr) || folder);

                  return (
                    <article
                      key={ticket.id}
                      draggable
                      data-kanban-ticket={ticket.id}
                      data-blocked={blockers.length > 0 ? 'true' : undefined}
                      onDragStart={(e) => {
                        setDragTicketId(ticket.id);
                        e.dataTransfer.setData('text/plain', ticket.id);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        setDragTicketId(null);
                        setDropStatusId(null);
                      }}
                      {...stylex.props(
                        styles.card,
                        !isDragging && styles.cardDeferred,
                        isDragging && styles.cardDragging,
                        blockers.length > 0 && styles.cardBlocked
                      )}
                    >
                      <div {...stylex.props(styles.cardTopRow)}>
                        {ticket.assignee ? (
                          <span {...stylex.props(styles.pill)}>
                            {ticket.assignee === 'bot' ? (
                              <Bot size={10} aria-hidden="true" />
                            ) : (
                              <User size={10} aria-hidden="true" />
                            )}
                            <span>{ticket.assignee}</span>
                          </span>
                        ) : null}

                        <div {...stylex.props(styles.cardTopControls)}>
                          {canDispatch ? (
                            <Button
                              size="mini"
                              variant="ghost"
                              title={t('bot.board.dispatch', 'Dispatch')}
                              onClick={() => handleDispatch(ticket)}
                            >
                              <Play size={11} aria-hidden="true" />
                            </Button>
                          ) : null}
                          {canRelease ? (
                            <Button
                              size="mini"
                              variant="ghost"
                              title={t('bot.board.release', 'Release')}
                              onClick={() => void handleRelease(ticket)}
                            >
                              <Undo2 size={11} aria-hidden="true" />
                            </Button>
                          ) : null}
                          <select
                            aria-label={t('bot.board.ticketStatus', 'Ticket status')}
                            value={ticket.statusId}
                            onChange={(e) => void handleMoveStatus(ticket, e.target.value)}
                            {...stylex.props(styles.statusSelect)}
                          >
                            {activeBoard.statuses.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div {...stylex.props(styles.cardMainRow)}>
                        <span {...stylex.props(styles.cardStatusDotWrap)}>
                          <span
                            {...stylex.props(styles.statusDot, statusDotStyle(status.category))}
                            aria-hidden="true"
                          />
                        </span>
                        <p {...stylex.props(styles.cardTitle)}>{ticket.title}</p>
                      </div>

                      {blockers.length > 0 || reverseBlockers.length > 0 ? (
                        <div {...stylex.props(styles.depRow)}>
                          {blockers.length > 0 ? (
                            <>
                              <span
                                title={blockers.map((b) => b.label).join(', ')}
                                {...stylex.props(
                                  styles.pill,
                                  styles.pillWarning,
                                  botSurface.warningFill
                                )}
                              >
                                <Lock size={10} aria-hidden="true" />
                                {t('bot.board.blockedByCount', 'Blocked by {{count}}', {
                                  count: blockers.length,
                                })}
                              </span>
                              {blockers.slice(0, MAX_INLINE_BLOCKER_LABELS).map((blocker) => (
                                <span
                                  key={blocker.id}
                                  title={blocker.label}
                                  {...stylex.props(styles.blockerChip)}
                                >
                                  {blocker.label}
                                </span>
                              ))}
                              {blockers.length > MAX_INLINE_BLOCKER_LABELS ? (
                                <span
                                  title={blockers
                                    .slice(MAX_INLINE_BLOCKER_LABELS)
                                    .map((b) => b.label)
                                    .join(', ')}
                                  {...stylex.props(styles.blockerChip)}
                                >
                                  +{blockers.length - MAX_INLINE_BLOCKER_LABELS}
                                </span>
                              ) : null}
                            </>
                          ) : null}
                          {reverseBlockers.length > 0 ? (
                            <span
                              title={reverseBlockers.map((item) => item.title).join(', ')}
                              {...stylex.props(styles.pill)}
                            >
                              {t('bot.board.blocksCount', 'Blocks {{count}}', {
                                count: reverseBlockers.length,
                              })}
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      {hasBottomRow ? (
                        <div {...stylex.props(styles.bottomRow)}>
                          {linkedSession ? (
                            <button
                              type="button"
                              onClick={() => onOpenSession(linkedSession.id)}
                              {...stylex.props(styles.sessionPillButton)}
                            >
                              <span
                                {...stylex.props(
                                  styles.statusDot,
                                  sessionStatusDotStyle(liveStatus)
                                )}
                                aria-hidden="true"
                              />
                              <span>{sessionStatusLabel(liveStatus)}</span>
                            </button>
                          ) : null}
                          {linkedPr && linkedSession && onOpenPr ? (
                            <button
                              type="button"
                              onClick={() => onOpenPr(linkedSession.id, linkedPr)}
                              {...stylex.props(styles.linkButton)}
                            >
                              <GitPullRequest size={10} aria-hidden="true" />#{linkedPr.number}
                            </button>
                          ) : null}
                          {folder ? (
                            <span {...stylex.props(styles.pill)}>
                              {folder.icon ? (
                                <span aria-hidden="true">{folder.icon}</span>
                              ) : (
                                <Folder size={10} aria-hidden="true" />
                              )}
                              <span>{folder.label}</span>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

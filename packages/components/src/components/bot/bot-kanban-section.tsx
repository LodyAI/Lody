import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import {
  findUnresolvedTicketBlockers,
  getServerNow,
  resolveSessionPullRequestViews,
  type BotBoardDoc,
  type BotBoardStatusCategory,
  type BotId,
  type BotTicketDoc,
  type SessionId,
  type SessionPullRequestView,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { GitPullRequest, Lock, Play, Undo2 } from 'lucide-react';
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

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[1],
  },
  boardPills: {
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
  columns: {
    display: 'flex',
    gap: space[2],
    overflowX: 'auto',
    paddingBottom: space[1],
    minWidth: 0,
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 210,
    maxWidth: 260,
    flex: '1 0 210px',
    padding: space[2],
    borderRadius: radius.large,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  columnDropActive: {
    borderColor: colors.accent,
  },
  columnHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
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
  cardBlocked: {
    borderColor: colors.warning,
  },
  cardTitle: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  metaRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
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
    color: colors.secondaryLabel,
  },
  pillWarning: {
    borderColor: colors.warning,
    color: colors.warning,
  },
  linkButton: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    padding: 0,
    margin: 0,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    color: colors.accent,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
  },
  statusSelect: {
    minWidth: 0,
    maxWidth: 120,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.small,
    paddingBlock: 2,
    paddingInline: 4,
  },
  actionButtons: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  emptyCol: {
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    paddingBlock: space[2],
    textAlign: 'center',
  },
});

const statusDotStyle = (category: BotBoardStatusCategory) =>
  category === 'started'
    ? styles.statusDotStarted
    : category === 'completed'
      ? styles.statusDotCompleted
      : undefined;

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

  const sessionById = useMemo(() => {
    const map = new Map<string, (typeof allSessions)[number]>();
    for (const s of allSessions) map.set(s.id, s);
    return map;
  }, [allSessions]);

  const boardTickets = useMemo(() => {
    if (!activeBoard) return [];
    return Object.values(ticketsMap)
      .filter((ticket) => ticket.boardId === activeBoard.id)
      .sort((a, b) => a.createdAt - b.createdAt);
  }, [activeBoard, ticketsMap]);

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
        <div {...stylex.props(styles.boardPills)}>
          {boards.map((b) => (
            <button
              key={b.id}
              type="button"
              onClick={() => setSelectedBoardId(b.id)}
              {...stylex.props(styles.boardPill, b.id === activeBoard.id && styles.boardPillActive)}
            >
              {b.name}
            </button>
          ))}
        </div>
      </div>

      <div {...stylex.props(styles.columns)}>
        {activeBoard.statuses.map((status) => {
          const columnTickets = boardTickets.filter((ticket) => ticket.statusId === status.id);
          return (
            <div
              key={status.id}
              data-kanban-column={status.id}
              onDragOver={(e) => {
                if (!dragTicketId) return;
                e.preventDefault();
                if (dropStatusId !== status.id) setDropStatusId(status.id);
              }}
              onDragLeave={() => {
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
              {...stylex.props(
                styles.column,
                dropStatusId === status.id && styles.columnDropActive
              )}
            >
              <div {...stylex.props(styles.columnHeader)}>
                <span {...stylex.props(styles.statusDot, statusDotStyle(status.category))} />
                <span>{status.label}</span>
                <span {...stylex.props(styles.count)}>{columnTickets.length}</span>
              </div>

              {columnTickets.length === 0 ? (
                <div {...stylex.props(styles.emptyCol)}>{t('bot.board.emptyColumn', 'Empty')}</div>
              ) : (
                columnTickets.map((ticket) => {
                  const blockers = findUnresolvedTicketBlockers(activeBoard, ticket, ticketsMap);
                  const linkedSession = ticket.sessionId
                    ? sessionById.get(ticket.sessionId)
                    : undefined;
                  const liveStatus = ticket.sessionId
                    ? (liveStatuses.get(ticket.sessionId) ?? linkedSession?.status)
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
                      {...stylex.props(styles.card, blockers.length > 0 && styles.cardBlocked)}
                    >
                      <p {...stylex.props(styles.cardTitle)}>{ticket.title}</p>

                      {blockers.length > 0 || linkedSession || linkedPr || ticket.assignee ? (
                        <div {...stylex.props(styles.metaRow)}>
                          {blockers.length > 0 ? (
                            <span {...stylex.props(styles.pill, styles.pillWarning)}>
                              <Lock size={10} aria-hidden="true" />
                              {t('bot.board.blockedByCount', 'Blocked ({{count}})', {
                                count: blockers.length,
                              })}
                            </span>
                          ) : null}
                          {ticket.assignee ? (
                            <span {...stylex.props(styles.pill)}>{ticket.assignee}</span>
                          ) : null}
                          {linkedSession ? (
                            <button
                              type="button"
                              onClick={() => onOpenSession(linkedSession.id)}
                              {...stylex.props(styles.linkButton)}
                            >
                              {liveStatus?.type ?? 'idle'}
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
                        </div>
                      ) : null}

                      <div {...stylex.props(styles.actions)}>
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
                        <div {...stylex.props(styles.actionButtons)}>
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
                        </div>
                      </div>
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

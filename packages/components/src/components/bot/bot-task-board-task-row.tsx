import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { SessionPullRequestView } from '@lody/shared';
import {
  Check,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  EyeOff,
  FolderOpen,
  GitBranch,
  Laptop,
  MessagesSquare,
  Pencil,
  Play,
  RotateCcw,
  Users,
} from 'lucide-react';
import { memo, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  mergeSidebarGroupActivities,
  SessionRowStatusIndicator,
  SidebarRowEndSlot,
  summarizeSidebarGroupActivity,
} from '@/components/sidebar-row-shared';
import { useStableNow } from '@/hooks/use-stable-now';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { Menu } from '@/ui/menu';
import { StaticWorkingMark } from '@/ui/working-status-mark';
import { themeColors } from '../../style/theme-colors.stylex';
import { botSurface } from './bot-surface';
import {
  buildBotTaskMemberTree,
  isSafeExternalUrl,
  type BotTaskBoardRow,
  type BotTaskBoardSessionMember,
  type BotTaskConversationContext,
} from './bot-task-board-model';
import { BotTaskBoardPrStack } from './bot-task-board-pr-stack';
import { BotTaskBoardListRow, type BotTaskTreePlace } from './bot-task-board-row';

const NARROW_BOARD = '@container board (max-width: 440px)';

const styles = stylex.create({
  origin: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
    color: colors.secondaryLabel,
  },
  glyph: { flexShrink: 0 },
  handedOver: { flexShrink: 0, color: colors.tertiaryLabel },
  truncate: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  memberCount: {
    display: { default: 'inline-flex', [NARROW_BOARD]: 'none' },
    alignItems: 'center',
    gap: 3,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  detailActions: { display: 'flex', justifyContent: 'flex-end', gap: space[1] },
  fullUpdate: {
    whiteSpace: 'pre-wrap',
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  refs: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1.5] },
  ref: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    height: 22,
    paddingInline: 7,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    textDecoration: 'none',
  },
  refLink: {
    cursor: 'pointer',
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
  },
  conversations: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
  },
  conversation: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: 32,
    minWidth: 0,
    paddingInline: 10,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    textDecoration: 'none',
  },
  conversationLevel: (depth: number) => ({ paddingInlineStart: 10 + depth * 16 }),
  // Fixed, so status marks above and below line up.
  nestedTime: { minWidth: 28, textAlign: 'end' },
  conversationTitle: { flex: 1, fontWeight: 500 },
  role: { flexShrink: 0, maxWidth: '30%', color: colors.secondaryLabel },
  conversationMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    maxWidth: '45%',
    flexShrink: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  branch: { fontFamily: 'var(--font-mono, ui-monospace, monospace)' },
  branchPart: { display: { default: 'block', [NARROW_BOARD]: 'none' } },
  diffAdd: { color: themeColors.githubAddition },
  diffDel: { color: themeColors.githubDeletion },
});

const ORIGIN_ICONS = { local: FolderOpen, github: GitBranch, machine: Laptop } as const;

/**
 * The freshest update worth reading: structured WorkItem milestones first, then
 * the latest Bot message or child completion output. Returns no text when all
 * there is to say is the state, which the section and status mark already show.
 */
function useTaskUpdate(
  row: BotTaskBoardRow,
  conversationContext: BotTaskConversationContext | null
): { text: string | null; isError: boolean } {
  const { t } = useTranslation();
  const chatText = conversationContext?.latestText?.trim() || null;
  const progressNote = row.progressNote?.trim() || null;
  const summary = row.summary?.trim() || null;
  const hasFailure =
    row.sendState === 'failed' ||
    Boolean(row.hasFailedTurn) ||
    Boolean(conversationContext?.isError);
  const failedText = () => t('bot.board.statusFailed', 'Failed — open the conversation to inspect');

  switch (row.bucket) {
    case 'needsYou': {
      const pendingAction = row.pendingAction?.trim();
      if (pendingAction) return { text: pendingAction, isError: false };
      if (row.isWaitingPermission) {
        return {
          text: t('bot.board.statusPermission', 'Waiting for you to approve a request'),
          isError: false,
        };
      }
      if (row.stage === 'proposed') {
        return {
          text: t('bot.board.statusProposed', 'Proposed — confirm to start'),
          isError: false,
        };
      }
      return hasFailure
        ? { text: chatText || progressNote || summary || failedText(), isError: true }
        : { text: progressNote || chatText || summary, isError: false };
    }
    case 'working': {
      const initializing =
        row.liveStatus?.type === 'initializing' ? row.liveStatus.detail?.trim() || null : null;
      return { text: progressNote || initializing || chatText || summary, isError: false };
    }
    case 'review':
      return hasFailure && !progressNote && !summary
        ? { text: chatText || failedText(), isError: true }
        : { text: progressNote || summary || chatText, isError: false };
    case 'accepted':
      return { text: summary || progressNote || chatText, isError: false };
  }
}

type SessionStatusFlags = Pick<
  BotTaskBoardSessionMember,
  'isWorking' | 'isWaitingPermission' | 'hasUnreadMessages' | 'sendState'
> & { hasFailedTurn?: boolean };

const memberStatusFlags = (member: BotTaskBoardSessionMember): SessionStatusFlags => ({
  isWorking: member.isWorking,
  isWaitingPermission: member.isWaitingPermission,
  hasUnreadMessages: member.hasUnreadMessages,
  hasFailedTurn: member.hasUnseenFailedTurn,
  sendState: member.sendState,
});

/** A task without a conversation has only the stage its Bot reports. */
const taskStatusFlags = (row: BotTaskBoardRow): SessionStatusFlags[] =>
  row.members.length > 0 ? row.members.map(memberStatusFlags) : [row];

/**
 * The Sidebar's own trailing mark. The lead conversation speaks for the row; the
 * others it groups and the tasks folded under it add to that mark exactly as a
 * folded Sidebar row adds its hidden children.
 */
function TaskStatusMark({
  row,
  foldedRows,
  sectionSaysWorking,
}: {
  row: BotTaskBoardRow;
  foldedRows: readonly BotTaskBoardRow[];
  /** A task on its own under In progress needs no mark repeating the heading. */
  sectionSaysWorking: boolean;
}) {
  const [lead, ...others] = taskStatusFlags(row);
  return (
    <SidebarRowEndSlot
      sessionId={row.session?.id}
      isWorking={lead!.isWorking && !sectionSaysWorking}
      isWaitingPermission={lead!.isWaitingPermission}
      hasFailedTurn={lead!.hasFailedTurn}
      hasUnreadMessages={lead!.hasUnreadMessages}
      // The task's own request for the user, which no conversation status covers.
      needsAttention={[row, ...foldedRows].some(
        (task) => task.bucket === 'needsYou' && !task.isIgnored && !task.hasFailedTurn
      )}
      foldedChildrenActivity={mergeSidebarGroupActivities(
        summarizeSidebarGroupActivity(
          sectionSaysWorking ? others.map((flags) => ({ ...flags, isWorking: false })) : others
        ),
        summarizeSidebarGroupActivity(foldedRows.flatMap(taskStatusFlags))
      )}
    />
  );
}

const NO_FOLDED_ROWS: readonly BotTaskBoardRow[] = [];

export const ProjectTaskRow = memo(function ProjectTaskRow({
  row,
  tree,
  foldedRows = NO_FOLDED_ROWS,
  parentOrigin,
  conversationContext,
  getSessionHref,
  onOpenSession,
  onOpenPr,
  onJumpToMessage,
  onAcceptTasks,
  onCompleteStandalone,
  onIgnoreTask,
  onRestoreTask,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
}: {
  row: BotTaskBoardRow;
  tree?: BotTaskTreePlace;
  /** Every task hidden under this row while its tree is folded. */
  foldedRows?: readonly BotTaskBoardRow[];
  /** Where the parent task runs; a sub-task names its own place only when it differs. */
  parentOrigin?: BotTaskBoardRow['origin'];
  conversationContext: BotTaskConversationContext | null;
  getSessionHref: (sessionId: string) => string;
  onOpenSession: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onJumpToMessage?: (turnId: string) => void;
  onAcceptTasks?: (sessionIds: readonly string[]) => void;
  onCompleteStandalone?: (workItemId: string) => void;
  onIgnoreTask?: (row: BotTaskBoardRow) => void;
  onRestoreTask?: (row: BotTaskBoardRow) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
}) {
  const { t } = useTranslation();
  const now = useStableNow();
  const { text: update, isError } = useTaskUpdate(row, conversationContext);

  const title =
    row.workItemTitle?.trim() ||
    row.session?.title?.trim() ||
    t('sessions.untitled', 'Untitled task');
  const taskRef = `${title} [workItemId=${row.workItemId}]`;
  const isIgnored = Boolean(row.isIgnored);
  const isQuiet = isIgnored || row.bucket === 'accepted';
  const needsYou = !isIgnored && row.bucket === 'needsYou';
  const primarySessionId =
    row.session?.id ?? row.members[0]?.session.id ?? row.contextSessionId ?? null;
  const jumpTurnId = conversationContext?.turnId ?? null;
  const origin = row.origin ?? null;
  const nested = (tree?.depth ?? 0) > 0;
  const standsAlone = !nested && !tree?.childCount;
  const showOrigin = nested
    ? origin?.kind !== parentOrigin?.kind ||
      origin?.label !== parentOrigin?.label ||
      origin?.detail !== parentOrigin?.detail
    : !update;
  // A sub-task keeps to one line; ordinary progress waits in its details.
  const rowUpdate = !nested || isError || needsYou ? update : null;
  const OriginIcon = origin ? ORIGIN_ICONS[origin.kind] : null;
  const originTooltip = origin?.detail ? `${origin.label} · ${origin.detail}` : origin?.label;
  const linkedLabel =
    row.members.length > 1
      ? t('bot.board.linkedConversationsCount', 'Linked conversations ({{count}})', {
          count: row.members.length,
        })
      : undefined;

  const proposed = !isIgnored && row.stage === 'proposed';
  const canAdjust = proposed && onPrefillCoordinatorPrompt;
  const canIgnore = needsYou && onIgnoreTask;
  const more =
    canAdjust || canIgnore ? (
      <Menu.Root>
        <Menu.Trigger
          render={
            <Button
              icon
              size="mini"
              variant="ghost"
              aria-label={t('common.more', 'More')}
              data-bot-task-board-more={row.workItemId}
            />
          }
        >
          <Ellipsis size={14} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Content align="end">
          {canAdjust ? (
            <Menu.Item
              icon={Pencil}
              onClick={() =>
                onPrefillCoordinatorPrompt(
                  t('bot.board.adjustPromptPrefix', 'About {{task}}: ', { task: taskRef })
                )
              }
            >
              {t('bot.board.adjustTask', 'Adjust')}
            </Menu.Item>
          ) : null}
          {canIgnore ? (
            <Menu.Item
              icon={EyeOff}
              data-bot-task-board-ignore={row.workItemId}
              onClick={() => onIgnoreTask(row)}
            >
              {t('bot.board.ignore', 'Ignore')}
            </Menu.Item>
          ) : null}
        </Menu.Content>
      </Menu.Root>
    ) : null;

  // Starting sends a prompt immediately. Accepting also archives every linked
  // conversation. Show the full task and affected conversations before either.
  let decision: ReactNode = null;
  if (proposed && onSendCoordinatorPrompt) {
    decision = (
      <Popover.Close
        render={<Button size="small" variant="secondary" />}
        onClick={() =>
          onSendCoordinatorPrompt(
            t('bot.board.confirmStartPrompt', 'Confirm and start {{task}}.', { task: taskRef })
          )
        }
      >
        <Play size={14} aria-hidden="true" />
        {t('bot.board.confirmStart', 'Confirm & start')}
      </Popover.Close>
    );
  } else if (!isIgnored && row.bucket === 'review') {
    if (row.members.length > 0 && onAcceptTasks) {
      decision = (
        <Popover.Close
          render={<Button size="small" variant="secondary" />}
          onClick={() => onAcceptTasks(row.members.map((member) => member.session.id))}
        >
          <Check size={14} aria-hidden="true" />
          {t('bot.board.acceptAndArchive', 'Accept & archive chats')}
        </Popover.Close>
      );
    } else if (row.isStandalone && onCompleteStandalone) {
      decision = (
        <Popover.Close
          render={<Button size="small" variant="secondary" />}
          onClick={() => onCompleteStandalone(row.workItemId)}
        >
          <Check size={14} aria-hidden="true" />
          {t('bot.board.markDone', 'Done')}
        </Popover.Close>
      );
    }
  }

  const notes = [
    ...new Set([row.summary?.trim(), row.progressNote?.trim(), update].filter(Boolean)),
  ];
  const isDirect = row.collaborationMode === 'direct';
  const hasRefs = isDirect || row.externalRefs.length > 0;
  const hasConversations = row.members.length > 0 || Boolean(row.contextSessionId);
  const details =
    notes.length || hasRefs || hasConversations || decision ? (
      <>
        {origin && OriginIcon ? (
          <span {...stylex.props(styles.origin)} title={originTooltip}>
            <OriginIcon size={13} aria-hidden="true" {...stylex.props(styles.glyph)} />
            <span {...stylex.props(styles.truncate)}>{originTooltip}</span>
          </span>
        ) : null}
        {notes.map((note) => (
          <p key={note} data-text-selectable="" {...stylex.props(styles.fullUpdate)}>
            {note}
          </p>
        ))}
        {hasRefs ? (
          <div {...stylex.props(styles.refs)}>
            {isDirect ? (
              <span {...stylex.props(styles.ref)}>
                <Users size={11} aria-hidden="true" />
                {t('bot.board.directMode', 'Direct')}
              </span>
            ) : null}
            {row.externalRefs.map((ref) => {
              const refTitle = `${ref.kind}: ${ref.label ?? ref.uri}`;
              const label = <span {...stylex.props(styles.truncate)}>{ref.label ?? ref.kind}</span>;
              return isSafeExternalUrl(ref.uri) ? (
                <a
                  key={ref.uri}
                  href={ref.uri}
                  target="_blank"
                  rel="noreferrer"
                  title={refTitle}
                  {...stylex.props(styles.ref, styles.refLink)}
                >
                  {label}
                  <ExternalLink size={10} aria-hidden="true" {...stylex.props(styles.glyph)} />
                </a>
              ) : (
                <span key={ref.uri} title={refTitle} {...stylex.props(styles.ref)}>
                  {label}
                </span>
              );
            })}
          </div>
        ) : null}
        {hasConversations ? (
          <div
            data-bot-task-board-linked-conversations=""
            {...stylex.props(styles.conversations, botSurface.subtleFill)}
          >
            {row.members.length > 0 ? (
              buildBotTaskMemberTree(row.members).map(({ member, depth }) => (
                <MemberConversationLink
                  key={member.session.id}
                  member={member}
                  depth={depth}
                  taskTitle={title}
                  taskOriginLabel={origin?.label ?? null}
                  now={now}
                  href={getSessionHref(member.session.id)}
                  onOpen={onOpenSession}
                />
              ))
            ) : row.contextSessionId ? (
              <ConversationLink
                sessionId={row.contextSessionId}
                href={getSessionHref(row.contextSessionId)}
                onOpen={onOpenSession}
                data-bot-task-board-context-session-id={row.contextSessionId}
              >
                <span {...stylex.props(styles.truncate, styles.conversationTitle)}>
                  {t('bot.board.linkedContextConversation', 'Linked execution conversation')}
                </span>
              </ConversationLink>
            ) : null}
          </div>
        ) : null}
        {decision ? <div {...stylex.props(styles.detailActions)}>{decision}</div> : null}
      </>
    ) : null;

  const statusMark = isQuiet ? null : (
    <TaskStatusMark
      row={row}
      foldedRows={foldedRows}
      sectionSaysWorking={standsAlone && row.bucket === 'working'}
    />
  );
  const time =
    row.latestMessageAt > 0 ? (
      <span {...stylex.props(nested && styles.nestedTime)}>
        {formatCompactRelativeTime(row.latestMessageAt, now)}
      </span>
    ) : null;

  return (
    <BotTaskBoardListRow
      data-project-task-card={row.workItemId}
      data-bot-task-board-session-id={primarySessionId ?? undefined}
      data-bot-task-board-ignored={isIgnored ? '' : undefined}
      title={title}
      titleTooltip={update ? `${title}\n${update}` : title}
      quiet={isQuiet}
      mention={primarySessionId ? { sessionId: primarySessionId, title } : undefined}
      onOpen={primarySessionId ? () => onOpenSession(primarySessionId) : undefined}
      onLocate={jumpTurnId && onJumpToMessage ? () => onJumpToMessage(jumpTurnId) : undefined}
      locateTurnId={jumpTurnId ?? undefined}
      status={
        // The time starts a task's second line under its title; sub-tasks end on it instead.
        nested ? (
          <>
            {statusMark}
            {time}
          </>
        ) : (
          <>
            {time}
            {statusMark}
          </>
        )
      }
      context={
        showOrigin && origin && OriginIcon ? (
          <span
            {...stylex.props(styles.origin)}
            title={originTooltip}
            data-bot-task-origin={origin.kind}
          >
            <OriginIcon size={11} aria-hidden="true" {...stylex.props(styles.glyph)} />
            <span {...stylex.props(styles.truncate)}>{origin.label}</span>
          </span>
        ) : null
      }
      badge={
        row.isHandedOver ? (
          <span {...stylex.props(styles.handedOver)} data-bot-task-handed-over="">
            {t('bot.board.createdByYou', 'Created by you')}
          </span>
        ) : null
      }
      update={rowUpdate}
      updateTone={isIgnored ? 'default' : isError ? 'error' : needsYou ? 'strong' : 'default'}
      subEnd={
        row.pullRequests.length > 0 || linkedLabel ? (
          <>
            {linkedLabel ? (
              <span {...stylex.props(styles.memberCount)} title={linkedLabel}>
                <MessagesSquare size={11} aria-hidden="true" />
                {row.members.length}
              </span>
            ) : null}
            {row.pullRequests.length > 0 ? (
              <BotTaskBoardPrStack row={row} onOpenPr={onOpenPr} />
            ) : null}
          </>
        ) : null
      }
      more={more}
      actions={
        isIgnored && onRestoreTask ? (
          <Button
            size="mini"
            variant="ghost"
            data-bot-task-board-restore={row.workItemId}
            onClick={() => onRestoreTask(row)}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {t('bot.board.restore', 'Restore')}
          </Button>
        ) : null
      }
      details={details}
      detailsLabel={decision ? t('bot.board.reviewAction', 'Review') : undefined}
      tree={tree}
    />
  );
});

function ConversationLink({
  sessionId,
  depth = 0,
  href,
  title,
  onOpen,
  children,
  ...rest
}: {
  depth?: number;
  sessionId: string;
  href: string;
  title?: string;
  onOpen: (sessionId: string) => void;
  children: ReactNode;
  'data-bot-task-board-member-id'?: string;
  'data-bot-task-board-context-session-id'?: string;
}) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onOpen(sessionId);
  };
  return (
    <Popover.Close
      nativeButton={false}
      render={
        <a
          {...rest}
          href={href}
          title={title}
          onClick={handleClick}
          onDragStart={(event) =>
            startSessionMentionDrag(event, { sessionId, title, placeable: false })
          }
          {...stylex.props(
            styles.conversation,
            depth > 0 && styles.conversationLevel(depth),
            botSurface.subtleHover
          )}
        />
      }
    >
      {children}
      <ChevronRight
        size={13}
        aria-hidden="true"
        color={colors.tertiaryLabel}
        {...stylex.props(styles.glyph)}
      />
    </Popover.Close>
  );
}

function MemberConversationLink({
  member,
  depth,
  taskTitle,
  taskOriginLabel,
  now,
  href,
  onOpen,
}: {
  member: BotTaskBoardSessionMember;
  depth: number;
  taskTitle: string;
  taskOriginLabel: string | null;
  now: Date;
  href: string;
  onOpen: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const sessionTitle = member.session.title?.trim() || t('sessions.untitled', 'Untitled session');
  const branchName = member.session.branchName?.trim() || null;
  const diff = member.session.diffStats?.allChange ?? null;
  const memberOrigin =
    member.origin && member.origin.label !== taskOriginLabel ? member.origin.label : null;
  const place = [memberOrigin, branchName].filter(Boolean).join(' · ');

  return (
    <ConversationLink
      sessionId={member.session.id}
      depth={depth}
      href={href}
      title={[sessionTitle, place].filter(Boolean).join('\n')}
      onOpen={onOpen}
      data-bot-task-board-member-id={member.session.id}
    >
      {member.isWorking && !member.isWaitingPermission && member.sendState !== 'failed' ? (
        <StaticWorkingMark label={t('sessions.working', 'Working')} />
      ) : (
        <SessionRowStatusIndicator
          isWaitingPermission={member.isWaitingPermission}
          hasUnreadMessages={member.hasUnreadMessages}
          hasFailedTurn={member.hasUnseenFailedTurn}
          sendState={member.sendState}
        />
      )}
      {member.role ? (
        <span {...stylex.props(styles.truncate, styles.role)}>{member.role}</span>
      ) : null}
      <span {...stylex.props(styles.truncate, styles.conversationTitle)}>
        {!member.role && sessionTitle === taskTitle
          ? t('bot.board.linkedConversation', 'Linked conversation')
          : sessionTitle}
      </span>
      <span {...stylex.props(styles.conversationMeta)}>
        {place ? (
          <span {...stylex.props(styles.branchPart, styles.truncate, styles.branch)}>{place}</span>
        ) : null}
        {diff && diff.add + diff.del > 0 ? (
          <>
            <span {...stylex.props(styles.diffAdd)}>+{diff.add}</span>
            <span {...stylex.props(styles.diffDel)}>−{diff.del}</span>
          </>
        ) : null}
        {member.latestMessageAt > 0 ? (
          <span>{formatCompactRelativeTime(member.latestMessageAt, now)}</span>
        ) : null}
      </span>
    </ConversationLink>
  );
}

import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Plus, Settings2 } from 'lucide-react';
import type { SessionId } from '@lody/shared';
import { differenceInCalendarDays, format } from 'date-fns';
import { useInView } from 'framer-motion';
import { useMemo, useRef, type ReactNode } from 'react';
import { useConversationTail } from '@/hooks/use-conversation-view';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useStableNow } from '@/hooks/use-stable-now';
import { latestBotMessagePreview } from './bot-stream-model';
import { useTranslation } from 'react-i18next';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeRadius } from '../../style/theme-scale.stylex';
import { sidebarSurface } from '../sidebar-surface';
import { SIDEBAR_GROUP_LABEL_CLASS, SIDEBAR_ROW_TEXT_CLASS } from '../sidebar-row-shared';
import type { BotTaskBoardBucket } from './bot-task-board-model';
import { LodyBotIcon } from './bot-icon-svg';
import { BotSidebarAvatar } from './lody-bot-icon';

export type BotNavigationConversation = {
  readonly id: string;
  readonly title: string;
  readonly bucket: BotTaskBoardBucket;
  readonly latestMessageAt?: number;
};

export type BotNavigationItem = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly previewSessionId?: SessionId;
  /** Latest message when the conversation has no Session of its own to read. */
  readonly preview?: { readonly text: string; readonly at: number };
  readonly avatarUrl?: string | null;
  readonly ownerLabel?: string;
  readonly canManage?: boolean;
  readonly badgeCount?: number;
  readonly turnState?: 'working' | 'blocked' | 'sleeping';
  readonly userActionRequired?: string;
  /** Every conversation it hosts, most urgent first and finished ones last. */
  readonly conversations: readonly BotNavigationConversation[];
};

type BotRowActions = {
  readonly selectedBotId: string | null;
  /** Beside Today each Bot lists its conversations, so they can be dragged into the notes. */
  readonly showConversations: boolean;
  /** Suppresses inline conversations under the selected Bot when the sidebar Sessions section already lists them. */
  readonly excludeSelectedBotConversations?: boolean;
  readonly onSelectBot: (botId: string) => void;
  readonly onEditBot: (botId: string) => void;
  readonly onOpenConversation: (botId: string, sessionId: string) => void;
};

export function BotNavigationList({
  primary,
  personal,
  team,
  colleagues = [],
  onCreatePrimary,
  onCreateBot,
  ...actions
}: {
  primary: BotNavigationItem | null;
  personal: readonly BotNavigationItem[];
  team: readonly BotNavigationItem[];
  colleagues?: readonly BotNavigationItem[];
  onCreatePrimary: () => void;
  onCreateBot: (visibility: 'private' | 'workspace') => void;
} & BotRowActions) {
  const { t } = useTranslation();
  const newBotLabel = t('bot.specialist.createTitle', 'New Specialist Bot');
  const hasGroups = personal.length > 0 || team.length > 0;

  return (
    <div {...stylex.props(styles.root)} data-bot-navigation-list="">
      {primary ? (
        <BotRow item={primary} {...actions} />
      ) : (
        <div {...stylex.props(styles.empty)} data-bot-navigation-empty="">
          <span {...stylex.props(styles.emptyMark)}>
            <LodyBotIcon {...stylex.props(styles.emptyGlyph)} strokeWidth={1.5} />
          </span>
          <p {...stylex.props(styles.emptyTitle)}>
            {t('bot.navigation.emptyTitle', 'Create your main Bot')}
          </p>
          <p {...stylex.props(styles.emptyBody)}>
            {t('bot.navigation.emptyBody', 'Hand it work and it keeps every conversation moving.')}
          </p>
          <Button size="small" variant="primary" onClick={onCreatePrimary}>
            {t('bot.navigation.emptyAction', 'Create Bot')}
          </Button>
        </div>
      )}

      {personal.length > 0 ? (
        <BotGroup
          kind="specialist"
          label={t('bot.navigation.personal', 'Your Bots')}
          addLabel={newBotLabel}
          onAdd={() => onCreateBot('private')}
        >
          {personal.map((item) => (
            <BotRow key={item.id} item={item} {...actions} />
          ))}
        </BotGroup>
      ) : null}

      {team.length > 0 ? (
        <BotGroup
          kind="shared"
          label={t('bot.navigation.team', 'Team Bots')}
          addLabel={newBotLabel}
          onAdd={() => onCreateBot('workspace')}
        >
          {team.map((item) => (
            <BotRow key={item.id} item={item} {...actions} />
          ))}
        </BotGroup>
      ) : null}

      {colleagues.length > 0 ? (
        <BotGroup kind="colleague" label={t('bot.navigation.colleagues', 'Colleagues')}>
          {colleagues.map((item) => (
            <BotRow key={item.id} item={item} {...actions} />
          ))}
        </BotGroup>
      ) : null}

      {primary && !hasGroups ? (
        <button
          type="button"
          onClick={() => onCreateBot('private')}
          data-sidebar-specialist-bots-empty=""
          {...withClass(SIDEBAR_ROW_TEXT_CLASS, sidebarSurface.row, styles.addRow)}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{newBotLabel}</span>
        </button>
      ) : null}
    </div>
  );
}

function withClass(role: string | undefined, ...xstyle: stylex.StyleXStyles[]) {
  const props = stylex.props(...xstyle);
  return { ...props, className: [role, props.className].filter(Boolean).join(' ') };
}

function BotGroup({
  kind,
  label,
  addLabel,
  onAdd,
  children,
}: {
  kind: 'specialist' | 'shared' | 'colleague';
  label: string;
  addLabel?: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} {...{ [`data-sidebar-${kind}-bots`]: '' }}>
      <div {...stylex.props(styles.groupHeader)}>
        <h3 className={SIDEBAR_GROUP_LABEL_CLASS}>{label}</h3>
        {onAdd ? (
          <button
            type="button"
            title={addLabel}
            aria-label={addLabel}
            onClick={onAdd}
            {...{ [`data-sidebar-create-${kind}-bot`]: '' }}
            {...stylex.props(sidebarSurface.iconButton, styles.smallButton)}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function BotMessageTime({
  timestamp,
  editable,
}: {
  timestamp: string | number;
  editable?: boolean;
}) {
  const { t } = useTranslation();
  const now = useStableNow();
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const days = differenceInCalendarDays(now, date);
  const label =
    days === 0
      ? format(date, 'HH:mm')
      : days === 1
        ? t('chat.mobileHome.groupLabels.yesterday', 'Yesterday')
        : format(date, 'MM/dd');
  return (
    <time
      dateTime={date.toISOString()}
      {...stylex.props(styles.time, editable && styles.editableTime)}
    >
      {label}
    </time>
  );
}

function BotRowLines({
  item,
  blockedHint,
}: {
  item: BotNavigationItem;
  blockedHint?: string | null;
}) {
  const sessionId = item.previewSessionId;
  const { t } = useTranslation();
  const ref = useRef<HTMLSpanElement>(null);
  const visible = useInView(ref);
  // Only visible rows need a live tail. The child task list is unrelated to the chat preview.
  const { history, ready } = useSessionDoc(sessionId ?? ('' as SessionId), {
    enabled: visible && !!sessionId,
  });
  const { availableTurns } = useConversationTail(visible && sessionId ? history : null);
  const message = useMemo(() => latestBotMessagePreview(availableTurns), [availableTurns]);
  const timestamp = message?.timestamp ?? item.preview?.at;
  const preview = message
    ? message.body || t('scheduledMessage.attachment', 'Attachment')
    : item.preview
      ? item.preview.text || t('scheduledMessage.attachment', 'Attachment')
      : ready && history?.turnCount === 0
        ? t('sharing.empty', 'No messages yet')
        : '';
  return (
    <span ref={ref} {...stylex.props(styles.lines)}>
      <span {...stylex.props(styles.nameLine)}>
        <span {...stylex.props(styles.name)}>{item.name}</span>
        {item.ownerLabel ? <span {...stylex.props(styles.owner)}>{item.ownerLabel}</span> : null}
        {timestamp !== undefined ? (
          <BotMessageTime timestamp={timestamp} editable={item.canManage} />
        ) : null}
      </span>
      <span data-bot-message-preview="" {...stylex.props(styles.summary)}>
        {blockedHint ? <span {...stylex.props(styles.needsYou)}>{blockedHint}</span> : preview}
      </span>
    </span>
  );
}

function BotRow({
  item,
  selectedBotId,
  showConversations,
  excludeSelectedBotConversations,
  onSelectBot,
  onEditBot,
  onOpenConversation,
}: { item: BotNavigationItem } & BotRowActions) {
  const { t } = useTranslation();
  const active = item.id === selectedBotId;
  const needsYou = item.conversations.filter((row) => row.bucket === 'needsYou').length;
  const working = item.conversations.filter((row) => row.bucket === 'working').length;
  const orbitState =
    needsYou > 0 || item.turnState === 'blocked'
      ? 'blocked'
      : (item.turnState ?? (working > 0 ? 'working' : 'sleeping'));
  const blockedHint =
    item.turnState === 'blocked' && item.userActionRequired?.trim()
      ? item.userActionRequired.trim()
      : null;

  return (
    <div data-bot-navigation-row={item.id}>
      <div
        {...stylex.props(
          stylex.defaultMarker(),
          styles.row,
          active ? sidebarSurface.selected : sidebarSurface.hover
        )}
      >
        <button
          type="button"
          title={item.description || item.name}
          aria-current={active ? 'page' : undefined}
          data-bot-navigation-open={item.id}
          onClick={() => onSelectBot(item.id)}
          {...stylex.props(styles.main)}
        >
          <span
            data-bot-orbit-state={orbitState}
            {...stylex.props(
              styles.orbitWrap,
              orbitState === 'blocked' && styles.orbitBlocked,
              orbitState === 'working' && styles.orbitWorking
            )}
          >
            <svg
              width={36}
              height={36}
              viewBox="0 0 36 36"
              aria-hidden="true"
              {...stylex.props(styles.orbitRing, orbitState === 'working' && styles.orbitSpin)}
            >
              {Array.from({ length: 10 }, (_, i) => {
                const angle = (i / 10) * Math.PI * 2 - Math.PI / 2;
                const cx = 18 + Math.cos(angle) * 16.5;
                const cy = 18 + Math.sin(angle) * 16.5;
                const opacity =
                  orbitState === 'working'
                    ? 0.25 + ((i + 1) / 10) * 0.75
                    : orbitState === 'blocked'
                      ? 0.9
                      : 0.28;
                return (
                  <circle key={i} cx={cx} cy={cy} r={1.15} opacity={opacity} fill="currentColor" />
                );
              })}
            </svg>
            <BotSidebarAvatar avatarUrl={item.avatarUrl} active={active} size={36} />
            {orbitState === 'blocked' ? (
              <span aria-hidden="true" {...stylex.props(styles.orbitAttentionDot)} />
            ) : null}
            {item.badgeCount && item.badgeCount > 0 ? (
              <span data-bot-navigation-badge={item.id} {...stylex.props(styles.badge)}>
                {item.badgeCount > 99 ? '99+' : item.badgeCount}
              </span>
            ) : null}
          </span>
          <BotRowLines key={item.previewSessionId} item={item} blockedHint={blockedHint} />
        </button>
        {item.canManage ? (
          <button
            type="button"
            title={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
            aria-label={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
            data-sidebar-edit-specialist-bot={item.id}
            onClick={() => onEditBot(item.id)}
            {...stylex.props(sidebarSurface.iconButton, styles.smallButton, styles.edit)}
          >
            <Settings2 size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {showConversations &&
      !(excludeSelectedBotConversations && active) &&
      item.conversations.length > 0 ? (
        <ul
          aria-label={t('bot.navigation.conversations', 'Conversations of {{name}}', {
            name: item.name,
          })}
          {...stylex.props(styles.conversations)}
        >
          {item.conversations.map((conversation) => (
            <li key={conversation.id}>
              <button
                type="button"
                draggable
                title={conversation.title}
                data-bot-navigation-conversation={conversation.id}
                onDragStart={(event) =>
                  startSessionMentionDrag(event, {
                    sessionId: conversation.id,
                    title: conversation.title,
                    placeable: false,
                  })
                }
                onClick={() => onOpenConversation(item.id, conversation.id)}
                {...withClass(
                  SIDEBAR_ROW_TEXT_CLASS,
                  sidebarSurface.row,
                  sidebarSurface.snug,
                  sidebarSurface.hover,
                  styles.conversation
                )}
              >
                <span
                  aria-hidden="true"
                  {...stylex.props(
                    styles.dot,
                    conversation.bucket === 'needsYou' && styles.dotNeedsYou,
                    conversation.bucket === 'working' && styles.dotWorking,
                    conversation.bucket === 'accepted' && styles.dotDone
                  )}
                />
                <span {...stylex.props(sidebarSurface.title)}>{conversation.title}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const orbitSpinKeyframes = stylex.keyframes({
  '0%': { transform: 'rotate(0deg)' },
  '100%': { transform: 'rotate(360deg)' },
});

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[2] },
  orbitWrap: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 36,
    height: 36,
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  orbitRing: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
  },
  orbitSpin: {
    animationName: orbitSpinKeyframes,
    animationDuration: '1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  needsYou: { color: colors.warning, fontWeight: 500 },
  orbitBlocked: {
    color: colors.warning,
  },
  orbitWorking: {
    color: colors.accent,
  },
  orbitAttentionDot: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    width: 6,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.elevatedBackground,
    pointerEvents: 'none',
  },
  groupHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInlineStart: space[2],
    paddingInlineEnd: space[1],
    marginBottom: 2,
  },
  smallButton: { width: 22, height: 22 },
  row: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    borderRadius: themeRadius.md,
  },
  main: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexGrow: 1,
    minWidth: 0,
    minHeight: 56,
    paddingBlock: space[2],
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: 'inherit',
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
  },
  avatar: { position: 'relative', flexShrink: 0 },
  lines: { display: 'flex', flexDirection: 'column', gap: space[1], flexGrow: 1, minWidth: 0 },
  time: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  editableTime: {
    opacity: {
      default: 1,
      [stylex.when.ancestor(':hover')]: 0,
      [stylex.when.ancestor(':has(:focus-visible)')]: 0,
    },
  },
  nameLine: { display: 'flex', alignItems: 'baseline', gap: space[1.5], minWidth: 0 },
  name: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  owner: {
    flexShrink: 1,
    maxWidth: 72,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
  },
  summary: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minHeight: text.footnoteLeading,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  badge: {
    position: 'absolute',
    top: -3,
    insetInlineEnd: -4,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    minWidth: 18,
    height: 18,
    paddingInline: 5,
    borderRadius: radius.full,
    backgroundColor: themeColors.primary,
    color: themeColors.primaryForeground,
    fontSize: text.captionSize,
    fontWeight: 600,
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
  },
  edit: {
    position: 'absolute',
    top: space[2],
    insetInlineEnd: space[1],
    opacity: {
      default: 0,
      [stylex.when.ancestor(':has(:focus-visible)')]: 1,
      [stylex.when.ancestor(':hover')]: 1,
    },
  },
  conversations: {
    listStyle: 'none',
    margin: 0,
    paddingBlock: 2,
    paddingInlineStart: 38,
    paddingInlineEnd: 0,
  },
  conversation: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    borderWidth: 0,
    textAlign: 'start',
    cursor: 'pointer',
  },
  dot: {
    width: 6,
    height: 6,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.success,
  },
  dotNeedsYou: { backgroundColor: colors.warning },
  dotWorking: { backgroundColor: colors.accent },
  dotDone: { backgroundColor: colors.tertiaryLabel },
  addRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: 30,
    paddingBlock: space[1],
    borderWidth: 0,
    cursor: 'pointer',
    backgroundColor: 'transparent',
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[6],
    paddingInline: space[4],
    textAlign: 'center',
  },
  emptyMark: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 40,
    height: 40,
    borderRadius: radius.large,
    backgroundColor: 'hsl(var(--sidebar-accent))',
    color: colors.secondaryLabel,
  },
  emptyGlyph: { width: 20, height: 20 },
  emptyTitle: { margin: 0, fontWeight: 600, color: colors.label },
  emptyBody: {
    margin: 0,
    marginBottom: space[1],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
});

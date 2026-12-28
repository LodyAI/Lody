import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { ChevronDown, ChevronRight, Plus, Settings2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { themeColors } from '../../style/theme-colors.stylex';
import { sidebarSurface } from '../sidebar-surface';
import { SIDEBAR_GROUP_LABEL_CLASS, SIDEBAR_ROW_TEXT_CLASS } from '../sidebar-row-shared';
import type { BotTaskBoardBucket } from './bot-task-board-model';
import { LodyBotIcon } from './bot-icon-svg';
import { BotSidebarAvatar } from './lody-bot-icon';

export type BotNavigationConversation = {
  readonly id: string;
  readonly title: string;
  readonly bucket: BotTaskBoardBucket;
};

export type BotNavigationItem = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly avatarUrl?: string | null;
  readonly ownerLabel?: string;
  readonly canManage?: boolean;
  readonly badgeCount?: number;
  /** Open work, most urgent first. */
  readonly conversations: readonly BotNavigationConversation[];
};

type BotRowActions = {
  readonly selectedBotId: string | null;
  /** On a page beside the list a Bot unfolds, so its conversations can be dragged there. */
  readonly expandable: boolean;
  readonly onSelectBot: (botId: string) => void;
  readonly onEditBot: (botId: string) => void;
  readonly onOpenConversation: (botId: string, sessionId: string) => void;
};

export function BotNavigationList({
  primary,
  personal,
  team,
  onCreatePrimary,
  onCreateBot,
  ...actions
}: {
  primary: BotNavigationItem | null;
  personal: readonly BotNavigationItem[];
  team: readonly BotNavigationItem[];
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
          label={t('bot.navigation.personal', 'Personal Bots')}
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
  kind: 'specialist' | 'shared';
  label: string;
  addLabel: string;
  onAdd: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} {...{ [`data-sidebar-${kind}-bots`]: '' }}>
      <div {...stylex.props(styles.groupHeader)}>
        <h3 className={SIDEBAR_GROUP_LABEL_CLASS}>{label}</h3>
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
      </div>
      {children}
    </section>
  );
}

function BotRow({
  item,
  selectedBotId,
  expandable,
  onSelectBot,
  onEditBot,
  onOpenConversation,
}: { item: BotNavigationItem } & BotRowActions) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const active = item.id === selectedBotId;
  const unfolds = expandable && item.conversations.length > 0;
  const needsYou = item.conversations.filter((row) => row.bucket === 'needsYou').length;
  const working = item.conversations.filter((row) => row.bucket === 'working').length;
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div data-bot-navigation-row={item.id}>
      <div
        {...stylex.props(
          stylex.defaultMarker(),
          styles.row,
          active ? sidebarSurface.selected : sidebarSurface.hover
        )}
      >
        {unfolds ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={t('bot.navigation.conversations', 'Conversations of {{name}}', {
              name: item.name,
            })}
            onClick={() => setExpanded((current) => !current)}
            {...stylex.props(sidebarSurface.iconButton, styles.disclosure)}
          >
            <Chevron size={14} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          title={item.description || item.name}
          aria-current={active ? 'page' : undefined}
          data-bot-navigation-open={item.id}
          onClick={() => onSelectBot(item.id)}
          {...stylex.props(styles.main)}
        >
          <BotSidebarAvatar avatarUrl={item.avatarUrl} active={active} size={28} />
          <span {...stylex.props(styles.lines)}>
            <span {...stylex.props(styles.nameLine)}>
              <span {...withClass(SIDEBAR_ROW_TEXT_CLASS, styles.name)}>{item.name}</span>
              {item.ownerLabel ? (
                <span {...stylex.props(styles.owner)}>{item.ownerLabel}</span>
              ) : null}
            </span>
            <span {...stylex.props(styles.summary)}>
              {needsYou > 0 ? (
                <span {...stylex.props(styles.needsYou)}>
                  {t('bot.navigation.needsYou', '{{count}} waiting for you', { count: needsYou })}
                </span>
              ) : null}
              {needsYou > 0 && working > 0 ? ' · ' : null}
              {working > 0
                ? t('bot.navigation.working', '{{count}} in progress', { count: working })
                : null}
              {needsYou + working === 0 ? t('bot.navigation.idle', 'Nothing in progress') : null}
            </span>
          </span>
          {item.badgeCount && item.badgeCount > 0 ? (
            <span data-bot-navigation-badge={item.id} {...stylex.props(styles.badge)}>
              {item.badgeCount > 99 ? '99+' : item.badgeCount}
            </span>
          ) : null}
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
      {unfolds && expanded ? (
        <ul {...stylex.props(styles.conversations)}>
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
                    conversation.bucket === 'working' && styles.dotWorking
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

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[3] },
  groupHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInlineStart: space[2],
    paddingInlineEnd: space[1],
    marginBottom: 2,
  },
  smallButton: { width: 22, height: 22 },
  row: { display: 'flex', alignItems: 'center', borderRadius: radius.medium },
  disclosure: { width: 22, height: 32, marginInlineStart: 2 },
  main: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexGrow: 1,
    minWidth: 0,
    paddingBlock: space[1.5],
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
  },
  lines: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 },
  nameLine: { display: 'flex', alignItems: 'baseline', gap: space[1.5], minWidth: 0 },
  name: {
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
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  needsYou: { color: colors.warning, fontWeight: 500 },
  badge: {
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
    marginInlineEnd: space[1],
    opacity: {
      default: 0,
      ':focus-visible': 1,
      [stylex.when.ancestor(':hover')]: 1,
    },
  },
  conversations: {
    listStyle: 'none',
    margin: 0,
    paddingBlock: 2,
    paddingInlineStart: 24,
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
  addRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[1.5],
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

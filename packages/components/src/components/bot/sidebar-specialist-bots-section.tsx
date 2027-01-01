import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ChevronDown, ChevronRight, Globe, Plus, Settings2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { themeColors } from '../../style/theme-colors.stylex';
import { botSurface } from './bot-surface';
import { BotSidebarAvatar } from './lody-bot-icon';

const STORAGE_KEY = 'lody-sidebar-specialist-bots-collapsed';
const SHARED_STORAGE_KEY = 'lody-sidebar-shared-bots-collapsed';
const COLLEAGUE_STORAGE_KEY = 'lody-sidebar-colleague-bots-collapsed';

function readInitialCollapsed(key: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function usePersistedCollapsed(key: string): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => readInitialCollapsed(key));
  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(key, next ? '1' : '0');
      } catch {}
      return next;
    });
  };
  return [collapsed, toggle];
}

const formatBadgeCount = (count: number): string | number => (count > 99 ? '99+' : count);

const sumUnreadCount = (items: readonly SidebarSpecialistBotItem[]): number =>
  items.reduce(
    (sum, item) => sum + (item.badgeCount && item.badgeCount > 0 ? item.badgeCount : 0),
    0
  );

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    marginBottom: space[2],
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
    minHeight: 26,
    paddingLeft: 6,
    paddingRight: 4,
  },
  collapseBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontSize: text.footnoteSize,
    fontWeight: 600,
    cursor: 'pointer',
    minWidth: 0,
  },
  countLabel: {
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  addIconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    flexShrink: 0,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  rowWrap: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    borderRadius: radius.medium,
  },
  rowMainBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
    height: 30,
    paddingLeft: 8,
    paddingRight: 8,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.label,
    fontSize: text.footnoteSize,
    textAlign: 'left',
    cursor: 'pointer',
  },
  rowName: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  ownerMeta: {
    maxWidth: 72,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    flexShrink: 1,
  },
  publicGlyph: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 18,
    minHeight: 18,
    paddingBlock: '1px',
    paddingInline: 5,
    borderRadius: radius.full,
    backgroundColor: themeColors.primary,
    color: themeColors.primaryForeground,
    fontSize: text.captionSize,
    fontWeight: 600,
    lineHeight: 1.25,
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'none',
    flexShrink: 0,
  },
  headerActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  editBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    marginRight: 3,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    flexShrink: 0,
  },
  emptyBtn: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    width: '100%',
    paddingBlock: 8,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'dashed',
    color: { default: colors.secondaryLabel, ':hover': colors.accent },
    fontSize: text.footnoteSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
});

export interface SidebarSpecialistBotItem {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly avatarUrl?: string | null;
  readonly isPublic?: boolean;
  readonly canManage?: boolean;
  readonly ownerLabel?: string;
  readonly badgeCount?: number;
}

interface BotSidebarGroupProps {
  readonly title: string;
  readonly storageKey: string;
  readonly sectionAttr: string;
  readonly rowAttr: string;
  readonly items: readonly SidebarSpecialistBotItem[];
  readonly selectedSessionId?: string | null;
  readonly showPublicGlyph?: boolean;
  readonly showOwnerLabel?: boolean;
  readonly headerAction?: ReactNode;
  readonly emptyState?: ReactNode;
  readonly onSelectBot: (botId: string) => void;
  readonly onEditBot?: (botId: string) => void;
}

function BotSidebarGroup({
  title,
  storageKey,
  sectionAttr,
  rowAttr,
  items,
  selectedSessionId,
  showPublicGlyph = false,
  showOwnerLabel = false,
  headerAction,
  emptyState,
  onSelectBot,
  onEditBot,
}: BotSidebarGroupProps) {
  const { t } = useTranslation();
  const [collapsed, toggleCollapsed] = usePersistedCollapsed(storageKey);
  const totalUnread = sumUnreadCount(items);
  const showCollapsedBadge = collapsed && totalUnread > 0;

  return (
    <div {...stylex.props(styles.section)} {...{ [`data-sidebar-${sectionAttr}`]: '' }}>
      <div {...stylex.props(styles.headerRow)}>
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          {...{ [`data-sidebar-${sectionAttr}-toggle`]: '' }}
          {...stylex.props(styles.collapseBtn)}
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span>{title}</span>
          {items.length > 0 ? (
            <span {...stylex.props(styles.countLabel)}>{items.length}</span>
          ) : null}
        </button>

        {showCollapsedBadge || headerAction ? (
          <div {...stylex.props(styles.headerActions)}>
            {showCollapsedBadge ? (
              <span
                {...{ [`data-sidebar-${sectionAttr}-collapsed-badge`]: '' }}
                {...stylex.props(styles.badge)}
              >
                {formatBadgeCount(totalUnread)}
              </span>
            ) : null}
            {headerAction}
          </div>
        ) : null}
      </div>

      {!collapsed ? (
        items.length === 0 ? (
          (emptyState ?? null)
        ) : (
          <div {...stylex.props(styles.list)}>
            {items.map((item) => {
              const active = selectedSessionId === item.id;
              const tooltip =
                showOwnerLabel && item.ownerLabel
                  ? item.description
                    ? `${item.name} (${item.ownerLabel}) — ${item.description}`
                    : `${item.name} (${item.ownerLabel})`
                  : item.description || item.name;
              return (
                <div
                  key={item.id}
                  {...{ [`data-sidebar-${rowAttr}-row`]: item.id }}
                  {...stylex.props(
                    styles.rowWrap,
                    active ? botSurface.activeFill : botSurface.subtleHover
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onSelectBot(item.id)}
                    title={tooltip}
                    {...stylex.props(styles.rowMainBtn)}
                  >
                    <BotSidebarAvatar avatarUrl={item.avatarUrl} active={active} />
                    <span {...stylex.props(styles.rowName)}>{item.name}</span>
                    {showPublicGlyph && item.isPublic ? (
                      <Globe
                        size={11}
                        {...stylex.props(styles.publicGlyph)}
                        aria-label={t('bot.specialist.publicBadge', 'Published')}
                      />
                    ) : null}
                    {showOwnerLabel && item.ownerLabel ? (
                      <span {...stylex.props(styles.ownerMeta)}>{item.ownerLabel}</span>
                    ) : null}
                    {item.badgeCount && item.badgeCount > 0 ? (
                      <span
                        {...{ [`data-sidebar-${rowAttr}-badge`]: item.id }}
                        {...stylex.props(styles.badge)}
                      >
                        {formatBadgeCount(item.badgeCount)}
                      </span>
                    ) : null}
                  </button>
                  {onEditBot && item.canManage !== false ? (
                    <button
                      type="button"
                      onClick={() => onEditBot(item.id)}
                      title={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
                      aria-label={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
                      data-sidebar-edit-specialist-bot={item.id}
                      {...stylex.props(styles.editBtn, botSurface.subtleHover)}
                    >
                      <Settings2 size={12} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )
      ) : null}
    </div>
  );
}

interface SidebarSpecialistBotsSectionProps {
  readonly items: readonly SidebarSpecialistBotItem[];
  readonly sharedItems?: readonly SidebarSpecialistBotItem[];
  /** Colleagues' assistants, reached by request instead of direct chat. */
  readonly colleagueItems?: readonly SidebarSpecialistBotItem[];
  readonly selectedSessionId?: string | null;
  readonly onSelectBot: (botId: string) => void;
  readonly onCreateBot: () => void;
  readonly onEditBot: (botId: string) => void;
}

export function SidebarSpecialistBotsSection({
  items,
  sharedItems = [],
  colleagueItems = [],
  selectedSessionId,
  onSelectBot,
  onCreateBot,
  onEditBot,
}: SidebarSpecialistBotsSectionProps) {
  const { t } = useTranslation();

  return (
    <div {...stylex.props(styles.root)}>
      <BotSidebarGroup
        title={
          sharedItems.length > 0
            ? t('bot.specialist.myBotsTitle', 'My Bots')
            : t('bot.specialist.sidebarGroupTitle', 'Bots')
        }
        storageKey={STORAGE_KEY}
        sectionAttr="specialist-bots"
        rowAttr="specialist-bot"
        items={items}
        selectedSessionId={selectedSessionId}
        showPublicGlyph
        onSelectBot={onSelectBot}
        onEditBot={onEditBot}
        headerAction={
          <button
            type="button"
            onClick={onCreateBot}
            title={t('bot.specialist.createTitle', 'New Specialist Bot')}
            aria-label={t('bot.specialist.createTitle', 'New Specialist Bot')}
            data-sidebar-create-specialist-bot=""
            {...stylex.props(styles.addIconBtn, botSurface.subtleHover)}
          >
            <Plus size={13} />
          </button>
        }
        emptyState={
          <button
            type="button"
            onClick={onCreateBot}
            data-sidebar-specialist-bots-empty=""
            {...stylex.props(styles.emptyBtn, botSurface.accentDashedHover)}
          >
            <Plus size={13} />
            <span>{t('bot.specialist.emptyCreateCta', 'New Specialist Bot')}</span>
          </button>
        }
      />

      {sharedItems.length > 0 ? (
        <BotSidebarGroup
          title={t('bot.specialist.teamBotsTitle', 'Team Bots')}
          storageKey={SHARED_STORAGE_KEY}
          sectionAttr="shared-bots"
          rowAttr="shared-bot"
          items={sharedItems}
          selectedSessionId={selectedSessionId}
          showOwnerLabel
          onSelectBot={onSelectBot}
        />
      ) : null}

      {colleagueItems.length > 0 ? (
        <BotSidebarGroup
          title={t('bot.navigation.colleagues', 'Colleagues')}
          storageKey={COLLEAGUE_STORAGE_KEY}
          sectionAttr="colleague-bots"
          rowAttr="colleague-bot"
          items={colleagueItems}
          selectedSessionId={selectedSessionId}
          onSelectBot={onSelectBot}
        />
      ) : null}
    </div>
  );
}

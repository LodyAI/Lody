import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ChevronDown, ChevronRight, Globe, Plus, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { themeColors } from '../../style/theme-colors.stylex';
import { BotSidebarAvatar } from './lody-bot-icon';

const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 6%)`;
const ACTIVE_BG = `color-mix(in oklab, transparent, ${colors.label} 9%)`;
const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 34%)`;

const STORAGE_KEY = 'lody-sidebar-specialist-bots-collapsed';
const SHARED_STORAGE_KEY = 'lody-sidebar-shared-bots-collapsed';

function readInitialCollapsed(key: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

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
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    minWidth: 0,
  },
  countLabel: {
    fontSize: 11,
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
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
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
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
  },
  rowWrapActive: {
    backgroundColor: { default: ACTIVE_BG, ':hover': ACTIVE_BG },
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
    fontSize: 11,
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
    height: 18,
    paddingInline: 5,
    borderRadius: radius.full,
    backgroundColor: themeColors.primary,
    color: themeColors.primaryForeground,
    fontSize: 11,
    fontWeight: 600,
    lineHeight: 1,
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
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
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
    borderColor: { default: colors.separator, ':hover': ACCENT_BORDER },
    backgroundColor: { default: 'transparent', ':hover': ACCENT_SOFT },
    color: { default: colors.secondaryLabel, ':hover': colors.accent },
    fontSize: 12,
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

export interface SidebarSpecialistBotsSectionProps {
  readonly items: readonly SidebarSpecialistBotItem[];
  readonly sharedItems?: readonly SidebarSpecialistBotItem[];
  readonly selectedSessionId?: string | null;
  readonly onSelectBot: (botId: string) => void;
  readonly onCreateBot: () => void;
  readonly onEditBot: (botId: string) => void;
}

export function SidebarSpecialistBotsSection({
  items,
  sharedItems = [],
  selectedSessionId,
  onSelectBot,
  onCreateBot,
  onEditBot,
}: SidebarSpecialistBotsSectionProps) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState<boolean>(() => readInitialCollapsed(STORAGE_KEY));
  const [sharedCollapsed, setSharedCollapsed] = useState<boolean>(() =>
    readInitialCollapsed(SHARED_STORAGE_KEY)
  );

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
      } catch {}
      return next;
    });
  };

  const toggleSharedCollapsed = () => {
    setSharedCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SHARED_STORAGE_KEY, next ? '1' : '0');
      } catch {}
      return next;
    });
  };

  const totalUnread = items.reduce(
    (sum, item) => sum + (item.badgeCount && item.badgeCount > 0 ? item.badgeCount : 0),
    0
  );
  const sharedTotalUnread = sharedItems.reduce(
    (sum, item) => sum + (item.badgeCount && item.badgeCount > 0 ? item.badgeCount : 0),
    0
  );

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.section)} data-sidebar-specialist-bots="">
        <div {...stylex.props(styles.headerRow)}>
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            data-sidebar-specialist-bots-toggle=""
            {...stylex.props(styles.collapseBtn)}
          >
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            <span>
              {sharedItems.length > 0
                ? t('bot.specialist.myBotsTitle', 'My Bots')
                : t('bot.specialist.sidebarGroupTitle', 'Bots')}
            </span>
            {items.length > 0 ? (
              <span {...stylex.props(styles.countLabel)}>{items.length}</span>
            ) : null}
          </button>

          <div {...stylex.props(styles.headerActions)}>
            {collapsed && totalUnread > 0 ? (
              <span data-sidebar-specialist-bots-collapsed-badge="" {...stylex.props(styles.badge)}>
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            ) : null}
            <button
              type="button"
              onClick={onCreateBot}
              title={t('bot.specialist.createTitle', 'New Specialist Bot')}
              aria-label={t('bot.specialist.createTitle', 'New Specialist Bot')}
              data-sidebar-create-specialist-bot=""
              {...stylex.props(styles.addIconBtn)}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>

        {!collapsed ? (
          items.length === 0 ? (
            <button
              type="button"
              onClick={onCreateBot}
              data-sidebar-specialist-bots-empty=""
              {...stylex.props(styles.emptyBtn)}
            >
              <Plus size={13} />
              <span>{t('bot.specialist.emptyCreateCta', 'New Specialist Bot')}</span>
            </button>
          ) : (
            <div {...stylex.props(styles.list)}>
              {items.map((item) => {
                const active = selectedSessionId === item.id;
                return (
                  <div
                    key={item.id}
                    data-sidebar-specialist-bot-row={item.id}
                    {...stylex.props(styles.rowWrap, active && styles.rowWrapActive)}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectBot(item.id)}
                      title={item.description || item.name}
                      {...stylex.props(styles.rowMainBtn)}
                    >
                      <BotSidebarAvatar avatarUrl={item.avatarUrl} active={active} />
                      <span {...stylex.props(styles.rowName)}>{item.name}</span>
                      {item.isPublic ? (
                        <Globe
                          size={11}
                          {...stylex.props(styles.publicGlyph)}
                          aria-label={t('bot.specialist.publicBadge', 'Published')}
                        />
                      ) : null}
                      {item.badgeCount && item.badgeCount > 0 ? (
                        <span
                          data-sidebar-specialist-bot-badge={item.id}
                          {...stylex.props(styles.badge)}
                        >
                          {item.badgeCount > 99 ? '99+' : item.badgeCount}
                        </span>
                      ) : null}
                    </button>
                    {item.canManage !== false ? (
                      <button
                        type="button"
                        onClick={() => onEditBot(item.id)}
                        title={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
                        aria-label={t('bot.specialist.editTitle', 'Specialist Bot Settings')}
                        data-sidebar-edit-specialist-bot={item.id}
                        {...stylex.props(styles.editBtn)}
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

      {sharedItems.length > 0 ? (
        <div {...stylex.props(styles.section)} data-sidebar-shared-bots="">
          <div {...stylex.props(styles.headerRow)}>
            <button
              type="button"
              onClick={toggleSharedCollapsed}
              aria-expanded={!sharedCollapsed}
              data-sidebar-shared-bots-toggle=""
              {...stylex.props(styles.collapseBtn)}
            >
              {sharedCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              <span>{t('bot.specialist.teamBotsTitle', 'Team Bots')}</span>
              <span {...stylex.props(styles.countLabel)}>{sharedItems.length}</span>
            </button>

            {sharedCollapsed && sharedTotalUnread > 0 ? (
              <div {...stylex.props(styles.headerActions)}>
                <span data-sidebar-shared-bots-collapsed-badge="" {...stylex.props(styles.badge)}>
                  {sharedTotalUnread > 99 ? '99+' : sharedTotalUnread}
                </span>
              </div>
            ) : null}
          </div>

          {!sharedCollapsed ? (
            <div {...stylex.props(styles.list)}>
              {sharedItems.map((item) => {
                const active = selectedSessionId === item.id;
                const tooltip = item.ownerLabel
                  ? item.description
                    ? `${item.name} (${item.ownerLabel}) — ${item.description}`
                    : `${item.name} (${item.ownerLabel})`
                  : item.description || item.name;
                return (
                  <div
                    key={item.id}
                    data-sidebar-shared-bot-row={item.id}
                    {...stylex.props(styles.rowWrap, active && styles.rowWrapActive)}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectBot(item.id)}
                      title={tooltip}
                      {...stylex.props(styles.rowMainBtn)}
                    >
                      <BotSidebarAvatar avatarUrl={item.avatarUrl} active={active} />
                      <span {...stylex.props(styles.rowName)}>{item.name}</span>
                      {item.ownerLabel ? (
                        <span {...stylex.props(styles.ownerMeta)}>{item.ownerLabel}</span>
                      ) : null}
                      {item.badgeCount && item.badgeCount > 0 ? (
                        <span
                          data-sidebar-shared-bot-badge={item.id}
                          {...stylex.props(styles.badge)}
                        >
                          {item.badgeCount > 99 ? '99+' : item.badgeCount}
                        </span>
                      ) : null}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

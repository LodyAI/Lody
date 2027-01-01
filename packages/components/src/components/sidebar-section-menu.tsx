import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Archive, CheckCheck, MoreHorizontal } from 'lucide-react';
import { getServerNow } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { duration } from '@lody/ui/tokens/scales.stylex';
import { themeSpace } from '../style/theme-scale.stylex';
import { ContextMenu } from '@/ui/armed-overlays';
import { Menu } from '@/ui/menu';
import { sidebarSectionHeaderMarker } from './sidebar-section-markers.stylex';
import type { SidebarUpdatedItem } from './sidebar-updated-session-list';

export type MarkSectionRead = (sessionIds: readonly string[]) => void;
export type ArchiveSettled = (targets: { id: string; settledAt: number }[]) => void;

type ReadProps = {
  onMarkSectionRead: MarkSectionRead;
  getUnreadIds: () => string[];
};

/** Resolve the full group only while its menu is open, including folded rows. */
export function SidebarSectionReadItem({
  onMarkSectionRead,
  getUnreadIds,
  contextMenu,
}: ReadProps & { contextMenu?: boolean }) {
  const { t } = useTranslation();
  const Item = contextMenu ? ContextMenu.Item : Menu.Item;
  const ids = getUnreadIds();
  return (
    <Item icon={CheckCheck} disabled={!ids.length} onClick={() => onMarkSectionRead(ids)}>
      {t('sidebar.section.markAllRead', 'Mark all as read')}
    </Item>
  );
}

export type SettledArchiveTargetItem = {
  readonly id: string;
  readonly settledAt?: number | null;
  readonly sharing?: { readonly access?: string };
};

function SettledArchiveMenu({
  items,
  getItems,
  onArchive,
}: {
  items: readonly SettledArchiveTargetItem[];
  getItems?: () => readonly SettledArchiveTargetItem[];
  onArchive: ArchiveSettled;
}) {
  const { t } = useTranslation();
  const now = getServerNow();
  const sourceItems = getItems ? getItems() : items;
  const targets = sourceItems.flatMap(({ id, sharing, settledAt }) =>
    sharing?.access !== 'read' &&
    typeof settledAt === 'number' &&
    Number.isFinite(settledAt) &&
    settledAt > 0
      ? [{ id, settledAt }]
      : []
  );
  if (!targets.length) return null;
  return (
    <Menu.Submenu>
      <Menu.SubmenuTrigger icon={Archive}>
        {t('sessions.archiveConfirm.confirm', 'Archive')}
      </Menu.SubmenuTrigger>
      <Menu.Content>
        {[30, 7].map((days) => {
          const older = targets.filter(({ settledAt }) => settledAt < now - days * 86_400_000);
          return (
            <Menu.Item key={days} disabled={!older.length} onClick={() => onArchive(older)}>
              {t('sidebar.section.archiveOlder', 'Archive conversations older than {{days}} days', {
                days,
              })}
            </Menu.Item>
          );
        })}
        <Menu.Separator />
        <Menu.Item onClick={() => onArchive(targets)}>
          {t('sidebar.section.archiveAll', 'Archive all conversations')}
        </Menu.Item>
      </Menu.Content>
    </Menu.Submenu>
  );
}

export function SidebarSectionMenu({
  onMarkSectionRead,
  getUnreadIds,
  settledItems,
  getSettledItems,
  onArchiveSettled,
  isMobile,
  leading,
  minWidth,
  maxWidth,
  children,
}: {
  onMarkSectionRead?: MarkSectionRead;
  getUnreadIds: () => string[];
  settledItems?: readonly SettledArchiveTargetItem[];
  getSettledItems?: () => readonly SettledArchiveTargetItem[];
  onArchiveSettled?: ArchiveSettled;
  isMobile?: boolean;
  /** Optional header and primary actions rendered before Mark all as read. */
  leading?: ReactNode;
  minWidth?: string | number;
  maxWidth?: string | number;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Menu.Root>
      <span {...stylex.props(styles.host, !isMobile && styles.reveal)}>
        <Menu.Trigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={t('sidebar.pinSections.sectionActions', 'Section actions')}
            >
              <MoreHorizontal {...stylex.props(styles.glyph)} strokeWidth={1.5} />
            </Button>
          }
        />
      </span>
      <Menu.Content align="end" finalFocus minWidth={minWidth ?? 160} maxWidth={maxWidth}>
        {leading}
        {onMarkSectionRead ? (
          <SidebarSectionReadItem
            onMarkSectionRead={onMarkSectionRead}
            getUnreadIds={getUnreadIds}
          />
        ) : null}
        {settledItems && onArchiveSettled ? (
          <SettledArchiveMenu
            items={settledItems}
            getItems={getSettledItems}
            onArchive={onArchiveSettled}
          />
        ) : null}
        {children && onMarkSectionRead ? <Menu.Separator /> : null}
        {children}
      </Menu.Content>
    </Menu.Root>
  );
}

const styles = stylex.create({
  glyph: { height: themeSpace[3.5], width: themeSpace[3.5] },
  host: { display: 'inline-flex' },
  reveal: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover', sidebarSectionHeaderMarker)]: 1,
      ':has(:focus-visible, [data-popup-open])': 1,
    },
    pointerEvents: {
      default: 'none',
      [stylex.when.ancestor(':hover', sidebarSectionHeaderMarker)]: 'auto',
      ':has(:focus-visible, [data-popup-open])': 'auto',
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
  },
});

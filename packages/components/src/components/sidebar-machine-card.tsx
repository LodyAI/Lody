import { Button } from '@lody/ui/button';
import * as stylex from '@stylexjs/stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { ReactNode } from 'react';
import { Folder, Monitor, Settings, ShieldAlert, User } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MachineId } from '@lody/shared';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { UserAvatar } from '@/components/user-avatar';
import { avatar as avatarTokens } from '@lody/ui/avatar/avatar.tokens.stylex';
import { ContextMenu } from '@/ui/armed-overlays';
import { Menu } from '@/ui/menu';
import {
  SessionRowStatusIndicator,
  hasSidebarGroupActivity,
  sidebarGroupActivityToStatusFlags,
  useSidebarGroupActivityDescription,
  type SidebarGroupActivity,
} from '@/components/sidebar-row-shared';
import { themeColors } from '../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../style/theme-scale.stylex';

/** A machine's `os` (Node's `process.platform`) as people name it. */
const OS_LABELS: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

/** Shared width bounds for machine section dropdown and context menus. */
export const SIDEBAR_MACHINE_MENU_BOUNDS = {
  minWidth: 240,
  maxWidth: 280,
} as const;

const styles = stylex.create({
  ownerAvatar: {
    [avatarTokens.sizeMedium]: 'calc(var(--spacing) * 3.5)',
    fontSize: '7px',
  },
  /** The pill that names an offline machine. */
  offlinePill: {
    display: 'inline-flex',
    height: themeSpace[4],
    flexShrink: 0,
    alignItems: 'center',
    borderRadius: themeRadius.full,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--sidebar-foreground-muted) / 0.3)',
    paddingInline: themeSpace[1.5],
    fontSize: text.captionSize,
    fontWeight: 400,
    lineHeight: 1,
    letterSpacing: '0rem',
    color: themeColors.sidebarForegroundMuted,
  },
  card: {
    display: 'flex',
    minWidth: 0,
    flexDirection: 'column',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  menuHeader: {
    paddingInline: popup.itemPaddingX,
    paddingBlockStart: space[2],
    paddingBlockEnd: space[1.5],
    userSelect: 'none',
  },
  heading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginBottom: space[2],
  },
  name: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    letterSpacing: text.controlTracking,
    color: colors.label,
  },
  status: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  statusOnline: { color: colors.success },
  statusDot: {
    height: '6px',
    width: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotOnline: { backgroundColor: colors.success },
  rows: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  actions: {
    display: 'flex',
    justifyContent: 'flex-end',
    marginTop: space[2],
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: popup.itemGap,
    fontSize: text.footnoteSize,
    lineHeight: text.subheadlineLeading,
  },
  rowIcon: {
    display: 'flex',
    height: popup.indicatorSize,
    width: popup.indicatorSize,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    color: popup.hint,
  },
  rowValue: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  valueText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  /** A short value that never clips: the project count. */
  valuePlain: { color: colors.label },
  valueRow: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  valueNote: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  glyph: {
    height: '14px',
    width: '14px',
  },
});

export type SidebarMachineInfo = {
  machineId: MachineId;
  needsSharingReview?: boolean;
  onReviewSharing?: () => void;
  /** The machine's full name (the sidebar label may drop `.local`). */
  name: string;
  owner?: { name?: string | null; image?: string | null } | null;
  /** The signed-in user owns this machine. */
  isOwn: boolean;
  /** This is the device the app runs on. */
  isCurrent: boolean;
  os?: string | null;
  projectCount: number;
  /**
   * What the machine's FOLDED group hides. Listed in the section menu when the
   * machine group is collapsed.
   */
  activity?: SidebarGroupActivity | null;
};

/**
 * "Offline" after a machine group's name. Online is the resting state and shows
 * nothing; an unknown status (presence not synced yet) shows nothing either, so
 * a machine never flashes offline while the app connects. A leaf, so presence
 * updates re-render only this pill, never the sidebar.
 */
export function SidebarMachineOfflinePill({ machineId }: { machineId: MachineId }) {
  const { t } = useTranslation();
  const status = useMachineOnlineStatus(machineId);
  if (status !== 'offline') return null;
  return (
    <span {...stylex.props(styles.offlinePill)}>{t('workspace.machines.offline', 'Offline')}</span>
  );
}

function SidebarMachineCardBody({
  machine,
  embedded,
  footer,
}: {
  machine: SidebarMachineInfo;
  embedded?: boolean;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const status = useMachineOnlineStatus(machine.machineId);
  const activityDescription = useSidebarGroupActivityDescription(machine.activity);
  const ownerLabel = machine.isOwn
    ? t('sidebar.machineCard.yours', 'You')
    : machine.owner?.name?.trim() || t('sidebar.machineCard.unknownOwner', 'A teammate');

  const rows: Array<{ key: string; icon: ReactNode; label: string; value: ReactNode }> = [
    {
      key: 'owner',
      icon:
        !machine.isOwn && machine.owner ? (
          <UserAvatar user={machine.owner} className={stylex.props(styles.ownerAvatar).className} />
        ) : (
          <User {...stylex.props(styles.glyph)} strokeWidth={1.6} aria-hidden="true" />
        ),
      label: t('sidebar.machineCard.owner', 'Owner'),
      value: (
        <span {...stylex.props(styles.valueRow)}>
          <span {...stylex.props(styles.valueText)}>{ownerLabel}</span>
          {machine.isCurrent ? (
            <span {...stylex.props(styles.valueNote)}>
              {t('sidebar.thisDevice', 'This device')}
            </span>
          ) : null}
        </span>
      ),
    },
  ];
  if (machine.os) {
    rows.push({
      key: 'os',
      icon: <Monitor {...stylex.props(styles.glyph)} strokeWidth={1.6} aria-hidden="true" />,
      label: t('sidebar.machineCard.system', 'System'),
      value: <span {...stylex.props(styles.valueText)}>{OS_LABELS[machine.os] ?? machine.os}</span>,
    });
  }
  rows.push({
    key: 'projects',
    icon: <Folder {...stylex.props(styles.glyph)} strokeWidth={1.6} aria-hidden="true" />,
    label: t('sidebar.machineCard.projects', 'Projects'),
    value: (
      <span {...stylex.props(styles.valuePlain)}>
        {t('sidebar.machineCard.projectCount', '{{count}} projects', {
          count: machine.projectCount,
        })}
      </span>
    ),
  });

  if (machine.activity && hasSidebarGroupActivity(machine.activity) && activityDescription) {
    rows.push({
      key: 'activity',
      // The same mark the folded header draws, so the card reads as its legend.
      icon: <SessionRowStatusIndicator {...sidebarGroupActivityToStatusFlags(machine.activity)} />,
      label: t('sidebar.machineCard.activity', 'Activity'),
      value: <span {...stylex.props(styles.valueText)}>{activityDescription}</span>,
    });
  }

  return (
    <div {...stylex.props(styles.card, embedded && styles.menuHeader)}>
      <div {...stylex.props(styles.heading)}>
        <span {...stylex.props(styles.name)} title={machine.name}>
          {machine.name}
        </span>
        {status === 'unknown' ? null : (
          <span {...stylex.props(styles.status, status === 'online' && styles.statusOnline)}>
            <span
              aria-hidden="true"
              {...stylex.props(styles.statusDot, status === 'online' && styles.statusDotOnline)}
            />
            {status === 'online'
              ? t('workspace.machines.online', 'Online')
              : t('workspace.machines.offline', 'Offline')}
          </span>
        )}
      </div>
      {machine.needsSharingReview && (
        <div {...stylex.props(reviewStyles.notice)}>
          <p {...stylex.props(reviewStyles.text)}>{t('e2ee.machineSharing.resignHint')}</p>
          {!embedded && machine.onReviewSharing && (
            <Button variant="ghost" size="small" onClick={machine.onReviewSharing}>
              {t('e2ee.machineSharing.resign')}
            </Button>
          )}
        </div>
      )}
      <div {...stylex.props(styles.rows)}>
        {rows.map((row) => (
          <div key={row.key} {...stylex.props(styles.row)}>
            <span {...stylex.props(styles.rowIcon)} title={row.label} aria-label={row.label}>
              {row.icon}
            </span>
            <div {...stylex.props(styles.rowValue)}>{row.value}</div>
          </div>
        ))}
      </div>
      {footer}
    </div>
  );
}

/**
 * Structured machine info block rendered at the top of a machine group's
 * dropdown or context menu, aligned to the menu's icon and label rails.
 */
export function SidebarMachineMenuHeader({ machine }: { machine: SidebarMachineInfo }) {
  return <SidebarMachineCardBody machine={machine} embedded />;
}

/** Machine-specific menu actions placed below {@link SidebarMachineMenuHeader}. */
export function SidebarMachineMenuItems({
  machine,
  contextMenu,
}: {
  machine: SidebarMachineInfo;
  contextMenu?: boolean;
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const Item = contextMenu ? ContextMenu.Item : Menu.Item;
  return (
    <>
      {machine.needsSharingReview && machine.onReviewSharing ? (
        <Item icon={ShieldAlert} onClick={machine.onReviewSharing}>
          {t('e2ee.machineSharing.resign')}
        </Item>
      ) : null}
      <Item
        icon={Settings}
        onClick={() => openSettings('machines', { machineId: machine.machineId })}
      >
        {t('sidebar.machineCard.machineSettings', 'Machine settings')}
      </Item>
    </>
  );
}

/** Machine summary block, divider, and machine actions shared by dropdown and context menus. */
export function SidebarMachineMenuContent({
  machine,
  contextMenu,
}: {
  machine: SidebarMachineInfo;
  contextMenu?: boolean;
}) {
  const Separator = contextMenu ? ContextMenu.Separator : Menu.Separator;
  return (
    <>
      <SidebarMachineMenuHeader machine={machine} />
      <Separator />
      <SidebarMachineMenuItems machine={machine} contextMenu={contextMenu} />
    </>
  );
}

/** Standalone machine card surface (used in Storybook previews). */
export function SidebarMachineCard({ machine }: { machine: SidebarMachineInfo }) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();

  return (
    <SidebarMachineCardBody
      machine={machine}
      footer={
        <div {...stylex.props(styles.actions)}>
          <Button
            variant="secondary"
            size="small"
            onClick={() => openSettings('machines', { machineId: machine.machineId })}
          >
            {t('sidebar.machineCard.machineSettings', 'Machine settings')}
          </Button>
        </div>
      }
    />
  );
}

const reviewStyles = stylex.create({
  notice: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    marginBottom: space[2],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  text: {
    margin: 0,
  },
});

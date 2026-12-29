import { useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Cloud, Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { LodyMachinePresenceResources, MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Separator } from '@lody/ui/separator';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  CloudMachineSpecBadge,
  CloudMachineStatusIndicator,
} from '@/components/shared/cloud-machine-status';
import { MachineResourceSummary } from '@/components/shared/machine-resource-summary';
import { useMachinePresenceResources } from '@/hooks/use-machine-online-status';
import {
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineShapeLabel,
  type CloudMachineDisplayInfo,
} from '@/lib/cloud-machines';
import { runCloudWakeAction } from './session-status-strip';

export type SessionMachineInfo = {
  machineId: MachineId;
  name: string;
  ownerName?: string | null;
  isOwn?: boolean;
  /** Omit until the host has resolved its local machine identity. */
  isCurrent?: boolean;
  onlineStatus: 'online' | 'offline' | 'unknown';
  cloud?: CloudMachineDisplayInfo | null;
  /**
   * Optional snapshot of machine resource usage. Omit to read live presence
   * metrics while the popover is open; pass `null` to explicitly hide them.
   */
  resources?: LodyMachinePresenceResources | null;
};

const styles = stylex.create({
  summary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  icon: { width: '1.15em', height: '1.15em', flexShrink: 0 },
  name: {
    // A narrow bar keeps only the icon; the name stays in the label and card.
    display: { default: null, '@container (max-width: 360px)': 'none' },
    maxWidth: { default: '12em', '@container (max-width: 560px)': '8em' },
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  offline: { color: colors.warning },
  details: {
    width: 'min(19rem, calc(100vw - 48px))',
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  rows: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    margin: 0,
    marginTop: space[4],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  row: { display: 'flex', alignItems: 'baseline', gap: space[4] },
  label: { color: colors.secondaryLabel, flexShrink: 0 },
  value: { margin: 0, marginLeft: 'auto', textAlign: 'right' },
  resourcesSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    marginTop: space[3],
  },
  actionsSection: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    marginTop: space[3],
  },
  resources: {
    rowGap: space[1.5],
  },
});

function MachineResourcesSection({ resources }: { resources: LodyMachinePresenceResources }) {
  return (
    <div {...stylex.props(styles.resourcesSection)}>
      <Separator />
      <MachineResourceSummary resources={resources} xstyle={styles.resources} />
    </div>
  );
}

/** Mounted only inside the open popover so heartbeats do not re-render the resting bar. */
function LiveMachineResourcesSection({ machineId }: { machineId: MachineId }) {
  const resources = useMachinePresenceResources(machineId);
  if (!resources) return null;
  return <MachineResourcesSection resources={resources} />;
}

/** Execution target stays visible; ownership is disclosed only in its card. */
export function SessionMachineInfo({
  machine,
  compact = false,
  onWake,
}: {
  machine: SessionMachineInfo;
  compact?: boolean;
  onWake?: (machineId: MachineId) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [wakingPending, setWakingPending] = useState(false);
  const name = machine.name.trim();
  if (!name) return null;
  const offline = !machine.cloud && machine.onlineStatus === 'offline';
  const canWakeCloud =
    Boolean(onWake) &&
    (machine.cloud?.displayState === 'asleep' || machine.cloud?.displayState === 'stopping');
  const canShowResources = machine.cloud
    ? machine.cloud.displayState === 'awake'
    : machine.onlineStatus === 'online';
  const owner = machine.isOwn
    ? t('sessions.machineInfo.you', 'You')
    : machine.ownerName?.trim() || t('sessions.machineInfo.unknownOwner', 'Unknown owner');
  const status = machine.cloud
    ? formatCloudMachineDisplayStateLabel(machine.cloud.displayState, t)
    : machine.onlineStatus === 'online'
      ? t('workspace.machines.online', 'Online')
      : offline
        ? t('workspace.machines.offline', 'Offline')
        : t('sessions.machineInfo.unknownStatus', 'Status unavailable');

  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover={!compact}
        render={<Button variant="ghost" size="mini" icon={compact} />}
        aria-label={`${t('sessions.machineInfo.details', 'Machine details')}: ${name}`}
      >
        <span {...stylex.props(styles.summary, offline && styles.offline)}>
          {machine.cloud ? (
            <>
              <Cloud aria-hidden="true" {...stylex.props(styles.icon)} />
              <CloudMachineStatusIndicator displayState={machine.cloud.displayState} size="xs" />
            </>
          ) : (
            <Monitor aria-hidden="true" {...stylex.props(styles.icon)} />
          )}
          {compact ? null : <span {...stylex.props(styles.name)}>{name}</span>}
          {!compact && machine.cloud ? (
            <CloudMachineSpecBadge shape={machine.cloud.shape} showIcon={false} />
          ) : null}
        </span>
      </Popover.Trigger>
      <Popover.Content side="top" align="start" initialFocus={false}>
        <div {...stylex.props(styles.details)}>
          <Popover.Title>{name}</Popover.Title>
          <dl {...stylex.props(styles.rows)}>
            <div {...stylex.props(styles.row)}>
              <dt {...stylex.props(styles.label)}>
                {t('sessions.machineInfo.owner', 'Machine owner')}
              </dt>
              <dd {...stylex.props(styles.value)}>{owner}</dd>
            </div>
            {machine.cloud ? (
              <>
                <div {...stylex.props(styles.row)}>
                  <dt {...stylex.props(styles.label)}>
                    {t('cloudMachines.compute.specLabel', 'Compute size')}
                  </dt>
                  <dd {...stylex.props(styles.value)}>
                    {formatCloudMachineShapeLabel(machine.cloud.shape, t)}
                  </dd>
                </div>
                {machine.cloud.region ? (
                  <div {...stylex.props(styles.row)}>
                    <dt {...stylex.props(styles.label)}>
                      {t('cloudMachines.regionLabel', 'Region')}
                    </dt>
                    <dd {...stylex.props(styles.value)}>{machine.cloud.region}</dd>
                  </div>
                ) : null}
              </>
            ) : null}
            {!machine.cloud && machine.isCurrent !== undefined ? (
              <div {...stylex.props(styles.row)}>
                <dt {...stylex.props(styles.label)}>
                  {t('sessions.machineInfo.device', 'Device')}
                </dt>
                <dd {...stylex.props(styles.value)}>
                  {machine.isCurrent
                    ? t('sidebar.thisDevice', 'This device')
                    : t('sessions.machineInfo.otherDevice', 'Another device')}
                </dd>
              </div>
            ) : null}
            <div {...stylex.props(styles.row)}>
              <dt {...stylex.props(styles.label)}>
                {t('sessions.machineInfo.connection', 'Connection')}
              </dt>
              <dd {...stylex.props(styles.value, offline && styles.offline)}>{status}</dd>
            </div>
          </dl>
          {canWakeCloud && onWake ? (
            <div {...stylex.props(styles.actionsSection)}>
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={wakingPending}
                onClick={() => {
                  if (wakingPending) return;
                  runCloudWakeAction(
                    onWake,
                    machine.machineId,
                    t('cloudMachines.compute.wakeFailed', 'Could not wake cloud machine.'),
                    t,
                    () => setWakingPending(true),
                    () => setWakingPending(false)
                  );
                }}
              >
                {wakingPending ? <Spinner size="small" /> : null}
                {t('cloudMachines.compute.wakeAction', 'Wake')}
              </Button>
            </div>
          ) : null}
          {canShowResources ? (
            machine.resources !== undefined ? (
              machine.resources ? (
                <MachineResourcesSection resources={machine.resources} />
              ) : null
            ) : (
              <LiveMachineResourcesSection machineId={machine.machineId} />
            )
          ) : null}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

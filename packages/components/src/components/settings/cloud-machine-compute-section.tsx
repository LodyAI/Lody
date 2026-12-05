import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type { CloudMachineShape, CloudMachineSummary } from '@lody/cloud-api';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { AlertDialog } from '@/ui/dialog';
import {
  CLOUD_MACHINE_SHAPE_OPTIONS,
  formatCloudMachineShapeLabel,
  mapCloudMachineOperationError,
} from '@/lib/cloud-machines';
import { toast } from '@/lib/toast';
import { CompactRow, CompactSection } from './compact-layout';

const styles = stylex.create({
  inset: { paddingInline: space[4] },
  powerStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  dot: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
    flexShrink: 0,
  },
  dotAwake: {
    backgroundColor: colors.success,
  },
  dotWaking: {
    backgroundColor: colors.warning,
  },
  controlsGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
  },
  selectTrigger: {
    minWidth: '10rem',
  },
  errorNote: {
    display: 'block',
    color: colors.destructive,
  },
});

export type CloudMachineComputeSectionProps = {
  cloudMachine: CloudMachineSummary;
  controlsEnabled: boolean;
  allowedShapes?: readonly CloudMachineShape[];
  isRealOnline: boolean;
  isWaking: boolean;
  flush?: boolean;
  onWake?: (lodyMachineId: string) => Promise<void>;
  onSleep?: (lodyMachineId: string) => Promise<void>;
  onUpdateSpec?: (lodyMachineId: string, shape: CloudMachineShape) => Promise<void>;
  onRemove?: (lodyMachineId: string) => Promise<void>;
};

export function CloudMachineComputeSection({
  cloudMachine,
  controlsEnabled,
  allowedShapes,
  isRealOnline,
  isWaking,
  flush = false,
  onWake,
  onSleep,
  onUpdateSpec,
  onRemove,
}: CloudMachineComputeSectionProps) {
  const { t } = useTranslation();
  const [busyAction, setBusyAction] = useState<'wake' | 'sleep' | 'spec' | 'remove' | null>(null);
  const [pendingShape, setPendingShape] = useState<CloudMachineShape | null>(null);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [powerError, setPowerError] = useState<string | null>(null);

  const effectivePowerState =
    isWaking ||
    cloudMachine.powerState === 'waking' ||
    cloudMachine.lifecycleState === 'provisioning'
      ? 'waking'
      : cloudMachine.powerState === 'asleep' || cloudMachine.powerState === 'stopping'
        ? cloudMachine.powerState
        : isRealOnline
          ? 'awake'
          : cloudMachine.powerState;

  useEffect(() => {
    if (effectivePowerState === 'awake') {
      setPowerError(null);
    }
  }, [effectivePowerState]);

  const powerStateLabel = (() => {
    switch (effectivePowerState) {
      case 'awake':
        return t('cloudMachines.powerState.awake', 'Awake');
      case 'waking':
        return t('cloudMachines.powerState.waking', 'Waking…');
      case 'stopping':
        return t('cloudMachines.powerState.stopping', 'Stopping…');
      case 'asleep':
        return t('cloudMachines.powerState.asleep', 'Sleeping · auto-wakes on use');
      default:
        return t('cloudMachines.powerState.unknown', 'Unknown');
    }
  })();

  const shapeItems = useMemo(() => {
    const allowedSet = allowedShapes && allowedShapes.length > 0 ? new Set(allowedShapes) : null;
    return CLOUD_MACHINE_SHAPE_OPTIONS.filter(
      (opt) => !allowedSet || allowedSet.has(opt.shape) || opt.shape === cloudMachine.shape
    ).map((opt) => ({
      value: opt.shape,
      label: formatCloudMachineShapeLabel(opt.shape, t),
    }));
  }, [allowedShapes, cloudMachine.shape, t]);

  const handleWake = async () => {
    if (!onWake || busyAction) return;
    setBusyAction('wake');
    setPowerError(null);
    try {
      await onWake(cloudMachine.lodyMachineId);
    } catch (error) {
      const message = mapCloudMachineOperationError(
        error,
        t('cloudMachines.compute.wakeFailed', 'Could not wake cloud machine.'),
        t
      );
      setPowerError(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSleep = async () => {
    if (!onSleep || busyAction) return;
    setBusyAction('sleep');
    setPowerError(null);
    try {
      await onSleep(cloudMachine.lodyMachineId);
    } catch (error) {
      const message = mapCloudMachineOperationError(
        error,
        t('cloudMachines.compute.sleepFailed', 'Could not put cloud machine to sleep.'),
        t
      );
      setPowerError(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmSpec = async () => {
    if (!onUpdateSpec || !pendingShape || busyAction) return;
    const nextShape = pendingShape;
    setBusyAction('spec');
    try {
      await onUpdateSpec(cloudMachine.lodyMachineId, nextShape);
      setPendingShape(null);
      toast.success(
        t('cloudMachines.compute.specUpdated', 'Compute size updated to {{shape}}.', {
          shape: formatCloudMachineShapeLabel(nextShape, t),
        })
      );
    } catch (error) {
      toast.error(
        mapCloudMachineOperationError(
          error,
          t('cloudMachines.compute.specUpdateFailed', 'Could not update compute size.'),
          t
        )
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmRemove = async () => {
    if (!onRemove || busyAction) return;
    setBusyAction('remove');
    try {
      await onRemove(cloudMachine.lodyMachineId);
      setRemoveConfirmOpen(false);
    } catch (error) {
      toast.error(
        mapCloudMachineOperationError(
          error,
          t('cloudMachines.compute.removeFailed', 'Could not remove cloud machine.'),
          t
        )
      );
    } finally {
      setBusyAction(null);
    }
  };

  const specHelper =
    cloudMachine.lifecycleState === 'error' && cloudMachine.lastError ? (
      <span {...stylex.props(styles.errorNote)}>{cloudMachine.lastError}</span>
    ) : cloudMachine.lifecycleState === 'updating_spec' ? (
      t('cloudMachines.compute.updatingSpec', 'Updating compute size to {{shape}}…', {
        shape: formatCloudMachineShapeLabel(cloudMachine.shape, t),
      })
    ) : (
      cloudMachine.tonboRegion || undefined
    );

  const content = (
    <>
      <CompactSection title={t('cloudMachines.compute.title', 'Cloud Compute')} boxed>
        <CompactRow
          label={t('cloudMachines.compute.powerStateLabel', 'Power state')}
          helper={
            <>
              <span {...stylex.props(styles.powerStatus)}>
                {effectivePowerState === 'waking' ? (
                  <Spinner size="small" />
                ) : (
                  <span
                    aria-hidden="true"
                    {...stylex.props(
                      styles.dot,
                      effectivePowerState === 'awake' && styles.dotAwake,
                      effectivePowerState === 'stopping' && styles.dotWaking
                    )}
                  />
                )}
                <span>{powerStateLabel}</span>
              </span>
              {powerError ? <span {...stylex.props(styles.errorNote)}>{powerError}</span> : null}
            </>
          }
        >
          {controlsEnabled ? (
            <div {...stylex.props(styles.controlsGroup)}>
              {(effectivePowerState === 'asleep' ||
                effectivePowerState === 'stopping' ||
                effectivePowerState === 'unknown') &&
              onWake ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={busyAction !== null}
                  onClick={() => void handleWake()}
                >
                  {busyAction === 'wake' ? <Spinner size="small" /> : null}
                  {t('cloudMachines.compute.wakeAction', 'Wake')}
                </Button>
              ) : null}
              {(effectivePowerState === 'awake' || effectivePowerState === 'waking') && onSleep ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={busyAction !== null}
                  onClick={() => void handleSleep()}
                >
                  {busyAction === 'sleep' ? <Spinner size="small" /> : null}
                  {t('cloudMachines.compute.sleepAction', 'Sleep now')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CompactRow>

        <CompactRow
          label={t('cloudMachines.compute.specLabel', 'Compute size')}
          helper={specHelper}
        >
          {controlsEnabled && onUpdateSpec ? (
            <Select.Root
              items={shapeItems}
              value={cloudMachine.shape}
              disabled={busyAction !== null || cloudMachine.lifecycleState === 'updating_spec'}
              onValueChange={(value) => {
                if (!value || value === cloudMachine.shape) return;
                setPendingShape(value as CloudMachineShape);
              }}
            >
              <Select.Trigger
                aria-label={t('cloudMachines.compute.specLabel', 'Compute size')}
                xstyle={styles.selectTrigger}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {shapeItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          ) : (
            <Badge>{formatCloudMachineShapeLabel(cloudMachine.shape, t)}</Badge>
          )}
        </CompactRow>

        {controlsEnabled && onRemove ? (
          <CompactRow
            label={t('cloudMachines.compute.removeLabel', 'Remove cloud machine')}
            helper={t(
              'cloudMachines.compute.removeHelper',
              'Permanently delete this cloud machine and remove it from the workspace.'
            )}
          >
            <Button
              type="button"
              variant="secondary"
              size="small"
              tone="destructive"
              disabled={busyAction !== null}
              onClick={() => setRemoveConfirmOpen(true)}
            >
              {t('workspace.machines.removeAction', 'Remove')}
            </Button>
          </CompactRow>
        ) : null}
      </CompactSection>

      <AlertDialog.Root
        open={pendingShape !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && busyAction !== 'spec') {
            setPendingShape(null);
          }
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('cloudMachines.compute.confirmSpecTitle', 'Change compute size and restart?')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {pendingShape
                ? t(
                    'cloudMachines.compute.confirmSpecDescription',
                    'Changing compute size from {{current}} to {{next}} will restart this cloud machine. Workspace files on disk are preserved, but running tasks will stop.',
                    {
                      current: formatCloudMachineShapeLabel(cloudMachine.shape, t),
                      next: formatCloudMachineShapeLabel(pendingShape, t),
                    }
                  )
                : null}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={busyAction === 'spec'}>
              {t('common.cancel', 'Cancel')}
            </AlertDialog.Cancel>
            <Button disabled={busyAction === 'spec'} onClick={() => void handleConfirmSpec()}>
              {busyAction === 'spec' ? <Spinner size="small" /> : null}
              {t('cloudMachines.compute.confirmSpecButton', 'Change & Restart')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      <AlertDialog.Root
        open={removeConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && busyAction !== 'remove') {
            setRemoveConfirmOpen(false);
          }
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('cloudMachines.compute.confirmRemoveTitle', 'Remove cloud machine?')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                'cloudMachines.compute.confirmRemoveDescription',
                'This permanently deletes {{machine}} and removes it from the workspace.',
                { machine: cloudMachine.displayName }
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={busyAction === 'remove'}>
              {t('common.cancel', 'Cancel')}
            </AlertDialog.Cancel>
            <Button
              variant="destructive"
              disabled={busyAction === 'remove'}
              onClick={() => void handleConfirmRemove()}
            >
              {busyAction === 'remove' ? <Spinner size="small" /> : null}
              {t('workspace.machines.removeAction', 'Remove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );

  return flush ? content : <div {...stylex.props(styles.inset)}>{content}</div>;
}

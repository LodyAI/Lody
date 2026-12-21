import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type { CloudMachineShape, CloudMachineSummary } from '@lody/cloud-api';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { AlertDialog } from '@/ui/dialog';
import { CloudMachineStatusIndicator } from '@/components/shared/cloud-machine-status';
import {
  CLOUD_MACHINE_SHAPE_OPTIONS,
  canSleepCloudMachineDisplayState,
  canWakeCloudMachineDisplayState,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineLastError,
  formatCloudMachineProvisionStage,
  formatCloudMachineShapeLabel,
  isErrorCloudMachineLifecycle,
  isProvisioningCloudMachineLifecycle,
  mapCloudMachineOperationError,
  resolveCloudMachineDisplayState,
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
  controlsGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
  },
  segmentedTray: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1],
    padding: '3px',
    borderRadius: radius.medium,
    backgroundColor: colors.trayBackground,
  },
  autoSleepNote: {
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: 1.45,
    color: colors.secondaryLabel,
  },
  confirmDetails: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  confirmList: {
    margin: 0,
    paddingInlineStart: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  activeWarning: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    color: colors.warning,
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
  activeSessionCount?: number;
  flush?: boolean;
  onWake?: (lodyMachineId: string) => Promise<void>;
  onSleep?: (lodyMachineId: string) => Promise<void>;
  onUpdateSpec?: (lodyMachineId: string, shape: CloudMachineShape) => Promise<void>;
  onRetryProvision?: (cloudMachine: CloudMachineSummary) => Promise<void>;
  onRemove?: (lodyMachineId: string) => Promise<void>;
};

export function CloudMachineComputeSection({
  cloudMachine,
  controlsEnabled,
  allowedShapes,
  isRealOnline,
  isWaking,
  activeSessionCount = 0,
  flush = false,
  onWake,
  onSleep,
  onUpdateSpec,
  onRetryProvision,
  onRemove,
}: CloudMachineComputeSectionProps) {
  const { t } = useTranslation();
  const [busyAction, setBusyAction] = useState<
    'wake' | 'sleep' | 'spec' | 'retry' | 'remove' | null
  >(null);
  const [pendingShape, setPendingShape] = useState<CloudMachineShape | null>(null);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [powerError, setPowerError] = useState<string | null>(null);

  const displayState = resolveCloudMachineDisplayState({
    cloudMachine,
    isRealOnline,
    isWaking,
  });

  useEffect(() => {
    if (displayState === 'awake') {
      setPowerError(null);
    }
  }, [displayState]);

  const powerStateLabel = formatCloudMachineDisplayStateLabel(displayState, t);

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

  const handleRetryProvision = async () => {
    if (!onRetryProvision || busyAction) return;
    setBusyAction('retry');
    setPowerError(null);
    try {
      await onRetryProvision(cloudMachine);
    } catch (error) {
      const message = mapCloudMachineOperationError(
        error,
        t('cloudMachines.pairing.provisionFailed', 'Could not add Lody Machine. Please try again.'),
        t
      );
      setPowerError(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const isProvisioning = isProvisioningCloudMachineLifecycle(cloudMachine.lifecycleState);
  const isError = isErrorCloudMachineLifecycle(cloudMachine.lifecycleState);
  const isUpdatingSpec = cloudMachine.lifecycleState === 'updating_spec';
  const safeLastError = formatCloudMachineLastError(cloudMachine.lastError, t);
  const specHelper =
    isError && safeLastError ? (
      <span {...stylex.props(styles.errorNote)}>{safeLastError}</span>
    ) : isUpdatingSpec ? (
      t('cloudMachines.compute.updatingSpec', 'Updating compute size to {{shape}}…', {
        shape: formatCloudMachineShapeLabel(cloudMachine.shape, t),
      })
    ) : (
      cloudMachine.region || undefined
    );

  const content = (
    <>
      <CompactSection title={t('cloudMachines.compute.title', 'Cloud Compute')} boxed>
        <CompactRow
          label={
            isProvisioning || isError
              ? t('cloudMachines.compute.statusLabel', 'Status')
              : t('cloudMachines.compute.powerStateLabel', 'Power state')
          }
          helper={
            isProvisioning ? (
              <>
                <span {...stylex.props(styles.powerStatus)}>
                  <CloudMachineStatusIndicator displayState="provisioning" size="sm" />
                  <span>{formatCloudMachineProvisionStage(cloudMachine.provisionStage, t)}</span>
                </span>
                <span>
                  {' '}
                  {t(
                    'cloudMachines.provisioning.safeToCloseHint',
                    "Usually takes 30–90 seconds. You can close this window and we'll notify you when it's ready."
                  )}
                </span>
              </>
            ) : isError ? (
              <>
                <span {...stylex.props(styles.powerStatus)}>
                  <CloudMachineStatusIndicator displayState="error" size="sm" />
                  <span>
                    {t('cloudMachines.beta.failedTitle', 'Cloud machine creation failed')}
                  </span>
                </span>
                {safeLastError ? (
                  <span {...stylex.props(styles.errorNote)}>{safeLastError}</span>
                ) : null}
                {powerError ? <span {...stylex.props(styles.errorNote)}>{powerError}</span> : null}
              </>
            ) : (
              <>
                <span {...stylex.props(styles.powerStatus)}>
                  <CloudMachineStatusIndicator displayState={displayState} size="sm" />
                  <span>{powerStateLabel}</span>
                </span>
                {powerError ? <span {...stylex.props(styles.errorNote)}>{powerError}</span> : null}
              </>
            )
          }
        >
          {controlsEnabled && !isProvisioning ? (
            <div {...stylex.props(styles.controlsGroup)}>
              {isError && onRetryProvision ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={busyAction !== null}
                  onClick={() => void handleRetryProvision()}
                >
                  {busyAction === 'retry' ? <Spinner size="small" /> : null}
                  {t('cloudMachines.retryCreation', 'Retry creation')}
                </Button>
              ) : null}
              {canWakeCloudMachineDisplayState(displayState, cloudMachine.lifecycleState) &&
              onWake ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={busyAction !== null || isUpdatingSpec}
                  onClick={() => void handleWake()}
                >
                  {busyAction === 'wake' ? <Spinner size="small" /> : null}
                  {t('cloudMachines.compute.wakeAction', 'Wake')}
                </Button>
              ) : null}
              {canSleepCloudMachineDisplayState(displayState, cloudMachine.lifecycleState) &&
              onSleep ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={busyAction !== null || isUpdatingSpec}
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
          helper={isError ? cloudMachine.region || undefined : specHelper}
        >
          {controlsEnabled && !isProvisioning && !isError && onUpdateSpec ? (
            <div
              role="group"
              aria-label={t('cloudMachines.compute.specLabel', 'Compute size')}
              {...stylex.props(styles.segmentedTray)}
            >
              {shapeItems.map((item) => {
                const selected = item.value === cloudMachine.shape;
                return (
                  <Button
                    key={item.value}
                    type="button"
                    size="small"
                    variant={selected ? 'secondary' : 'ghost'}
                    aria-pressed={selected}
                    disabled={busyAction !== null || isUpdatingSpec}
                    onClick={() => {
                      if (!selected) {
                        setPendingShape(item.value);
                      }
                    }}
                  >
                    {item.label}
                  </Button>
                );
              })}
            </div>
          ) : (
            <Badge>{formatCloudMachineShapeLabel(cloudMachine.shape, t)}</Badge>
          )}
        </CompactRow>

        {!isProvisioning && !isError ? (
          <p {...stylex.props(styles.autoSleepNote)}>
            {t(
              'cloudMachines.compute.autoSleepNote',
              'Stays awake while an agent is running. Automatically sleeps after 5 minutes when idle or waiting for approval — files are preserved, background processes pause, and it wakes automatically when you send a message or approve.'
            )}
          </p>
        ) : null}

        {controlsEnabled && !isProvisioning && onRemove ? (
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
                    'Changing compute size from {{current}} to {{next}} will restart this cloud machine (about 10–20 seconds).',
                    {
                      current: formatCloudMachineShapeLabel(cloudMachine.shape, t),
                      next: formatCloudMachineShapeLabel(pendingShape, t),
                    }
                  )
                : null}
            </AlertDialog.Description>
            {pendingShape ? (
              <div {...stylex.props(styles.confirmDetails)}>
                <ul {...stylex.props(styles.confirmList)}>
                  <li>
                    {t(
                      'cloudMachines.compute.confirmSpecFilesPreserved',
                      'Workspace files stored on disk are preserved.'
                    )}
                  </li>
                  <li>
                    {t(
                      'cloudMachines.compute.confirmSpecProcessesStopped',
                      'Running agent tasks and background processes will stop during the 10–20 second restart.'
                    )}
                  </li>
                </ul>
                {activeSessionCount > 0 ? (
                  <p {...stylex.props(styles.activeWarning)}>
                    {t(
                      'cloudMachines.compute.confirmSpecActiveSessionsWarning',
                      '{{count}} active session(s) on this cloud machine will be interrupted by the restart.',
                      { count: activeSessionCount }
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}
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

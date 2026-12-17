import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Cloud } from 'lucide-react';
import type {
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import { useCloudAction } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { cloudMachinesDeveloperGateAtom } from '@/atoms/settings';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useOpenSettings } from '@/hooks/use-open-settings';
import {
  useCloudMachineDeveloperAccess,
  useWorkspaceCloudMachines,
} from '@/hooks/use-workspace-cloud-machines';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  CLOUD_MACHINE_SHAPE_OPTIONS,
  formatCloudMachineProvisionStage,
  formatCloudMachineShapeLabel,
  isReadyCloudMachineLifecycle,
  mapCloudMachineOperationError,
  resolveCloudMachineQuotaCounts,
} from '@/lib/cloud-machines';
import { Dialog } from '@/ui/dialog';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeSpace,
} from '../../style/theme-scale.stylex';

const DEFAULT_CLOUD_MACHINE_NAME = 'Lody Cloud Machine';

const styles = stylex.create({
  form: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1.5],
  },
  label: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  errorText: {
    margin: 0,
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.destructive,
  },
  mutedText: {
    margin: 0,
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.mutedForeground,
  },
  quotaRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  actions: {
    display: 'flex',
    justifyContent: 'flex-end',
  },
  connectedTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
  },
  icon14: { width: themeSpace[3.5], height: themeSpace[3.5] },
  icon20: { width: themeSpace[5], height: themeSpace[5] },
  iconSuccess: { color: themeColors.statusSuccess },
});

/**
 * The single owner of the cloud-machine creation gate: cloud-account capability,
 * the developer/beta gate and a non-E2EE workspace must all hold before the
 * workspace access query runs, and only supported+active access is exposed.
 */
export function useCloudMachineCreateEntry(options?: { enabled?: boolean }): {
  access: CloudMachineWorkspaceAccess | null;
  cloudMachines: readonly CloudMachineSummary[];
  quotaFull: boolean;
} {
  const cloudAccountAvailable = useAppCapability('cloudAccount');
  const developerGate = useAtomValue(cloudMachinesDeveloperGateAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const { machines: cloudMachines } = useWorkspaceCloudMachines();
  // Existing cloud machines are not blocked behind the local developer gate.
  const enabled =
    cloudAccountAvailable &&
    (developerGate || cloudMachines.length > 0) &&
    !isE2eeWorkspace &&
    options?.enabled !== false;
  const { access } = useCloudMachineDeveloperAccess({ enabled, workspaceId });
  const activeAccess = enabled && access?.supported && access.status === 'active' ? access : null;
  return {
    access: activeAccess,
    cloudMachines,
    quotaFull: activeAccess
      ? !resolveCloudMachineQuotaCounts(activeAccess, cloudMachines).hasQuotaAvailable
      : false,
  };
}

export type CloudMachineProvisionPhase =
  | { kind: 'idle' }
  | { kind: 'provisioning' }
  | { kind: 'failed'; message: string }
  | { kind: 'connected'; machine: CloudMachineSummary };

/**
 * Provisioning lifecycle shared by the settings create dialog and the pairing
 * dialog's Cloud tab. `reset()` bumps an epoch so a late resolution from before
 * the reset is dropped: closing a dialog mid-provision must never resurrect
 * the connected state on the next open.
 */
export function useCloudMachineProvision(
  onProvision: (args: {
    displayName: string;
    shape: CloudMachineShape;
  }) => Promise<CloudMachineSummary>
): {
  phase: CloudMachineProvisionPhase;
  submit: (args: { displayName: string; shape: CloudMachineShape }) => void;
  reset: () => void;
} {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<CloudMachineProvisionPhase>({ kind: 'idle' });
  const epochRef = useRef(0);
  // A ref guards re-entry: within one render batch the phase closure is still
  // stale, so rapid double submits must not start two provisions.
  const provisioningRef = useRef(false);

  const onProvisionRef = useRef(onProvision);
  onProvisionRef.current = onProvision;
  // Stable identities: consumers put reset in effect deps (close resets), so a
  // fresh closure each render would re-fire the effect in a render loop.
  const reset = useCallback(() => {
    epochRef.current += 1;
    provisioningRef.current = false;
    setPhase({ kind: 'idle' });
  }, []);
  const submit = useCallback(
    (args: { displayName: string; shape: CloudMachineShape }) => {
      if (provisioningRef.current) return;
      provisioningRef.current = true;
      const epoch = epochRef.current;
      setPhase({ kind: 'provisioning' });
      void (async () => {
        try {
          const machine = await onProvisionRef.current(args);
          if (epochRef.current !== epoch) return;
          provisioningRef.current = false;
          setPhase({ kind: 'connected', machine });
        } catch (cause) {
          if (epochRef.current !== epoch) return;
          provisioningRef.current = false;
          setPhase({
            kind: 'failed',
            message: mapCloudMachineOperationError(
              cause,
              t(
                'cloudMachines.pairing.provisionFailed',
                'Could not add Lody Machine. Please try again.'
              ),
              t
            ),
          });
        }
      })();
    },
    [t]
  );
  return { phase, submit, reset };
}

export function CloudMachineProvisionForm({
  access,
  cloudMachines,
  provisioning,
  error,
  onSubmit,
  quotaAction,
}: {
  access: CloudMachineWorkspaceAccess;
  cloudMachines?: readonly CloudMachineSummary[];
  provisioning: boolean;
  error: string | null;
  onSubmit: (args: { displayName: string; shape: CloudMachineShape }) => void;
  quotaAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const nameId = useId();
  const shapeId = useId();
  const [displayName, setDisplayName] = useState('');
  const [shape, setShape] = useState<CloudMachineShape>(access.defaultShape ?? 'm-4');
  const quota = resolveCloudMachineQuotaCounts(access, cloudMachines ?? []);

  if (!quota.hasQuotaAvailable) {
    return (
      <div {...stylex.props(styles.quotaRow)}>
        <p {...stylex.props(styles.mutedText)}>
          {t('cloudMachines.pairing.limitReached', '{{active}}/{{max}} cloud machine added', {
            active: quota.readyCount,
            max: quota.maxMachines,
          })}
        </p>
        {quotaAction}
      </div>
    );
  }

  return (
    <form
      {...stylex.props(styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        if (provisioning) return;
        onSubmit({
          displayName: displayName.trim() || DEFAULT_CLOUD_MACHINE_NAME,
          shape,
        });
      }}
    >
      <div {...stylex.props(styles.field)}>
        <label htmlFor={nameId} {...stylex.props(styles.label)}>
          {t('cloudMachines.pairing.nameLabel', 'Machine name')}
        </label>
        <Input
          id={nameId}
          size="small"
          value={displayName}
          disabled={provisioning}
          placeholder={DEFAULT_CLOUD_MACHINE_NAME}
          onChange={(event) => setDisplayName(event.target.value)}
        />
      </div>
      <div {...stylex.props(styles.field)}>
        <span id={shapeId} {...stylex.props(styles.label)}>
          {t('cloudMachines.pairing.shapeLabel', 'Compute size')}
        </span>
        <ToggleGroup<CloudMachineShape>
          aria-labelledby={shapeId}
          size="small"
          wrap
          disabled={provisioning}
          value={[shape]}
          onValueChange={(next) => {
            const selected = next[0];
            if (selected) setShape(selected);
          }}
        >
          {CLOUD_MACHINE_SHAPE_OPTIONS.map((option) => {
            const allowed =
              access.allowedShapes.length === 0 || access.allowedShapes.includes(option.shape);
            return (
              <Toggle key={option.shape} value={option.shape} disabled={!allowed}>
                {formatCloudMachineShapeLabel(option.shape, t)}
              </Toggle>
            );
          })}
        </ToggleGroup>
      </div>
      {error ? <p {...stylex.props(styles.errorText)}>{error}</p> : null}
      <div {...stylex.props(styles.actions)}>
        <Button type="submit" disabled={provisioning}>
          {provisioning ? <Spinner size="small" /> : null}
          {t('cloudMachines.pairing.addButton', 'Add Lody Machine')}
        </Button>
      </div>
    </form>
  );
}

export function CloudMachineCreateDialog({
  open,
  onOpenChange,
  access,
  cloudMachines,
  onProvision,
  onConfigureAgents,
  onOpenMachine,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  access: CloudMachineWorkspaceAccess;
  cloudMachines?: readonly CloudMachineSummary[];
  onProvision: (args: {
    displayName: string;
    shape: CloudMachineShape;
  }) => Promise<CloudMachineSummary>;
  onConfigureAgents: (machineId: MachineId) => void;
  onOpenMachine: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  const { phase, submit, reset } = useCloudMachineProvision(onProvision);
  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) reset();
  };

  const connectedMachine = phase.kind === 'connected' ? phase.machine : null;
  const connectedMachineId = connectedMachine?.lodyMachineId as MachineId | undefined;
  const connectedReady = connectedMachine
    ? isReadyCloudMachineLifecycle(connectedMachine.lifecycleState)
    : false;
  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content width="30rem">
        {connectedMachine && connectedMachineId && !connectedReady ? (
          <>
            <Dialog.Header>
              <Dialog.Title xstyle={styles.connectedTitle}>
                <Spinner size="small" />
                {t('cloudMachines.pairing.provisioningTitle', 'Creating {{machine}}…', {
                  machine: connectedMachine.displayName ?? connectedMachineId,
                })}
              </Dialog.Title>
              <Dialog.Description>
                {formatCloudMachineProvisionStage(connectedMachine.provisionStage, t)}
              </Dialog.Description>
            </Dialog.Header>
            <p {...stylex.props(styles.mutedText)}>
              {t(
                'cloudMachines.provisioning.safeToCloseHint',
                "Usually takes 30–90 seconds. You can close this window and we'll notify you when it's ready."
              )}
            </p>
            <Dialog.Footer>
              <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
                {t('common.close', 'Close')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  handleOpenChange(false);
                  onOpenMachine(connectedMachineId);
                }}
              >
                {t('cloudMachines.create.openMachine', 'Open machine')}
              </Button>
            </Dialog.Footer>
          </>
        ) : connectedMachine && connectedMachineId ? (
          <>
            <Dialog.Header>
              <Dialog.Title xstyle={styles.connectedTitle}>
                <CheckCircle2
                  {...stylex.props(styles.icon20, styles.iconSuccess)}
                  aria-hidden="true"
                />
                {t('machinePairing.connectedTitle', 'Machine connected')}
              </Dialog.Title>
              <Dialog.Description>
                {t(
                  'machinePairing.configureDescription',
                  'Configure the coding agents available on {{machine}}.',
                  { machine: connectedMachine.displayName ?? connectedMachineId }
                )}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer>
              <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
                {t('machinePairing.skipAgentSetup', 'Skip for now')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  handleOpenChange(false);
                  onOpenMachine(connectedMachineId);
                }}
              >
                {t('cloudMachines.create.openMachine', 'Open machine')}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  handleOpenChange(false);
                  onConfigureAgents(connectedMachineId);
                }}
              >
                {t('machinePairing.configureAgents', 'Configure agents')}
              </Button>
            </Dialog.Footer>
          </>
        ) : (
          <>
            <Dialog.Header>
              <Dialog.Title>
                {t('cloudMachines.beta.createMachineAction', 'Create cloud machine')}
              </Dialog.Title>
            </Dialog.Header>
            <CloudMachineProvisionForm
              access={access}
              cloudMachines={cloudMachines}
              provisioning={phase.kind === 'provisioning'}
              error={phase.kind === 'failed' ? phase.message : null}
              onSubmit={submit}
            />
          </>
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}

export function CloudMachineCreateButton() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const { access, cloudMachines, quotaFull } = useCloudMachineCreateEntry();
  const startProvisionCloudMachine = useCloudAction(cloudOperations.cloudMachines.startProvision);
  const { openSettings } = useOpenSettings();

  if (!access || !workspaceId) return null;
  return (
    <>
      <Button
        type="button"
        size="small"
        variant="secondary"
        disabled={quotaFull}
        title={
          quotaFull
            ? t('cloudMachines.pairing.limitReached', '{{active}}/{{max}} cloud machine added', {
                active: resolveCloudMachineQuotaCounts(access, cloudMachines).readyCount,
                max: access.maxMachines,
              })
            : undefined
        }
        onClick={() => setOpen(true)}
      >
        <Cloud {...stylex.props(styles.icon14)} aria-hidden="true" />
        {t('cloudMachines.beta.createMachineAction', 'Create cloud machine')}
      </Button>
      <CloudMachineCreateDialog
        open={open}
        onOpenChange={setOpen}
        access={access}
        cloudMachines={cloudMachines}
        onProvision={async ({ displayName, shape }) => {
          const result = await startProvisionCloudMachine({ workspaceId, displayName, shape });
          return result.machine;
        }}
        onConfigureAgents={(machineId) => openSettings('agents', { machineId })}
        onOpenMachine={(machineId) => openSettings('machines', { machineId })}
      />
    </>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { CheckCircle2 } from 'lucide-react';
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
import { useCloudMachineDeveloperAccess } from '@/hooks/use-workspace-cloud-machines';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  CLOUD_MACHINE_SHAPE_OPTIONS,
  formatCloudMachineShapeLabel,
  mapCloudMachineOperationError,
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
  actions: {
    display: 'flex',
    justifyContent: 'flex-end',
  },
  connectedTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
  },
  icon20: { width: themeSpace[5], height: themeSpace[5] },
  iconSuccess: { color: themeColors.statusSuccess },
});

export function CloudMachineProvisionForm({
  access,
  provisioning,
  error,
  onSubmit,
}: {
  access: CloudMachineWorkspaceAccess;
  provisioning: boolean;
  error: string | null;
  onSubmit: (args: { displayName: string; shape: CloudMachineShape }) => void;
}) {
  const { t } = useTranslation();
  const nameId = useId();
  const shapeId = useId();
  const [displayName, setDisplayName] = useState('');
  const [shape, setShape] = useState<CloudMachineShape>(access.defaultShape ?? 'm-4');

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
  onProvision,
  onConfigureAgents,
  onOpenMachine,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  access: CloudMachineWorkspaceAccess;
  onProvision: (args: {
    displayName: string;
    shape: CloudMachineShape;
  }) => Promise<CloudMachineSummary>;
  onConfigureAgents: (machineId: MachineId) => void;
  onOpenMachine: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  const [provisioning, setProvisioning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [provisionedMachine, setProvisionedMachine] = useState<CloudMachineSummary | null>(null);
  const [formEpoch, setFormEpoch] = useState(0);
  const wasOpen = useRef(open);
  const quotaFull = access.activeMachineCount >= access.maxMachines;

  const reset = () => {
    setProvisioning(false);
    setError(null);
    setProvisionedMachine(null);
    setFormEpoch((epoch) => epoch + 1);
  };
  useEffect(() => {
    if (wasOpen.current && !open) reset();
    wasOpen.current = open;
  });
  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) reset();
  };
  const handleSubmit = (args: { displayName: string; shape: CloudMachineShape }) => {
    void (async () => {
      setProvisioning(true);
      setError(null);
      try {
        setProvisionedMachine(await onProvision(args));
      } catch (cause) {
        setError(
          mapCloudMachineOperationError(
            cause,
            t(
              'cloudMachines.pairing.provisionFailed',
              'Could not add Lody Machine. Please try again.'
            ),
            t
          )
        );
      } finally {
        setProvisioning(false);
      }
    })();
  };

  const connectedMachineId = provisionedMachine?.lodyMachineId as MachineId | undefined;
  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content width="30rem">
        {provisionedMachine && connectedMachineId ? (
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
                  { machine: provisionedMachine.displayName ?? connectedMachineId }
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
            {quotaFull ? (
              <p {...stylex.props(styles.mutedText)}>
                {t('cloudMachines.pairing.limitReached', '{{active}}/{{max}} cloud machine added', {
                  active: access.activeMachineCount,
                  max: access.maxMachines,
                })}
              </p>
            ) : (
              <CloudMachineProvisionForm
                key={formEpoch}
                access={access}
                provisioning={provisioning}
                error={error}
                onSubmit={handleSubmit}
              />
            )}
          </>
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}

export function useCloudMachineCreateEntry(): {
  available: boolean;
  access: CloudMachineWorkspaceAccess | null;
  quotaFull: boolean;
} {
  const cloudAccountAvailable = useAppCapability('cloudAccount');
  const developerGate = useAtomValue(cloudMachinesDeveloperGateAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const enabled = cloudAccountAvailable && developerGate && !isE2eeWorkspace;
  const { access } = useCloudMachineDeveloperAccess({ enabled, workspaceId });
  const activeAccess = enabled && access?.supported && access.status === 'active' ? access : null;
  return {
    available: activeAccess !== null,
    access: activeAccess,
    quotaFull: activeAccess ? activeAccess.activeMachineCount >= activeAccess.maxMachines : false,
  };
}

export function CloudMachineCreateDialogContainer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const { access } = useCloudMachineCreateEntry();
  const provisionCloudMachine = useCloudAction(cloudOperations.cloudMachines.provision);
  const { openSettings } = useOpenSettings();

  if (!access || !workspaceId) return null;
  return (
    <CloudMachineCreateDialog
      open={open}
      onOpenChange={onOpenChange}
      access={access}
      onProvision={async ({ displayName, shape }) => {
        const result = await provisionCloudMachine({ workspaceId, displayName, shape });
        return result.machine;
      }}
      onConfigureAgents={(machineId) => openSettings('agents', { machineId })}
      onOpenMachine={(machineId) => openSettings('machines', { machineId })}
    />
  );
}

import * as stylex from '@stylexjs/stylex';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { getServerNow, type MachinePairingStatus } from '@lody/shared';
import type {
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  Download,
  Laptop,
  Terminal,
  TerminalSquare,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { useConvexErrorMessage } from '@/hooks/use-convex-error-message';
import {
  CLOUD_MACHINE_SHAPE_OPTIONS,
  formatCloudMachineLastError,
  formatCloudMachineProvisionStage,
  formatCloudMachineShapeLabel,
  isErrorCloudMachineLifecycle,
  isReadyCloudMachineLifecycle,
  mapCloudMachineOperationError,
  resolveCloudMachineQuotaCounts,
  selectWorkspaceCloudMachines,
} from '@/lib/cloud-machines';
import { CloudMachineSpecBadge } from '@/components/shared/cloud-machine-status';

import { writeTextToClipboard } from '@/lib/clipboard';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Input } from '@lody/ui/input';
import { Tabs } from '@lody/ui/tabs';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { Dialog } from '@/ui/dialog';
import { Tooltip } from '@lody/ui/tooltip';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

const LODY_DESKTOP_DOWNLOAD_URL = 'https://lody.ai/download';

export type PairingMethod = 'cli' | 'desktop' | 'cloud';

const styles = stylex.create({
  spinnerMuted: { color: 'hsl(var(--muted-foreground) / 1)' },
  connectedTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
  },
  /* Glyphs */
  icon20: { width: themeSpace[5], height: themeSpace[5] },
  icon16: { width: themeSpace[4], height: themeSpace[4] },
  icon14: { width: themeSpace[3.5], height: themeSpace[3.5] },
  icon32: { width: themeSpace[8], height: themeSpace[8] },
  iconMuted: { color: themeColors.mutedForeground },
  iconSuccess: { color: themeColors.statusSuccess },
  iconError: { color: themeColors.destructive },
  iconShrink: { flexShrink: 0 },

  /* State bodies that replace a method's content */
  waiting: {
    display: 'flex',
    minHeight: 'calc(var(--spacing) * 32)',
    alignItems: 'center',
    justifyContent: 'center',
    color: themeColors.mutedForeground,
  },
  centered: {
    display: 'flex',
    minHeight: 'calc(var(--spacing) * 32)',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: themeSpace[3],
    textAlign: 'center',
  },
  centeredTall: {
    display: 'flex',
    minHeight: 'calc(var(--spacing) * 44)',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: themeSpace[3],
    textAlign: 'center',
  },
  errorText: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.destructive,
  },
  mutedText: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.mutedForeground,
  },
  title: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.medium,
  },
  caption: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },

  /* The method strip and the one panel under it */
  methods: { gap: themeSpace[4] },
  tabLabel: { display: 'inline-flex', alignItems: 'center', gap: themeSpace[1.5] },
  /* A phone-width strip keeps the words and drops the glyphs. */
  tabGlyph: { display: { default: 'block', '@media (max-width: 480px)': 'none' } },
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
    minHeight: 'calc(var(--spacing) * 40)',
  },
  panelHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[3],
    flexWrap: 'wrap',
  },

  /* The command: one recessed well holding the value, its copy action inside */
  command: {
    position: 'relative',
    borderRadius: themeRadius.lg,
    backgroundColor: field.background,
    boxShadow: field.well,
    paddingBlock: themeSpace[3],
    paddingLeft: themeSpace[3.5],
    paddingRight: themeSpace[11],
  },
  commandText: {
    display: 'block',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontSize: themeFontSize.xs,
    lineHeight: themeSpace[5],
    color: themeColors.foreground,
    userSelect: 'text',
  },
  commandCopyOffset: {
    position: 'absolute',
    right: themeSpace[1.5],
    top: themeSpace[1.5],
  },
  expiry: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: themeSpace[1.5],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  expiryGlyph: { marginTop: '1px' },

  /* Desktop */
  desktopBody: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: themeSpace[3],
    flexGrow: 1,
    textAlign: 'center',
    paddingBlock: themeSpace[4],
  },
  desktopGlyph: {
    display: 'flex',
    height: themeSpace[11],
    width: themeSpace[11],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.lg,
    backgroundColor: field.background,
    boxShadow: field.well,
  },

  /* Cloud */
  cloudForm: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'max-content minmax(0, 1fr)',
      '@media (max-width: 480px)': 'minmax(0, 1fr)',
    },
    alignItems: 'center',
    columnGap: themeSpace[4],
    rowGap: themeSpace[2.5],
  },
  cloudLabel: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
  },
  cloudActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[3],
    marginTop: themeSpace[1],
  },
  cloudError: { marginRight: 'auto' },
  cloudQuotaRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  cloudStatusCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2.5],
    borderRadius: themeRadius.lg,
    backgroundColor: field.background,
    boxShadow: field.well,
    padding: themeSpace[3.5],
  },
  cloudStatusHead: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  cloudStatusActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[2],
    flexWrap: 'wrap',
    marginTop: themeSpace[1],
  },
});

export type MachinePairingCloudProvisionConfig = {
  access: CloudMachineWorkspaceAccess;
  cloudMachines?: readonly CloudMachineSummary[];
  onProvision: (args: {
    displayName: string;
    shape: CloudMachineShape;
  }) => Promise<CloudMachineSummary>;
  onRemove?: (lodyMachineId: string) => Promise<void>;
  onOpenMachineSettings: (machineId?: string) => void;
  onConfigureAgents?: (machineId: string) => void;
};

export type MachinePairingDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultTab?: PairingMethod;
  requestId: string | null;
  status: MachinePairingStatus | null;
  machineId?: string;
  machineName?: string;
  command: string | null;
  windowsCommand?: string | null;
  expiresAt: number | null;
  creating: boolean;
  createError: string | null;
  onRetry: () => void;
  onCancelRequest: () => Promise<void>;
  onConfigureAgents: () => void;
  cloudMachineProvision?: MachinePairingCloudProvisionConfig | null;
};

function formatRemainingTime(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function MachinePairingDialog({
  open,
  onOpenChange,
  defaultTab,
  requestId,
  status,
  machineId,
  machineName,
  command,
  windowsCommand,
  expiresAt,
  creating,
  createError,
  onRetry,
  onCancelRequest,
  onConfigureAgents,
  cloudMachineProvision = null,
}: MachinePairingDialogProps) {
  const { t } = useTranslation();
  const getConvexErrorMessage = useConvexErrorMessage();
  const [method, setMethod] = useState<PairingMethod>(defaultTab ?? 'cli');
  const [commandPlatform, setCommandPlatform] = useState<'unix' | 'windows'>('unix');
  const cloudNameId = useId();
  const cloudShapeLabelId = useId();
  const activeCommand = commandPlatform === 'windows' && windowsCommand ? windowsCommand : command;
  const [now, setNow] = useState(() => getServerNow());
  const defaultCloudShape: CloudMachineShape = cloudMachineProvision?.access.defaultShape ?? 'm-4';
  const [cloudDisplayName, setCloudDisplayName] = useState('Lody Cloud Machine');
  const [cloudShape, setCloudShape] = useState<CloudMachineShape>(defaultCloudShape);
  const [cloudProvisioning, setCloudProvisioning] = useState(false);
  const [cloudRemoving, setCloudRemoving] = useState(false);
  const [cloudProvisionError, setCloudProvisionError] = useState<string | null>(null);
  const [provisionedCloudMachine, setProvisionedCloudMachine] =
    useState<CloudMachineSummary | null>(null);
  const [observedProvisioningMachineId, setObservedProvisioningMachineId] = useState<string | null>(
    null
  );
  const userSelectedTabRef = useRef(false);

  const cloudCardActive = Boolean(
    cloudMachineProvision &&
    cloudMachineProvision.access.supported &&
    cloudMachineProvision.access.status === 'active'
  );
  const workspaceCloudMachines = cloudMachineProvision?.cloudMachines ?? [];
  const selectedCloudMachines = useMemo(
    () => selectWorkspaceCloudMachines(workspaceCloudMachines),
    [workspaceCloudMachines]
  );
  const provisioningCloudMachine = selectedCloudMachines.primaryProvisioning;
  const readyCloudMachine = selectedCloudMachines.primaryReady;
  const failedCloudMachine =
    !provisioningCloudMachine && !readyCloudMachine ? selectedCloudMachines.primaryFailed : null;

  useEffect(() => {
    if (!open) {
      userSelectedTabRef.current = false;
      setMethod(defaultTab ?? 'cli');
      setProvisionedCloudMachine(null);
      setObservedProvisioningMachineId(null);
      setCloudProvisionError(null);
      setCloudProvisioning(false);
      setCloudRemoving(false);
      setCloudDisplayName('Lody Cloud Machine');
      setCloudShape(defaultCloudShape);
      return;
    }
    if (!userSelectedTabRef.current) {
      if (cloudCardActive && (defaultTab === 'cloud' || provisioningCloudMachine !== null)) {
        setMethod('cloud');
      } else if (defaultTab && (defaultTab !== 'cloud' || cloudCardActive)) {
        setMethod(defaultTab);
      }
    }
  }, [cloudCardActive, defaultCloudShape, defaultTab, open, provisioningCloudMachine]);

  useEffect(() => {
    if (!open) return;
    if (provisioningCloudMachine) {
      setObservedProvisioningMachineId(provisioningCloudMachine.lodyMachineId);
      return;
    }
    if (!observedProvisioningMachineId) return;
    const matched = workspaceCloudMachines.find(
      (machine) => machine.lodyMachineId === observedProvisioningMachineId
    );
    if (!matched) {
      setObservedProvisioningMachineId(null);
      return;
    }
    if (isReadyCloudMachineLifecycle(matched.lifecycleState)) {
      setProvisionedCloudMachine(matched);
      setObservedProvisioningMachineId(null);
    } else if (isErrorCloudMachineLifecycle(matched.lifecycleState)) {
      setObservedProvisioningMachineId(null);
    }
  }, [observedProvisioningMachineId, open, provisioningCloudMachine, workspaceCloudMachines]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(getServerNow()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const remainingLabel = useMemo(
    () => (expiresAt ? formatRemainingTime(expiresAt - now) : null),
    [expiresAt, now]
  );

  const copyCommand = async () => {
    if (!activeCommand) return;
    const copied = await writeTextToClipboard(activeCommand);
    if (copied) {
      toast.success(t('machinePairing.commandCopied', 'Command copied'));
    } else {
      toast.error(t('machinePairing.commandCopyFailed', 'Could not copy command'));
    }
  };

  const cancel = async () => {
    if (!requestId) return;
    try {
      await onCancelRequest();
      onOpenChange(false);
    } catch (error) {
      toast.error(
        getConvexErrorMessage(
          error,
          t('machinePairing.cancelFailed', 'Could not cancel this request')
        )
      );
    }
  };

  const downloadDesktop = () => {
    window.open(LODY_DESKTOP_DOWNLOAD_URL, '_blank', 'noopener,noreferrer');
  };

  const handleProvisionCloudMachine = async (override?: {
    displayName: string;
    shape: CloudMachineShape;
  }) => {
    if (!cloudMachineProvision || cloudProvisioning || cloudRemoving) return;
    setCloudProvisioning(true);
    setCloudProvisionError(null);
    try {
      const displayName =
        override?.displayName ?? (cloudDisplayName.trim() || 'Lody Cloud Machine');
      const shape = override?.shape ?? cloudShape;
      const machine = await cloudMachineProvision.onProvision({
        displayName,
        shape,
      });
      if (isReadyCloudMachineLifecycle(machine.lifecycleState)) {
        setProvisionedCloudMachine(machine);
      } else {
        setObservedProvisioningMachineId(machine.lodyMachineId);
      }
    } catch (error) {
      setCloudProvisionError(
        mapCloudMachineOperationError(
          error,
          t(
            'cloudMachines.pairing.provisionFailed',
            'Could not add Lody Machine. Please try again.'
          ),
          t
        )
      );
    } finally {
      setCloudProvisioning(false);
    }
  };

  const handleRemoveFailedCloudMachine = async (lodyMachineId: string) => {
    if (!cloudMachineProvision?.onRemove || cloudRemoving || cloudProvisioning) return;
    setCloudRemoving(true);
    setCloudProvisionError(null);
    try {
      await cloudMachineProvision.onRemove(lodyMachineId);
    } catch (error) {
      setCloudProvisionError(
        mapCloudMachineOperationError(
          error,
          t('cloudMachines.compute.removeFailed', 'Could not remove cloud machine.'),
          t
        )
      );
    } finally {
      setCloudRemoving(false);
    }
  };

  const connectedMachineId = provisionedCloudMachine?.lodyMachineId ?? machineId;
  const connectedMachineName = provisionedCloudMachine?.displayName ?? machineName;
  const connected = Boolean(provisionedCloudMachine || (status === 'registered' && machineId));

  const cloudQuota = cloudMachineProvision
    ? resolveCloudMachineQuotaCounts(cloudMachineProvision.access, workspaceCloudMachines)
    : null;
  const cloudQuotaFull = Boolean(cloudQuota && !cloudQuota.hasQuotaAvailable);
  const visibleMethod: PairingMethod = method === 'cloud' && !cloudCardActive ? 'cli' : method;

  const commandPanelBody = creating ? (
    <div {...stylex.props(styles.waiting)}>
      <Spinner diameter="calc(var(--spacing) * 5)" aria-hidden="true" />
    </div>
  ) : createError ? (
    <div {...stylex.props(styles.centered)}>
      <p {...stylex.props(styles.errorText)}>
        {t('machinePairing.createFailed', 'Could not create a connection request.')}
      </p>
      <Button variant="secondary" onClick={onRetry}>
        {t('common.retry', 'Retry')}
      </Button>
    </div>
  ) : status === 'pending' ? (
    <>
      <div {...stylex.props(styles.panelHead)}>
        <p {...stylex.props(styles.caption)}>
          {t(
            'machinePairing.cliOptionDescription',
            'Run this command on the machine you want to connect.'
          )}
        </p>
        {windowsCommand ? (
          <ToggleGroup<'unix' | 'windows'>
            size="small"
            value={[commandPlatform]}
            onValueChange={(next) => {
              const [platform] = next;
              if (platform) setCommandPlatform(platform);
            }}
          >
            <Toggle value="unix">{t('machinePairing.unixShell', 'macOS / Linux')}</Toggle>
            <Toggle value="windows">
              {t('machinePairing.windowsShell', 'Windows (PowerShell)')}
            </Toggle>
          </ToggleGroup>
        ) : null}
      </div>
      <div {...stylex.props(styles.command)}>
        {/* `font-mono` is the app's own global class, and its rule already
          names `code`, so the element keeps the mono face without the class. */}
        <code data-text-selectable {...stylex.props(styles.commandText)}>
          {activeCommand}
        </code>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="small"
                icon
                xstyle={styles.commandCopyOffset}
                onClick={() => void copyCommand()}
                aria-label={t('machinePairing.copyCommand', 'Copy command')}
              >
                <Copy {...stylex.props(styles.icon14)} aria-hidden="true" />
              </Button>
            }
          />
          <Tooltip.Content>{t('machinePairing.copyCommand', 'Copy command')}</Tooltip.Content>
        </Tooltip.Root>
      </div>
      <p {...stylex.props(styles.expiry)}>
        <Clock
          {...stylex.props(styles.icon14, styles.iconShrink, styles.expiryGlyph)}
          aria-hidden="true"
        />
        {t(
          'machinePairing.expiresIn',
          'This command expires in {{time}} and can only be used to connect one machine.',
          { time: remainingLabel ?? '30:00' }
        )}
      </p>
    </>
  ) : (
    <div {...stylex.props(styles.centered)}>
      <p {...stylex.props(styles.mutedText)}>
        {status === 'cancelled'
          ? t('machinePairing.cancelled', 'This connection request was cancelled.')
          : t('machinePairing.expired', 'This connection request has expired.')}
      </p>
      <Button variant="secondary" onClick={onRetry}>
        {t('machinePairing.createNew', 'Create a new request')}
      </Button>
    </div>
  );

  const desktopPanelBody = (
    <div {...stylex.props(styles.desktopBody)}>
      <div {...stylex.props(styles.desktopGlyph)}>
        <Laptop {...stylex.props(styles.icon20, styles.iconMuted)} aria-hidden="true" />
      </div>
      <p {...stylex.props(styles.caption)}>
        {t(
          'machinePairing.desktopOptionDescription',
          'Install the desktop app to connect this machine.'
        )}
      </p>
      <Button variant="secondary" onClick={downloadDesktop}>
        <Download {...stylex.props(styles.icon16)} aria-hidden="true" />
        {t('machinePairing.downloadDesktop', 'Download Lody Desktop')}
      </Button>
    </div>
  );

  const cloudPanelBody =
    cloudCardActive && cloudMachineProvision ? (
      <>
        <p {...stylex.props(styles.caption)}>
          {t(
            'cloudMachines.pairing.cardDescription',
            'Provision an always-available cloud machine that sleeps automatically when idle.'
          )}
        </p>
        {provisioningCloudMachine ? (
          <div {...stylex.props(styles.cloudStatusCard)}>
            <div {...stylex.props(styles.cloudStatusHead)}>
              <Spinner size="small" />
              <span {...stylex.props(styles.title)}>
                {t('cloudMachines.pairing.provisioningTitle', 'Creating {{machine}}…', {
                  machine: provisioningCloudMachine.displayName,
                })}
              </span>
              <CloudMachineSpecBadge shape={provisioningCloudMachine.shape} />
            </div>
            <p {...stylex.props(styles.caption)}>
              {formatCloudMachineProvisionStage(provisioningCloudMachine.provisionStage, t)}
            </p>
            <p {...stylex.props(styles.caption)}>
              {t(
                'cloudMachines.provisioning.safeToCloseHint',
                "Usually takes 30–90 seconds. You can close this window and we'll notify you when it's ready."
              )}
            </p>
            <div {...stylex.props(styles.cloudStatusActions)}>
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => {
                  onOpenChange(false);
                  cloudMachineProvision.onOpenMachineSettings(
                    provisioningCloudMachine.lodyMachineId
                  );
                }}
              >
                {t('cloudMachines.pairing.openMachineSettings', 'Settings → Machines')}
              </Button>
            </div>
          </div>
        ) : failedCloudMachine ? (
          <div {...stylex.props(styles.cloudStatusCard)}>
            <div {...stylex.props(styles.cloudStatusHead)}>
              <AlertCircle
                {...stylex.props(styles.icon16, styles.iconError, styles.iconShrink)}
                aria-hidden="true"
              />
              <span {...stylex.props(styles.title)}>
                {t('cloudMachines.pairing.failedTitle', 'Cloud machine creation failed')}
              </span>
              <CloudMachineSpecBadge shape={failedCloudMachine.shape} />
            </div>
            <p {...stylex.props(styles.caption)}>
              {formatCloudMachineLastError(failedCloudMachine.lastError, t) ??
                t(
                  'cloudMachines.beta.failedFallback',
                  'Cloud machine creation failed. You can retry creating it.'
                )}
            </p>
            {cloudProvisionError ? (
              <p {...stylex.props(styles.errorText)}>{cloudProvisionError}</p>
            ) : null}
            <div {...stylex.props(styles.cloudStatusActions)}>
              {cloudMachineProvision.onRemove ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  tone="destructive"
                  disabled={cloudProvisioning || cloudRemoving}
                  onClick={() =>
                    void handleRemoveFailedCloudMachine(failedCloudMachine.lodyMachineId)
                  }
                >
                  {cloudRemoving ? <Spinner size="small" /> : null}
                  {t('workspace.machines.removeAction', 'Remove')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="primary"
                size="small"
                disabled={cloudProvisioning || cloudRemoving}
                onClick={() =>
                  void handleProvisionCloudMachine({
                    displayName: failedCloudMachine.displayName,
                    shape: failedCloudMachine.shape,
                  })
                }
              >
                {cloudProvisioning ? <Spinner size="small" /> : null}
                {t('cloudMachines.retryCreation', 'Retry creation')}
              </Button>
            </div>
          </div>
        ) : !cloudQuotaFull ? (
          <>
            <div {...stylex.props(styles.cloudForm)}>
              <label htmlFor={cloudNameId} {...stylex.props(styles.cloudLabel)}>
                {t('cloudMachines.pairing.nameLabel', 'Machine name')}
              </label>
              <Input
                id={cloudNameId}
                size="small"
                value={cloudDisplayName}
                disabled={cloudProvisioning}
                placeholder="Lody Cloud Machine"
                onChange={(event) => {
                  setCloudDisplayName(event.target.value);
                  if (cloudProvisionError) setCloudProvisionError(null);
                }}
              />
              <span id={cloudShapeLabelId} {...stylex.props(styles.cloudLabel)}>
                {t('cloudMachines.pairing.shapeLabel', 'Compute size')}
              </span>
              <ToggleGroup<CloudMachineShape>
                size="small"
                wrap
                aria-labelledby={cloudShapeLabelId}
                value={[cloudShape]}
                onValueChange={(next) => {
                  const [shape] = next;
                  if (shape) setCloudShape(shape);
                }}
              >
                {CLOUD_MACHINE_SHAPE_OPTIONS.map((option) => {
                  const allowed =
                    cloudMachineProvision.access.allowedShapes.length === 0 ||
                    cloudMachineProvision.access.allowedShapes.includes(option.shape);
                  return (
                    <Toggle
                      key={option.shape}
                      value={option.shape}
                      disabled={cloudProvisioning || !allowed}
                    >
                      {formatCloudMachineShapeLabel(option.shape, t)}
                    </Toggle>
                  );
                })}
              </ToggleGroup>
            </div>
            <div {...stylex.props(styles.cloudActions)}>
              {cloudProvisionError ? (
                <p {...stylex.props(styles.errorText, styles.cloudError)}>{cloudProvisionError}</p>
              ) : null}
              <Button
                type="button"
                variant="primary"
                disabled={cloudProvisioning}
                onClick={() => void handleProvisionCloudMachine()}
              >
                {cloudProvisioning ? <Spinner size="small" /> : null}
                {t('cloudMachines.pairing.addButton', 'Add Lody Machine')}
              </Button>
            </div>
          </>
        ) : (
          <div {...stylex.props(styles.cloudQuotaRow)}>
            <p {...stylex.props(styles.mutedText)}>
              {t('cloudMachines.pairing.limitReached', '{{active}}/{{max}} cloud machine added', {
                active: cloudQuota?.readyCount ?? cloudMachineProvision.access.activeMachineCount,
                max: cloudQuota?.maxMachines ?? cloudMachineProvision.access.maxMachines,
              })}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() => {
                onOpenChange(false);
                cloudMachineProvision.onOpenMachineSettings(readyCloudMachine?.lodyMachineId);
              }}
            >
              {t('cloudMachines.pairing.openMachineSettings', 'Settings → Machines')}
            </Button>
          </div>
        )}
      </>
    ) : null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width="34rem">
        {connected ? (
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
                  { machine: connectedMachineName ?? connectedMachineId }
                )}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t('machinePairing.skipAgentSetup', 'Skip for now')}
              </Button>
              <Button
                onClick={() => {
                  onOpenChange(false);
                  if (provisionedCloudMachine && cloudMachineProvision?.onConfigureAgents) {
                    cloudMachineProvision.onConfigureAgents(provisionedCloudMachine.lodyMachineId);
                  } else {
                    onConfigureAgents();
                  }
                }}
              >
                {t('machinePairing.configureAgents', 'Configure agents')}
              </Button>
            </Dialog.Footer>
          </>
        ) : (
          <>
            <Dialog.Header>
              <Dialog.Title>{t('machinePairing.title', 'Connect a machine')}</Dialog.Title>
              <Dialog.Description>
                {t('machinePairing.description', 'Choose how to connect a machine to Lody.')}
              </Dialog.Description>
            </Dialog.Header>

            {status === 'claimed' ? (
              <div {...stylex.props(styles.centeredTall)}>
                <TerminalSquare
                  {...stylex.props(styles.icon32, styles.iconMuted)}
                  aria-hidden="true"
                />
                <div>
                  <p {...stylex.props(styles.title)}>
                    {t('machinePairing.claimed', 'Machine is signing in')}
                  </p>
                  <p {...stylex.props(styles.caption)}>
                    {t('machinePairing.preparingAgents', 'Preparing agent configuration…')}
                  </p>
                </div>
                <Spinner
                  diameter="calc(var(--spacing) * 4)"
                  {...stylex.props(styles.spinnerMuted)}
                  aria-hidden="true"
                />
              </div>
            ) : (
              <Tabs.Root
                value={visibleMethod}
                onValueChange={(value) => {
                  userSelectedTabRef.current = true;
                  setMethod(value as PairingMethod);
                }}
                xstyle={styles.methods}
              >
                <Tabs.List
                  stretch
                  aria-label={t('machinePairing.methodsLabel', 'Connection method')}
                >
                  <Tabs.Tab value="cli">
                    <span {...stylex.props(styles.tabLabel)}>
                      <Terminal
                        {...stylex.props(styles.icon14, styles.tabGlyph)}
                        aria-hidden="true"
                      />
                      {t('machinePairing.cliOptionTitle', 'Command line')}
                    </span>
                  </Tabs.Tab>
                  <Tabs.Tab value="desktop">
                    <span {...stylex.props(styles.tabLabel)}>
                      <Laptop
                        {...stylex.props(styles.icon14, styles.tabGlyph)}
                        aria-hidden="true"
                      />
                      {t('machinePairing.desktopOptionTitle', 'Lody Desktop')}
                    </span>
                  </Tabs.Tab>
                  {cloudCardActive ? (
                    <Tabs.Tab value="cloud">
                      <span {...stylex.props(styles.tabLabel)}>
                        <Cloud
                          {...stylex.props(styles.icon14, styles.tabGlyph)}
                          aria-hidden="true"
                        />
                        {t('cloudMachines.pairing.tabTitle', 'Cloud')}
                        <Badge>{t('cloudMachines.pairing.betaBadge', 'Beta')}</Badge>
                      </span>
                    </Tabs.Tab>
                  ) : null}
                </Tabs.List>
                <Tabs.Panel value="cli" xstyle={styles.panel}>
                  {commandPanelBody}
                </Tabs.Panel>
                <Tabs.Panel value="desktop" xstyle={styles.panel}>
                  {desktopPanelBody}
                </Tabs.Panel>
                {cloudPanelBody ? (
                  <Tabs.Panel value="cloud" xstyle={styles.panel}>
                    {cloudPanelBody}
                  </Tabs.Panel>
                ) : null}
              </Tabs.Root>
            )}

            {status === 'pending' || status === 'claimed' ? (
              <Dialog.Footer>
                <Button variant="ghost" onClick={() => void cancel()}>
                  {t('machinePairing.cancelRequest', 'Cancel connection request')}
                </Button>
              </Dialog.Footer>
            ) : null}
          </>
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}

import * as stylex from '@stylexjs/stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useEffect, useMemo, useState } from 'react';
import { getServerNow, type MachinePairingStatus } from '@lody/shared';
import type {
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import {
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
  formatCloudMachineShapeLabel,
  mapCloudMachineOperationError,
} from '@/lib/cloud-machines';

import { writeTextToClipboard } from '@/lib/clipboard';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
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

const styles = stylex.create({
  spinnerMuted: { color: 'hsl(var(--muted-foreground) / 1)' },
  connectedTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
  },
  downloadSpacing: { marginTop: 'calc(var(--spacing) * 3)' },
  commandCopyOffset: {
    position: 'absolute',
    right: 'calc(var(--spacing) * 1.5)',
    top: 'calc(var(--spacing) * 1.5)',
  },
  /* Glyphs */
  icon20: { width: themeSpace[5], height: themeSpace[5] },
  icon16: { width: themeSpace[4], height: themeSpace[4] },
  icon14: { width: themeSpace[3.5], height: themeSpace[3.5] },
  icon32: { width: themeSpace[8], height: themeSpace[8] },
  iconMuted: { color: themeColors.mutedForeground },
  iconSuccess: { color: themeColors.statusSuccess },
  iconShrink: { flexShrink: 0 },

  /* The body of the dialog */
  waiting: {
    display: 'flex',
    minHeight: 'calc(var(--spacing) * 40)',
    alignItems: 'center',
    justifyContent: 'center',
    color: themeColors.mutedForeground,
  },
  centered: {
    display: 'flex',
    minHeight: 'calc(var(--spacing) * 40)',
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
  stack: { display: 'flex', flexDirection: 'column', gap: themeSpace[3] },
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

  /* One option card */
  option: {
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    padding: themeSpace[4],
  },
  optionRow: { display: 'flex', alignItems: 'center', gap: themeSpace[3] },
  optionGlyph: {
    display: 'flex',
    height: themeSpace[9],
    width: themeSpace[9],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.md,
    backgroundColor: themeColors.muted,
  },
  optionText: { minWidth: 0 },

  /* The "or" rule between the two options */
  divider: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  dividerRule: {
    height: '1px',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    backgroundColor: themeColors.border,
  },

  /* The command */
  command: {
    position: 'relative',
    marginTop: themeSpace[3],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: 'hsl(var(--muted) / 0.4)',
    padding: themeSpace[3],
    paddingRight: themeSpace[11],
  },
  commandText: {
    display: 'block',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    fontSize: themeFontSize.xs,
    lineHeight: themeSpace[5],
    color: themeColors.foreground,
  },
  expiry: {
    marginTop: themeSpace[3],
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  cloudFields: {
    marginTop: themeSpace[3],
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2.5],
  },
  cloudShapes: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: themeSpace[1.5],
  },
  cloudQuotaRow: {
    marginTop: themeSpace[3],
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
});

export type MachinePairingCloudProvisionConfig = {
  access: CloudMachineWorkspaceAccess;
  onProvision: (args: {
    displayName: string;
    shape: CloudMachineShape;
  }) => Promise<CloudMachineSummary>;
  onOpenMachineSettings: () => void;
  onConfigureAgents?: (machineId: string) => void;
};

export type MachinePairingDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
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
  const [commandPlatform, setCommandPlatform] = useState<'unix' | 'windows'>('unix');
  const activeCommand = commandPlatform === 'windows' && windowsCommand ? windowsCommand : command;
  const [now, setNow] = useState(() => getServerNow());
  const defaultCloudShape: CloudMachineShape = cloudMachineProvision?.access.defaultShape ?? 'm-4';
  const [cloudDisplayName, setCloudDisplayName] = useState('Lody Cloud Machine');
  const [cloudShape, setCloudShape] = useState<CloudMachineShape>(defaultCloudShape);
  const [cloudProvisioning, setCloudProvisioning] = useState(false);
  const [cloudProvisionError, setCloudProvisionError] = useState<string | null>(null);
  const [provisionedCloudMachine, setProvisionedCloudMachine] =
    useState<CloudMachineSummary | null>(null);

  useEffect(() => {
    if (!open) {
      setProvisionedCloudMachine(null);
      setCloudProvisionError(null);
      setCloudProvisioning(false);
      setCloudDisplayName('Lody Cloud Machine');
      setCloudShape(defaultCloudShape);
    }
  }, [defaultCloudShape, open]);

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

  const handleProvisionCloudMachine = async () => {
    if (!cloudMachineProvision || cloudProvisioning) return;
    setCloudProvisioning(true);
    setCloudProvisionError(null);
    try {
      const displayName = cloudDisplayName.trim() || 'Lody Cloud Machine';
      const machine = await cloudMachineProvision.onProvision({
        displayName,
        shape: cloudShape,
      });
      setProvisionedCloudMachine(machine);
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

  const cloudCardActive = Boolean(
    cloudMachineProvision &&
    cloudMachineProvision.access.supported &&
    cloudMachineProvision.access.status === 'active'
  );
  const connectedMachineId = provisionedCloudMachine?.lodyMachineId ?? machineId;
  const connectedMachineName = provisionedCloudMachine?.displayName ?? machineName;
  const connected = Boolean(provisionedCloudMachine || (status === 'registered' && machineId));

  const cloudMachineCardNode =
    cloudCardActive && cloudMachineProvision ? (
      <div {...stylex.props(styles.option)}>
        <div {...stylex.props(styles.optionRow)}>
          <div {...stylex.props(styles.optionGlyph)}>
            <Cloud {...stylex.props(styles.icon16, styles.iconMuted)} aria-hidden="true" />
          </div>
          <div {...stylex.props(styles.optionText)}>
            <p {...stylex.props(styles.title)}>
              {t('cloudMachines.pairing.cardTitle', 'Lody Machines (Cloud · Beta)')}
            </p>
            <p {...stylex.props(styles.caption)}>
              {t(
                'cloudMachines.pairing.cardDescription',
                'Provision an always-available cloud machine that sleeps automatically when idle.'
              )}
            </p>
          </div>
        </div>
        {cloudMachineProvision.access.activeMachineCount <
        cloudMachineProvision.access.maxMachines ? (
          <div {...stylex.props(styles.cloudFields)}>
            <Input
              size="small"
              value={cloudDisplayName}
              disabled={cloudProvisioning}
              placeholder="Lody Cloud Machine"
              aria-label={t('cloudMachines.pairing.nameLabel', 'Machine name')}
              onChange={(event) => {
                setCloudDisplayName(event.target.value);
                if (cloudProvisionError) setCloudProvisionError(null);
              }}
            />
            <div
              role="group"
              aria-label={t('cloudMachines.pairing.shapeLabel', 'Compute size')}
              {...stylex.props(styles.cloudShapes)}
            >
              {CLOUD_MACHINE_SHAPE_OPTIONS.map((option) => {
                const allowed =
                  cloudMachineProvision.access.allowedShapes.length === 0 ||
                  cloudMachineProvision.access.allowedShapes.includes(option.shape);
                const selected = cloudShape === option.shape;
                return (
                  <Button
                    key={option.shape}
                    type="button"
                    size="small"
                    variant={selected ? 'secondary' : 'ghost'}
                    aria-pressed={selected}
                    disabled={cloudProvisioning || !allowed}
                    onClick={() => setCloudShape(option.shape)}
                  >
                    {formatCloudMachineShapeLabel(option.shape, t)}
                  </Button>
                );
              })}
            </div>
            {cloudProvisionError ? (
              <p {...stylex.props(styles.errorText)}>{cloudProvisionError}</p>
            ) : null}
            <Button
              type="button"
              width="100%"
              disabled={cloudProvisioning}
              onClick={() => void handleProvisionCloudMachine()}
            >
              {cloudProvisioning ? <Spinner size="small" /> : null}
              {t('cloudMachines.pairing.addButton', 'Add Lody Machine')}
            </Button>
          </div>
        ) : (
          <div {...stylex.props(styles.cloudQuotaRow)}>
            <p {...stylex.props(styles.mutedText)}>
              {t('cloudMachines.pairing.limitReached', '{{active}}/{{max}} cloud machine added', {
                active: cloudMachineProvision.access.activeMachineCount,
                max: cloudMachineProvision.access.maxMachines,
              })}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() => {
                onOpenChange(false);
                cloudMachineProvision.onOpenMachineSettings();
              }}
            >
              {t('cloudMachines.pairing.openMachineSettings', 'Settings → Machines')}
            </Button>
          </div>
        )}
      </div>
    ) : null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width="36rem">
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
                {t(
                  'machinePairing.description',
                  'Download the Lody desktop app, or run the command below on the machine you want to connect.'
                )}
              </Dialog.Description>
            </Dialog.Header>

            <div {...stylex.props(styles.stack)}>
              {cloudMachineCardNode}
              {cloudMachineCardNode && status === 'pending' ? (
                <div {...stylex.props(styles.divider)}>
                  <div {...stylex.props(styles.dividerRule)} />
                  {t('common.or', 'or')}
                  <div {...stylex.props(styles.dividerRule)} />
                </div>
              ) : null}
              {creating ? (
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
                  <div {...stylex.props(styles.option)}>
                    <div {...stylex.props(styles.optionRow)}>
                      <div {...stylex.props(styles.optionGlyph)}>
                        <Laptop
                          {...stylex.props(styles.icon16, styles.iconMuted)}
                          aria-hidden="true"
                        />
                      </div>
                      <div {...stylex.props(styles.optionText)}>
                        <p {...stylex.props(styles.title)}>
                          {t('machinePairing.desktopOptionTitle', 'Lody Desktop')}
                        </p>
                        <p {...stylex.props(styles.caption)}>
                          {t(
                            'machinePairing.desktopOptionDescription',
                            'Install the desktop app to connect this machine.'
                          )}
                        </p>
                      </div>
                    </div>
                    <Button
                      width="100%"
                      {...stylex.props(styles.downloadSpacing)}
                      onClick={downloadDesktop}
                    >
                      <Download {...stylex.props(styles.icon16)} aria-hidden="true" />
                      {t('machinePairing.downloadDesktop', 'Download Lody Desktop')}
                    </Button>
                  </div>
                  <div {...stylex.props(styles.divider)}>
                    <div {...stylex.props(styles.dividerRule)} />
                    {t('common.or', 'or')}
                    <div {...stylex.props(styles.dividerRule)} />
                  </div>
                  <div {...stylex.props(styles.option)}>
                    <div {...stylex.props(styles.optionRow)}>
                      <div {...stylex.props(styles.optionGlyph)}>
                        <Terminal
                          {...stylex.props(styles.icon16, styles.iconMuted)}
                          aria-hidden="true"
                        />
                      </div>
                      <div {...stylex.props(styles.optionText)}>
                        <p {...stylex.props(styles.title)}>
                          {t('machinePairing.cliOptionTitle', 'Command line')}
                        </p>
                        <p {...stylex.props(styles.caption)}>
                          {t(
                            'machinePairing.cliOptionDescription',
                            'Run this command on the machine you want to connect.'
                          )}
                        </p>
                      </div>
                    </div>
                    {windowsCommand ? (
                      <div {...stylex.props(installerStyles.platforms)}>
                        <Button
                          type="button"
                          size="small"
                          variant={commandPlatform === 'unix' ? 'secondary' : 'ghost'}
                          aria-pressed={commandPlatform === 'unix'}
                          onClick={() => setCommandPlatform('unix')}
                        >
                          {t('machinePairing.unixShell', 'macOS / Linux')}
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          variant={commandPlatform === 'windows' ? 'secondary' : 'ghost'}
                          aria-pressed={commandPlatform === 'windows'}
                          onClick={() => setCommandPlatform('windows')}
                        >
                          {t('machinePairing.windowsShell', 'Windows (PowerShell)')}
                        </Button>
                      </div>
                    ) : null}
                    <div {...stylex.props(styles.command)}>
                      {/* `font-mono` is the app's own global class, and its rule
                        already names `code`, so the element keeps the mono face
                        without the class. */}
                      <code {...stylex.props(styles.commandText)}>{activeCommand}</code>
                      <Tooltip.Root>
                        <Tooltip.Trigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              icon
                              xstyle={styles.commandCopyOffset}
                              onClick={() => void copyCommand()}
                              aria-label={t('machinePairing.copyCommand', 'Copy command')}
                            >
                              <Copy {...stylex.props(styles.icon16)} aria-hidden="true" />
                            </Button>
                          }
                        />
                        <Tooltip.Content>
                          {t('machinePairing.copyCommand', 'Copy command')}
                        </Tooltip.Content>
                      </Tooltip.Root>
                    </div>
                    <p {...stylex.props(styles.expiry)}>
                      <Clock
                        {...stylex.props(styles.icon14, styles.iconShrink)}
                        aria-hidden="true"
                      />
                      {t(
                        'machinePairing.expiresIn',
                        'This command expires in {{time}} and can only be used to connect one machine.',
                        { time: remainingLabel ?? '30:00' }
                      )}
                    </p>
                  </div>
                </>
              ) : status === 'claimed' ? (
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
              )}
            </div>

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

const installerStyles = stylex.create({
  platforms: { display: 'flex', gap: space[2], marginTop: space[3] },
});

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue, useSetAtom } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, CheckCircle2, Cloud, Copy } from 'lucide-react';
import type { MachineId } from '@lody/shared';
import {
  PlatformContext,
  useCloudAction,
  useCloudMutation,
  usePlatformWorkspaces,
} from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { requestMachinePairingDialogAtom, settingsDialogOpenAtom } from '@/atoms/settings';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useOrganization } from '@/hooks/useOrganization';
import { useStableSession } from '@/hooks/useStableSession';
import {
  useCloudMachineDeveloperAccess,
  useWorkspaceCloudMachines,
} from '@/hooks/use-workspace-cloud-machines';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { writeTextToClipboard } from '@/lib/clipboard';
import {
  formatCloudMachineLastError,
  formatCloudMachineProvisionStage,
  mapCloudMachineOperationError,
  mapCloudMachineRedemptionError,
  resolveCloudMachineQuotaCounts,
  selectWorkspaceCloudMachines,
} from '@/lib/cloud-machines';
import { canManageAllMachines } from '@/lib/machine-deletion';
import { toast } from '@/lib/toast';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

const styles = stylex.create({
  panel: {
    marginInline: themeSpace[4],
    marginBottom: themeSpace[3],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: 'hsl(var(--muted) / 0.3)',
    padding: themeSpace[3],
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2.5],
  },
  panelMobile: {
    marginInline: themeSpace[4],
    marginBottom: themeSpace[3],
  },
  rowBetween: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  workspaceInfo: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1],
    minWidth: 0,
  },
  workspaceName: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  workspaceIdRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    minWidth: 0,
  },
  workspaceIdCode: {
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  inputRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  inputWrap: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '12rem',
    minWidth: 0,
  },
  mutedText: {
    margin: 0,
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  errorText: {
    margin: 0,
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.destructive,
  },
  enabledBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.statusSuccess,
    fontWeight: themeFontWeight.medium,
  },
  provisioningBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.foreground,
    fontWeight: themeFontWeight.medium,
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.destructive,
    fontWeight: themeFontWeight.medium,
  },
  actionGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    flexWrap: 'wrap',
  },
  loadingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  icon14: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
  },
});

export function CloudMachinesBetaPanel({ mobile = false }: { mobile?: boolean }) {
  const platform = useContext(PlatformContext);
  const { t } = useTranslation();

  if (!platform || !platform.capabilities.has('cloudAccount')) {
    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <p {...stylex.props(styles.mutedText)}>
          {t(
            'cloudMachines.beta.cloudRequired',
            'Sign in to a Lody Cloud account to enable Cloud Machines.'
          )}
        </p>
      </div>
    );
  }

  return <CloudMachinesBetaPanelContent mobile={mobile} />;
}

function CloudMachinesBetaPanelContent({ mobile }: { mobile: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { openSettings } = useOpenSettings();
  const setSettingsDialogOpen = useSetAtom(settingsDialogOpenAtom);
  const setRequestMachinePairingDialog = useSetAtom(requestMachinePairingDialogAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const workspacesState = usePlatformWorkspaces();
  const { access, error, retry, isLoading } = useCloudMachineDeveloperAccess({
    enabled: true,
    workspaceId,
  });
  const { machines: cloudMachines } = useWorkspaceCloudMachines();
  const { data: session } = useStableSession();
  const { activeOrganization } = useOrganization();
  const members = useMemo(() => activeOrganization?.members ?? [], [activeOrganization?.members]);
  const currentUserId = session?.user?.id ?? null;
  const canManageCloudMachines = useMemo(
    () => canManageAllMachines(currentUserId, members),
    [currentUserId, members]
  );
  const redeemSignature = useCloudMutation(cloudOperations.cloudMachines.redeemAccessSignature);
  const startProvisionCloudMachine = useCloudAction(cloudOperations.cloudMachines.startProvision);
  const removeCloudMachine = useCloudAction(cloudOperations.cloudMachines.remove);

  const [signature, setSignature] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [machineActionBusy, setMachineActionBusy] = useState<'retry' | 'remove' | null>(null);
  const [machineActionError, setMachineActionError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    []
  );

  const workspaceName =
    (workspacesState.status === 'ready'
      ? workspacesState.workspaces.find((ws) => ws.id === workspaceId)?.name
      : undefined) ??
    workspaceSlug ??
    workspaceId ??
    '';

  const handleCopyWorkspaceId = async () => {
    if (!workspaceId) return;
    const ok = await writeTextToClipboard(workspaceId);
    if (ok) {
      setCopiedId(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedId(false);
      }, 1500);
    } else {
      toast.error(t('cloudMachines.beta.copyWorkspaceIdFailed', 'Could not copy workspace ID'));
    }
  };

  const handleRedeem = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmed = signature.trim();
    if (!workspaceId || !trimmed || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await redeemSignature({ workspaceId, signature: trimmed });
      setSignature('');
    } catch (err) {
      setSubmitError(mapCloudMachineRedemptionError(err, t));
    } finally {
      setSubmitting(false);
    }
  };

  if (!workspaceId) {
    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <p {...stylex.props(styles.mutedText)}>
          {t('cloudMachines.beta.noWorkspace', 'Select a workspace to configure Cloud Machines.')}
        </p>
      </div>
    );
  }

  if (isLoading && !access) {
    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <div {...stylex.props(styles.loadingRow)}>
          <Spinner size="small" />
          <span>{t('cloudMachines.beta.checkingAccess', 'Checking workspace access…')}</span>
        </div>
      </div>
    );
  }

  if (error && !access) {
    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <div {...stylex.props(styles.rowBetween)}>
          <p {...stylex.props(styles.errorText)}>
            {t('cloudMachines.beta.loadAccessFailed', 'Could not load Cloud Machines access.')}
          </p>
          <Button type="button" variant="secondary" size="small" onClick={retry}>
            {t('common.retry', 'Retry')}
          </Button>
        </div>
      </div>
    );
  }

  if (!access) {
    return null;
  }

  if (!access.supported) {
    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <p {...stylex.props(styles.mutedText)}>
          {t(
            'cloudMachines.beta.standardOnly',
            'Cloud Machines are currently supported in standard workspaces only.'
          )}
        </p>
      </div>
    );
  }

  if (access.status === 'active') {
    const selected = selectWorkspaceCloudMachines(cloudMachines);
    const quota = resolveCloudMachineQuotaCounts(access, cloudMachines);
    const provisioningMachine = selected.primaryProvisioning;
    const readyMachine = selected.primaryReady;
    const failedMachine = !provisioningMachine && !readyMachine ? selected.primaryFailed : null;

    if (provisioningMachine) {
      return (
        <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
          <div {...stylex.props(styles.provisioningBanner)}>
            <Spinner size="small" />
            <span>
              {t('cloudMachines.beta.provisioningTitle', 'Creating {{machine}}…', {
                machine: provisioningMachine.displayName,
              })}
            </span>
          </div>
          <p {...stylex.props(styles.mutedText)}>
            {formatCloudMachineProvisionStage(provisioningMachine.provisionStage, t)}
          </p>
          <p {...stylex.props(styles.mutedText)}>
            {t(
              'cloudMachines.provisioning.safeToCloseHint',
              "Usually takes 30–90 seconds. You can close this window and we'll notify you when it's ready."
            )}
          </p>
        </div>
      );
    }

    if (readyMachine) {
      return (
        <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
          <div {...stylex.props(styles.rowBetween)}>
            <div {...stylex.props(styles.enabledBanner)}>
              <CheckCircle2 {...stylex.props(styles.icon14)} aria-hidden="true" />
              <span>
                {t(
                  'cloudMachines.beta.enabledSummary',
                  'Enabled for {{workspace}} · Quota: {{active}}/{{max}}',
                  {
                    workspace: workspaceName,
                    active: quota.readyCount,
                    max: quota.maxMachines,
                  }
                )}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() =>
                openSettings('machines', {
                  machineId: readyMachine.lodyMachineId as MachineId,
                })
              }
            >
              <Cloud {...stylex.props(styles.icon14)} aria-hidden="true" />
              {t('cloudMachines.beta.manageMachines', 'Manage cloud machine')}
            </Button>
          </div>
        </div>
      );
    }

    if (failedMachine) {
      const failureDetail =
        formatCloudMachineLastError(failedMachine.lastError, t) ??
        t(
          'cloudMachines.beta.failedFallback',
          'Cloud machine creation failed. You can retry creating it.'
        );
      const handleRetryCreation = async () => {
        if (!workspaceId || machineActionBusy) return;
        setMachineActionBusy('retry');
        setMachineActionError(null);
        try {
          await startProvisionCloudMachine({
            workspaceId,
            displayName: failedMachine.displayName,
            shape: failedMachine.shape,
          });
        } catch (err) {
          setMachineActionError(
            mapCloudMachineOperationError(
              err,
              t(
                'cloudMachines.pairing.provisionFailed',
                'Could not add Lody Machine. Please try again.'
              ),
              t
            )
          );
        } finally {
          setMachineActionBusy(null);
        }
      };
      const handleRemoveFailed = async () => {
        if (!workspaceId || !canManageCloudMachines || machineActionBusy) return;
        setMachineActionBusy('remove');
        setMachineActionError(null);
        try {
          await removeCloudMachine({
            workspaceId,
            lodyMachineId: failedMachine.lodyMachineId,
          });
        } catch (err) {
          setMachineActionError(
            mapCloudMachineOperationError(
              err,
              t('cloudMachines.compute.removeFailed', 'Could not remove cloud machine.'),
              t
            )
          );
        } finally {
          setMachineActionBusy(null);
        }
      };

      return (
        <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
          <div {...stylex.props(styles.rowBetween)}>
            <div {...stylex.props(styles.errorBanner)}>
              <AlertCircle {...stylex.props(styles.icon14)} aria-hidden="true" />
              <span>{t('cloudMachines.beta.failedTitle', 'Cloud machine creation failed')}</span>
            </div>
            <div {...stylex.props(styles.actionGroup)}>
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={machineActionBusy !== null}
                onClick={() => void handleRetryCreation()}
              >
                {machineActionBusy === 'retry' ? <Spinner size="small" /> : null}
                {t('cloudMachines.retryCreation', 'Retry creation')}
              </Button>
              {canManageCloudMachines ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  tone="destructive"
                  disabled={machineActionBusy !== null}
                  onClick={() => void handleRemoveFailed()}
                >
                  {machineActionBusy === 'remove' ? <Spinner size="small" /> : null}
                  {t('workspace.machines.removeAction', 'Remove')}
                </Button>
              ) : null}
            </div>
          </div>
          <p {...stylex.props(styles.mutedText)}>{failureDetail}</p>
          {machineActionError ? (
            <p {...stylex.props(styles.errorText)}>{machineActionError}</p>
          ) : null}
        </div>
      );
    }

    return (
      <div {...stylex.props(styles.panel, mobile && styles.panelMobile)}>
        <div {...stylex.props(styles.rowBetween)}>
          <div {...stylex.props(styles.enabledBanner)}>
            <CheckCircle2 {...stylex.props(styles.icon14)} aria-hidden="true" />
            <span>
              {t(
                'cloudMachines.beta.enabledSummary',
                'Enabled for {{workspace}} · Quota: {{active}}/{{max}}',
                {
                  workspace: workspaceName,
                  active: quota.readyCount,
                  max: quota.maxMachines,
                }
              )}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="small"
            onClick={() => {
              setRequestMachinePairingDialog({ defaultTab: 'cloud' });
              setSettingsDialogOpen(false);
              if (workspaceSlug) {
                void navigate({
                  to: '/$workspaceName',
                  params: { workspaceName: workspaceSlug },
                });
              }
            }}
          >
            <Cloud {...stylex.props(styles.icon14)} aria-hidden="true" />
            {t('cloudMachines.beta.createMachineAction', 'Create cloud machine')}
          </Button>
        </div>
        <p {...stylex.props(styles.mutedText)}>
          {t(
            'cloudMachines.beta.emptyGuide',
            'No cloud machines created yet. Create one to start running sessions in the cloud.'
          )}
        </p>
      </div>
    );
  }

  return (
    <form
      onSubmit={(event) => void handleRedeem(event)}
      {...stylex.props(styles.panel, mobile && styles.panelMobile)}
    >
      <div {...stylex.props(styles.workspaceInfo)}>
        <span {...stylex.props(styles.workspaceName)}>{workspaceName}</span>
        <div {...stylex.props(styles.workspaceIdRow)}>
          <code {...stylex.props(styles.workspaceIdCode)}>{workspaceId}</code>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={t('cloudMachines.beta.copyWorkspaceId', 'Copy workspace ID')}
            onClick={() => void handleCopyWorkspaceId()}
          >
            {copiedId ? (
              <Check {...stylex.props(styles.icon14)} aria-hidden="true" />
            ) : (
              <Copy {...stylex.props(styles.icon14)} aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      <div {...stylex.props(styles.inputRow)}>
        <div {...stylex.props(styles.inputWrap)}>
          <Input
            type="password"
            size="small"
            value={signature}
            disabled={submitting}
            autoComplete="off"
            placeholder={t('cloudMachines.beta.signaturePlaceholder', 'lody_cm_v1…')}
            aria-label={t('cloudMachines.beta.signatureLabel', 'Access signature')}
            onChange={(event) => {
              setSignature(event.target.value);
              if (submitError) setSubmitError(null);
            }}
          />
        </div>
        <Button type="submit" size="small" disabled={submitting || signature.trim().length === 0}>
          {submitting ? <Spinner size="small" /> : null}
          {t('cloudMachines.beta.verifyAndEnable', 'Verify & Enable')}
        </Button>
      </div>

      {submitError ? <p {...stylex.props(styles.errorText)}>{submitError}</p> : null}
    </form>
  );
}

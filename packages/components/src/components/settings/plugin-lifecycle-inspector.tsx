import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { MachineId } from '@lody/shared';
import { pluginCapabilities } from '@lody/shared/plugins/capabilities';
import type {
  PluginErrorStage,
  PluginLastError,
  PluginLifecyclePhase,
  PluginRecoveryAction,
  PluginRestartBlocker,
} from '@lody/shared/plugins/machine-rpc';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { pluginSafeMode } from '../../plugins/safe-mode';
import { Field, FormMessage } from './form-primitives';
import { MachineSettingsLink } from './machine-settings-link';
import { settingsType as type } from './type.stylex';

export type PluginConfigValue = string | number | boolean;
export type PluginConfigChangeValue = PluginConfigValue | null;
type SetupField = NonNullable<PluginManifest['config']>[string];
type SetupDraft = Record<string, string | boolean>;

export interface PluginInspection {
  manifest: PluginManifest;
  lifecycle: string;
  phase?: PluginLifecyclePhase;
  pid?: number;
  clientDigest?: string;
  registrations: readonly string[];
  pendingWork?: readonly string[];
  lastError?: PluginLastError;
  restartBlocker?: PluginRestartBlocker;
  recoveryActions?: readonly PluginRecoveryAction[];
  diagnostics: readonly string[];
  logs: readonly string[];
  /** Never include machine secrets; configured contains their names only. */
  preferences: Readonly<Record<string, PluginConfigValue>>;
  projectValues?: Readonly<Record<string, Readonly<Record<string, PluginConfigValue>>>>;
  configured: readonly string[];
}

export type InspectorAction = 'inspect' | 'enable' | 'configure' | 'disable' | 'reload';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  title: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    letterSpacing: text.headingTracking,
    fontWeight: type.titleWeight,
    color: colors.label,
  },
  phaseBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[1],
    paddingInline: space[2],
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    backgroundColor: colors.trayBackground,
    color: colors.secondaryLabel,
  },
  phaseRunning: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 12%, ${colors.raisedBackground})`,
    color: colors.success,
  },
  phaseInProgress: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, ${colors.raisedBackground})`,
    color: colors.warning,
  },
  phaseFailed: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, ${colors.raisedBackground})`,
    color: colors.destructive,
  },
  phaseDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: 'currentColor',
    flexShrink: 0,
  },
  metaLine: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  controlsFieldset: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  diagnosticCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[4],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  diagnosticCardInProgress: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 6%, ${colors.raisedBackground})`,
    boxShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.warning} 38%, transparent), ${shadow.card}`,
  },
  diagnosticCardFailed: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 6%, ${colors.raisedBackground})`,
    boxShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.destructive} 40%, transparent), ${shadow.card}`,
  },
  setupCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[4],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  setupCardTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: type.headingWeight,
    color: colors.label,
  },
  factsList: {
    margin: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  factRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  factTerm: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: type.headingWeight,
    color: colors.secondaryLabel,
  },
  factDetail: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  factHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  workTags: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1],
  },
  workTag: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
  },
  recoveryList: {
    margin: 0,
    paddingInlineStart: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  alertText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  detailsGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  summaryLine: {
    cursor: 'pointer',
    paddingBlock: space[1.5],
    paddingInline: space[2],
    marginInline: `calc(-1 * ${space[2]})`,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  logWell: {
    margin: 0,
    marginTop: space[1.5],
    padding: space[3],
    maxHeight: '220px',
    overflow: 'auto',
    overscrollBehavior: 'contain',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    outline: 'none',
    boxShadow: {
      default: shadow.inset,
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}, ${shadow.inset}`,
    },
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  setupForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  setupActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  setupInput: { width: '100%' },
  secretRowControls: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  secretInputWrap: {
    flexGrow: 1,
    minWidth: '180px',
  },
});

export function resolvePluginPhase(p: PluginInspection): PluginLifecyclePhase {
  if (p.phase) return p.phase;
  switch (p.lifecycle) {
    case 'Disabled':
      return 'disabled';
    case 'PendingConfiguration':
      return 'pending_configuration';
    case 'Starting':
      return 'starting';
    case 'Running':
      return 'running';
    case 'Stopping':
      return (p.pendingWork?.length ?? 0) > 0 ? 'draining' : 'closing';
    default:
      return 'faulted';
  }
}

export function isPluginTransitionPhase(phase: PluginLifecyclePhase | undefined): boolean {
  return (
    phase === 'starting' ||
    phase === 'draining' ||
    phase === 'closing' ||
    phase === 'pending_configuration'
  );
}

export function isPluginFailedPhase(phase: PluginLifecyclePhase | undefined): boolean {
  return phase === 'start_failed' || phase === 'cleanup_failed' || phase === 'faulted';
}

export function PluginPhaseBadge({
  phase,
  pid,
}: {
  phase: PluginLifecyclePhase;
  pid?: number;
}) {
  const { t } = useTranslation();
  const isInProgressPhase = isPluginTransitionPhase(phase);
  const isFailedPhase = isPluginFailedPhase(phase);
  const phaseText = (() => {
    switch (phase) {
      case 'disabled':
        return t('settings.plugins.phase.disabled');
      case 'pending_configuration':
        return t('settings.plugins.phase.pendingConfiguration');
      case 'starting':
        return t('settings.plugins.phase.starting');
      case 'running':
        return t('settings.plugins.phase.running');
      case 'draining':
        return t('settings.plugins.phase.draining');
      case 'closing':
        return t('settings.plugins.phase.closing');
      case 'start_failed':
        return t('settings.plugins.phase.startFailed');
      case 'cleanup_failed':
        return t('settings.plugins.phase.cleanupFailed');
      case 'faulted':
        return t('settings.plugins.phase.faulted');
    }
  })();

  return (
    <span
      role="status"
      {...stylex.props(
        styles.phaseBadge,
        phase === 'running' && styles.phaseRunning,
        isInProgressPhase && styles.phaseInProgress,
        isFailedPhase && styles.phaseFailed
      )}
    >
      <span aria-hidden="true" {...stylex.props(styles.phaseDot)} />
      {phaseText}
      {pid !== undefined && ` · PID ${pid}`}
    </span>
  );
}

export function PluginInspector({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  hideHeader = false,
  initialForm,
  machineId,
  machineName,
  machineVisible,
  perform,
  setSecret,
}: {
  inspection: PluginInspection;
  projects?: readonly { id: string; name: string }[];
  canControl: boolean;
  clientConfig?: boolean;
  hideHeader?: boolean;
  initialForm?: 'enable' | 'configure';
  machineId?: MachineId;
  machineName?: string;
  machineVisible?: boolean;
  perform: (
    action: InspectorAction,
    changes?: Record<string, PluginConfigChangeValue>,
    projectId?: string
  ) => Promise<void>;
  setSecret?: (fieldKey: string, value: string) => Promise<void>;
}) {
  return (
    <Inspection
      key={JSON.stringify([p.manifest.id, p.clientDigest, initialForm ?? ''])}
      projects={projects}
      inspection={p}
      clientConfig={clientConfig}
      canControl={canControl}
      hideHeader={hideHeader}
      initialForm={initialForm}
      machineId={machineId}
      machineName={machineName}
      machineVisible={machineVisible}
      perform={perform}
      setSecret={setSecret}
    />
  );
}

function Inspection({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  hideHeader = false,
  initialForm,
  machineId,
  machineName,
  machineVisible,
  perform,
  setSecret,
}: Parameters<typeof PluginInspector>[0]) {
  const { t } = useTranslation();
  const [form, setForm] = useState<'enable' | 'configure' | undefined>(initialForm);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [failedDraft, setFailedDraft] = useState<SetupDraft>();
  const runForm = useConfirmedForm();

  const phase = resolvePluginPhase(p);
  const pendingWork = p.pendingWork ?? [];
  const lastError = p.lastError;
  const restartBlocker = p.restartBlocker;
  const recoveryActions = p.recoveryActions ?? [];

  const isInProgressPhase = isPluginTransitionPhase(phase);
  const isFailedPhase = isPluginFailedPhase(phase);

  const activeProject = form === 'configure' ? projectId : '';
  const preferences = activeProject ? (p.projectValues?.[activeProject] ?? {}) : p.preferences;
  const configured = activeProject ? Object.keys(preferences) : p.configured;
  const fields = Object.entries(p.manifest.config ?? {}).filter(
    ([, f]) =>
      (canControl || (clientConfig && f.scope === 'client') || f.scope === 'project') &&
      (f.scope === 'project') === Boolean(activeProject)
  );
  const shown = fields.filter(
    ([k, f]) =>
      form !== 'enable' ||
      p.manifest.onboarding?.fields.includes(k) ||
      (f.required && !configured.includes(k))
  );

  async function run(
    action: InspectorAction,
    changes?: Record<string, PluginConfigChangeValue>
  ) {
    setBusy(true);
    setError('');
    try {
      await perform(
        action,
        changes,
        action === 'configure' ? activeProject || undefined : undefined
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t('settings.plugins.failed'));
    } finally {
      setBusy(false);
    }
  }

  const closeForm = () => {
    setForm(undefined);
    setFailedDraft(undefined);
    setError('');
  };

  function submitForm(
    payload: {
      nonSecretChanges: Record<string, PluginConfigChangeValue>;
      secretChanges: Record<string, string>;
    },
    draft: SetupDraft
  ) {
    if (!form) return;
    const submitted = { form, projectId };
    const savedSecrets = new Set<string>();
    setForm(undefined);
    setFailedDraft(undefined);
    setBusy(true);
    setError('');
    void runForm(
      async () => {
        try {
          if (submitted.form === 'enable') {
            for (const [key, secretValue] of Object.entries(payload.secretChanges)) {
              if (!setSecret) throw Error(t('settings.plugins.failed'));
              await setSecret(key, secretValue);
              savedSecrets.add(key);
            }
          }
          await perform(
            submitted.form,
            payload.nonSecretChanges,
            submitted.form === 'configure' ? submitted.projectId || undefined : undefined
          );
        } finally {
          setBusy(false);
        }
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: p.manifest.title }),
        reopen: (message) => {
          const nextDraft = { ...draft };
          for (const key of savedSecrets) {
            delete nextDraft[key];
          }
          setProjectId(submitted.projectId);
          setFailedDraft(nextDraft);
          setError(message);
          setForm(submitted.form);
        },
      }
    );
  }

  const phaseText = (() => {
    switch (phase) {
      case 'disabled':
        return t('settings.plugins.phase.disabled');
      case 'pending_configuration':
        return t('settings.plugins.phase.pendingConfiguration');
      case 'starting':
        return t('settings.plugins.phase.starting');
      case 'running':
        return t('settings.plugins.phase.running');
      case 'draining':
        return t('settings.plugins.phase.draining');
      case 'closing':
        return t('settings.plugins.phase.closing');
      case 'start_failed':
        return t('settings.plugins.phase.startFailed');
      case 'cleanup_failed':
        return t('settings.plugins.phase.cleanupFailed');
      case 'faulted':
        return t('settings.plugins.phase.faulted');
    }
  })();

  const errorStageLabel = (stage: PluginErrorStage) => {
    switch (stage) {
      case 'configuration':
        return t('settings.plugins.errorStage.configuration');
      case 'workflow':
        return t('settings.plugins.errorStage.workflow');
      case 'start':
        return t('settings.plugins.errorStage.start');
      case 'service':
        return t('settings.plugins.errorStage.service');
      case 'event':
        return t('settings.plugins.errorStage.event');
      case 'invoke':
        return t('settings.plugins.errorStage.invoke');
      case 'cleanup':
        return t('settings.plugins.errorStage.cleanup');
      case 'catalog':
        return t('settings.plugins.errorStage.catalog');
    }
  };

  const blockerText = (() => {
    if (!restartBlocker) return null;
    switch (restartBlocker.code) {
      case 'missing_configuration': {
        const names = (restartBlocker.missingFields ?? []).map(
          (k) => p.manifest.config?.[k]?.label ?? k
        );
        return names.length > 0
          ? t('settings.plugins.blocker.missingConfiguration', { fields: names.join(', ') })
          : t('settings.plugins.blocker.missingConfigurationGeneric');
      }
      case 'pending_work':
        return t('settings.plugins.blocker.pendingWork', {
          work: pendingWork.join(', ') || 'callbacks',
        });
      case 'closing':
        return t('settings.plugins.blocker.closing', {
          work: pendingWork.join(', ') || 'cleanup',
        });
      case 'cleanup_failed':
        return t('settings.plugins.blocker.cleanupFailed');
      case 'retired_cleanup_failed':
        return t('settings.plugins.blocker.retiredCleanupFailed');
    }
  })();

  const recoveryText = (action: PluginRecoveryAction) => {
    const isCleanupRetry = restartBlocker?.code === 'cleanup_failed';
    switch (action) {
      case 'configure':
        return t('settings.plugins.recovery.configure');
      case 'enable':
        return isCleanupRetry
          ? t('settings.plugins.recovery.reloadRetryCleanup')
          : t('settings.plugins.recovery.enable');
      case 'reload':
        return isCleanupRetry
          ? t('settings.plugins.recovery.reloadRetryCleanup')
          : t('settings.plugins.recovery.reload');
      case 'disable':
        return isCleanupRetry
          ? t('settings.plugins.recovery.disableRetryCleanup')
          : t('settings.plugins.recovery.disable');
      case 'wait_pending_work':
        return t('settings.plugins.recovery.waitPendingWork');
      case 'wait_cleanup':
        return t('settings.plugins.recovery.waitCleanup');
      case 'restart_daemon':
        return t('settings.plugins.recovery.restartDaemon');
    }
  };

  const startOrReloadBlocked =
    restartBlocker?.code === 'pending_work' ||
    restartBlocker?.code === 'closing' ||
    restartBlocker?.code === 'retired_cleanup_failed';
  const disableBlocked = restartBlocker?.code === 'retired_cleanup_failed';
  const retryableCleanupFailure = restartBlocker?.code === 'cleanup_failed';
  const showRefreshStatus = phase === 'starting' || phase === 'draining' || phase === 'closing';
  const showDiagnosticCard =
    pendingWork.length > 0 ||
    Boolean(lastError) ||
    Boolean(restartBlocker) ||
    recoveryActions.length > 0 ||
    isFailedPhase ||
    phase === 'draining' ||
    phase === 'closing';

  const showSetupForm = Boolean((canControl || clientConfig || !!projects?.length) && form);

  return (
    <section
      aria-label={t('settings.plugins.inspector')}
      data-phase={phase}
      data-restart-blocker={restartBlocker?.code}
      {...stylex.props(styles.root)}
    >
      {!hideHeader ? (
        <>
          <div {...stylex.props(styles.header)}>
            <h2 {...stylex.props(styles.title)}>{p.manifest.title}</h2>
            <PluginPhaseBadge phase={phase} pid={p.pid} />
          </div>
          <p {...stylex.props(styles.metaLine)}>
            {t('settings.plugins.caps')}{' '}
            {pluginCapabilities(p.manifest)
              .map((cap) => {
                const label = (
                  {
                    client: 'client',
                    machine: 'machine',
                    mcpServers: 'mcp',
                    acpProviders: 'acp',
                    secrets: 'secrets',
                  } as Record<string, string>
                )[cap];
                return label ? t(`settings.plugins.${label}`) : cap;
              })
              .join(', ') || t('settings.plugins.declarative')}
          </p>
        </>
      ) : null}

      {showDiagnosticCard && (
        <div
          data-text-selectable=""
          {...stylex.props(
            styles.diagnosticCard,
            isInProgressPhase && !isFailedPhase && styles.diagnosticCardInProgress,
            isFailedPhase && styles.diagnosticCardFailed
          )}
        >
          <dl {...stylex.props(styles.factsList)}>
            <div {...stylex.props(styles.factRow)}>
              <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.phaseLabel')}</dt>
              <dd {...stylex.props(styles.factDetail)}>{phaseText}</dd>
            </div>

            {pendingWork.length > 0 && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.pendingWorkLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  <div {...stylex.props(styles.workTags)}>
                    {pendingWork.map((item) => (
                      <code key={item} {...stylex.props(styles.workTag)}>
                        {item}
                      </code>
                    ))}
                  </div>
                  {(phase === 'draining' || phase === 'closing' || phase === 'faulted') && (
                    <p {...stylex.props(styles.factHint)}>
                      {t('settings.plugins.pendingWorkNote')}
                    </p>
                  )}
                </dd>
              </div>
            )}

            {blockerText && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>
                  {t('settings.plugins.restartBlockerLabel')}
                </dt>
                <dd {...stylex.props(styles.factDetail)}>{blockerText}</dd>
              </div>
            )}

            {lastError && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.lastErrorLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  {errorStageLabel(lastError.stage)}: {lastError.message}
                  {lastError.code ? ` (${lastError.code})` : ''}
                </dd>
              </div>
            )}

            {recoveryActions.length > 0 && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.recoveryLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  <ul {...stylex.props(styles.recoveryList)}>
                    {recoveryActions.map((action) => (
                      <li key={action}>{recoveryText(action)}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}

      <fieldset disabled={busy || pluginSafeMode()} {...stylex.props(styles.controlsFieldset)}>
        {canControl ? (
          <>
            {phase === 'pending_configuration' ? (
              <Button
                size="small"
                variant="primary"
                disabled={startOrReloadBlocked}
                onClick={() => setForm('enable')}
              >
                {t('settings.plugins.completeSetup', 'Complete setup')}
              </Button>
            ) : (
              <Button
                size="small"
                variant="secondary"
                disabled={startOrReloadBlocked || phase === 'running' || phase === 'starting'}
                onClick={() =>
                  p.manifest.onboarding ||
                  fields.some(([k, f]) => f.required && !configured.includes(k))
                    ? setForm('enable')
                    : void run('enable')
                }
              >
                {t('settings.plugins.enable')}
              </Button>
            )}
            <Button size="small" variant="secondary" onClick={() => setForm('configure')}>
              {t('settings.plugins.configure')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={startOrReloadBlocked}
              onClick={() => void run('reload')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupReload')
                : t('settings.plugins.reload')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={disableBlocked || phase === 'disabled'}
              onClick={() => void run('disable')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupDisable')
                : t('settings.plugins.disable')}
            </Button>
            {showRefreshStatus && (
              <Button size="small" variant="secondary" onClick={() => void run('inspect')}>
                {t('settings.plugins.refresh')}
              </Button>
            )}
          </>
        ) : (
          <>
            <p {...stylex.props(styles.metaLine)}>{t('settings.plugins.localControl')}</p>
            {machineVisible && machineId ? (
              <MachineSettingsLink
                machineId={machineId}
                machineName={machineName ?? machineId}
                size="small"
              />
            ) : null}
            <dl {...stylex.props(styles.factsList)}>
              {fields.flatMap(([key, field]) =>
                field.type === 'secret' || field.scope === 'machine'
                  ? []
                  : [
                      <div key={key} {...stylex.props(styles.factRow)}>
                        <dt {...stylex.props(styles.factTerm)}>{field.label}</dt>
                        <dd {...stylex.props(styles.factDetail)}>
                          {String(p.preferences[key] ?? field.default ?? '—')}
                        </dd>
                      </div>,
                    ]
              )}
            </dl>
          </>
        )}
        {!canControl && ((clientConfig && fields.length > 0) || !!projects?.length) && (
          <Button variant="secondary" onClick={() => setForm('configure')}>
            {t('settings.plugins.configure')}
          </Button>
        )}
      </fieldset>

      {showSetupForm && form ? (
        <div {...stylex.props(styles.setupCard)}>
          <PluginSetupForm
            key={JSON.stringify([form, activeProject])}
            mode={form}
            title={
              form === 'enable'
                ? (p.manifest.onboarding?.title ?? t('settings.plugins.setup'))
                : t('settings.plugins.configuration')
            }
            summary={form === 'enable' ? p.manifest.onboarding?.summary : undefined}
            submitLabel={
              form === 'enable' ? t('settings.plugins.saveEnable') : t('settings.plugins.save')
            }
            shown={shown}
            preferences={preferences}
            configured={configured}
            projects={
              form === 'configure' &&
              projects?.length &&
              Object.values(p.manifest.config ?? {}).some((f) => f.scope === 'project')
                ? projects
                : undefined
            }
            activeProject={activeProject}
            projectFallbackLabel={p.manifest.title}
            onChooseProject={setProjectId}
            busy={busy}
            disabled={pluginSafeMode()}
            error={error}
            initialDraft={failedDraft}
            setSecret={setSecret}
            onSubmit={submitForm}
            onCancel={closeForm}
          />
        </div>
      ) : null}

      {error && !form && (
        <p role="alert" data-text-selectable="" {...stylex.props(styles.alertText)}>
          {error}
        </p>
      )}
      <div {...stylex.props(styles.detailsGroup)}>
        {(
          [
            [t('settings.plugins.registrations'), p.registrations],
            [t('settings.plugins.diagnostics'), p.diagnostics],
            [t('settings.plugins.logs'), p.logs.slice(-500)],
          ] as const
        ).map(([title, lines]) => (
          <details key={title}>
            <summary {...stylex.props(styles.summaryLine)}>
              {lines.length > 0 ? `${title} (${lines.length})` : title}
            </summary>
            <pre
              tabIndex={0}
              role="region"
              aria-label={title}
              data-text-selectable=""
              {...stylex.props(styles.logWell)}
            >
              {lines.length > 0 ? lines.join('\n') : t('settings.plugins.emptySection')}
            </pre>
          </details>
        ))}
      </div>
    </section>
  );
}

/**
 * Inline setup & configuration card inside `PluginInspector`.
 *
 * - In `enable` mode, secret inputs are written via `setSecret(key, value)` first
 *   and never sent inside `perform('enable', nonSecretChanges)`.
 * - In `configure` mode, secret fields render dedicated `setSecret(key, value)`
 *   controls and never flow through `perform('configure', changes)`.
 */
function PluginSetupForm({
  mode,
  title,
  summary,
  submitLabel,
  shown,
  preferences,
  configured,
  projects,
  activeProject,
  projectFallbackLabel,
  onChooseProject,
  busy,
  disabled,
  error,
  initialDraft,
  setSecret,
  onSubmit,
  onCancel,
}: {
  mode: 'enable' | 'configure';
  title: ReactNode;
  summary?: string;
  submitLabel: string;
  shown: readonly (readonly [string, SetupField])[];
  preferences: Readonly<Record<string, PluginConfigValue>>;
  configured: readonly string[];
  projects?: readonly { id: string; name: string }[];
  activeProject: string;
  projectFallbackLabel: string;
  onChooseProject: (projectId: string) => void;
  busy: boolean;
  disabled: boolean;
  error: string;
  initialDraft?: SetupDraft;
  setSecret?: (fieldKey: string, value: string) => Promise<void>;
  onSubmit: (
    payload: {
      nonSecretChanges: Record<string, PluginConfigChangeValue>;
      secretChanges: Record<string, string>;
    },
    draft: SetupDraft
  ) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<SetupDraft>(initialDraft ?? {});
  const [validationError, setValidationError] = useState('');
  const [secretBusyKey, setSecretBusyKey] = useState<string | null>(null);
  const [localSavedSecrets, setLocalSavedSecrets] = useState<Record<string, boolean>>({});
  const locked = busy || disabled || secretBusyKey !== null;

  const edit = (key: string, value: string | boolean) => {
    setValidationError('');
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const projectItems = [
    { value: '', label: projectFallbackLabel },
    ...(projects ?? []).map((project) => ({ value: project.id, label: project.name })),
  ];

  const configureSecrets =
    mode === 'configure' && !activeProject
      ? shown.filter(([, field]) => field.type === 'secret')
      : [];
  const formFields =
    mode === 'configure'
      ? shown.filter(([, field]) => field.type !== 'secret')
      : shown;

  const saveSingleSecret = (key: string, field: SetupField, value: string) => {
    if (!setSecret || locked) return;
    setSecretBusyKey(key);
    setValidationError('');
    void runConfirmedAction(
      t,
      async () => {
        await setSecret(key, value);
        setLocalSavedSecrets((prev) => ({ ...prev, [key]: value !== '' }));
        setDraft((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: field.label }),
        offerRetry: false,
      }
    ).finally(() => setSecretBusyKey((current) => (current === key ? null : current)));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nonSecretChanges: Record<string, PluginConfigChangeValue> = {};
    const secretChanges: Record<string, string> = {};

    for (const [key, field] of formFields) {
      const edited = draft[key];
      const isConfigured = localSavedSecrets[key] ?? configured.includes(key);

      if (field.type === 'secret') {
        if (isConfigured && edited === undefined) continue;
        const secretText = typeof edited === 'string' ? edited : '';
        if (secretText === '') {
          if (isConfigured && field.required) continue;
          if (field.required) {
            setValidationError(
              t('settings.plugins.blocker.missingConfiguration', { fields: field.label })
            );
            return;
          }
          if (isConfigured) {
            secretChanges[key] = '';
          }
          continue;
        }
        secretChanges[key] = secretText;
        continue;
      }

      if (isConfigured && edited === undefined) continue;
      if (edited === '') {
        if (field.required) {
          setValidationError(
            t('settings.plugins.blocker.missingConfiguration', { fields: field.label })
          );
          return;
        }
        nonSecretChanges[key] = null;
        continue;
      }
      const value = edited ?? preferences[key] ?? ('default' in field ? field.default : undefined);
      if (field.type === 'boolean') {
        nonSecretChanges[key] = value === true;
      } else if (value === undefined || value === null || value === '') {
        if (field.required) {
          setValidationError(
            t('settings.plugins.blocker.missingConfiguration', { fields: field.label })
          );
          return;
        }
      } else if (field.type === 'number') {
        const num = Number(value);
        if (
          !Number.isFinite(num) ||
          (field.min !== undefined && num < field.min) ||
          (field.max !== undefined && num > field.max)
        ) {
          setValidationError(t('settings.plugins.recovery.configure'));
          return;
        }
        nonSecretChanges[key] = num;
      } else {
        nonSecretChanges[key] = String(value);
      }
    }

    setValidationError('');
    onSubmit({ nonSecretChanges, secretChanges }, draft);
  };

  const showPrimarySubmit = mode === 'enable' || formFields.length > 0;

  return (
    <form {...stylex.props(styles.setupForm)} onSubmit={submit}>
      <h3 {...stylex.props(styles.setupCardTitle)}>{title}</h3>
      {summary ? <p {...stylex.props(styles.metaLine)}>{summary}</p> : null}
      {projects ? (
        <Select.Root
          items={projectItems}
          value={activeProject}
          disabled={locked}
          onValueChange={(next) => onChooseProject(next ?? '')}
        >
          <Select.Trigger aria-label={t('settings.plugins.configuration')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {projectItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      ) : null}

      {configureSecrets.map(([key, field]) => {
        const id = `plugin-setup-${key}`;
        const secretValue = typeof draft[key] === 'string' ? (draft[key] as string) : '';
        const isSecretConfigured = localSavedSecrets[key] ?? configured.includes(key);
        return (
          <Field
            key={key}
            label={field.label}
            info={
              isSecretConfigured ? (
                <Badge tone="neutral">{t('common.saved', 'Saved')}</Badge>
              ) : undefined
            }
            htmlFor={id}
            hint={field.description}
          >
            <div {...stylex.props(styles.secretRowControls)}>
              <div {...stylex.props(styles.secretInputWrap)}>
                <Input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  value={secretValue}
                  disabled={locked || !setSecret}
                  placeholder={'placeholder' in field ? field.placeholder : undefined}
                  xstyle={styles.setupInput}
                  onChange={(event) => edit(key, event.currentTarget.value)}
                />
              </div>
              <Button
                type="button"
                size="small"
                variant="secondary"
                disabled={locked || !setSecret || secretValue === ''}
                onClick={() => saveSingleSecret(key, field, secretValue)}
              >
                {t('common.save', 'Save')}
              </Button>
              {!field.required && isSecretConfigured ? (
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  disabled={locked || !setSecret}
                  onClick={() => saveSingleSecret(key, field, '')}
                >
                  {t('common.clear', 'Clear')}
                </Button>
              ) : null}
            </div>
          </Field>
        );
      })}

      {formFields.map(([key, field]) => {
        const id = `plugin-setup-${key}`;
        const value =
          field.type === 'secret'
            ? (draft[key] ?? '')
            : (draft[key] ?? preferences[key] ?? ('default' in field ? field.default : undefined));
        return (
          <Field key={key} label={field.label} htmlFor={id} hint={field.description}>
            {field.type === 'boolean' ? (
              <Switch
                id={id}
                checked={value === true}
                disabled={locked}
                onCheckedChange={(checked) => edit(key, checked)}
              />
            ) : field.type === 'select' ? (
              <Select.Root
                items={field.options.map((option) => ({
                  value: option.value,
                  label: option.label,
                }))}
                value={typeof value === 'string' && value !== '' ? value : null}
                disabled={locked}
                onValueChange={(next) => edit(key, next ?? '')}
              >
                <Select.Trigger id={id}>
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  {field.options.map((option) => (
                    <Select.Item key={option.value} value={option.value}>
                      {option.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            ) : (
              <Input
                id={id}
                type={
                  field.type === 'number' ? 'number' : field.type === 'secret' ? 'password' : 'text'
                }
                autoComplete={field.type === 'secret' ? 'new-password' : undefined}
                value={String(value ?? '')}
                disabled={locked}
                xstyle={styles.setupInput}
                {...(field.type === 'number'
                  ? { min: field.min, max: field.max, step: field.step ?? 'any' }
                  : { placeholder: field.placeholder })}
                onChange={(event) => edit(key, event.currentTarget.value)}
              />
            )}
          </Field>
        );
      })}
      {validationError || error ? (
        <FormMessage tone="error">{validationError || error}</FormMessage>
      ) : null}
      <div {...stylex.props(styles.setupActions)}>
        {showPrimarySubmit ? (
          <Button variant="secondary" type="submit" disabled={locked}>
            {submitLabel}
          </Button>
        ) : null}
        <Button variant="secondary" type="button" disabled={busy} onClick={onCancel}>
          {t('settings.plugins.cancel')}
        </Button>
      </div>
    </form>
  );
}

export function MachinePluginInspectorSection({
  activeInspection,
  machineId,
  machineName,
  machineVisible,
  initialForm,
  canControlMachine,
  performMachine,
  saveSecret,
}: {
  activeInspection: PluginInspection;
  machineId: string;
  machineName?: string;
  machineVisible: boolean;
  initialForm?: 'enable' | 'configure';
  canControlMachine: boolean;
  performMachine: (
    action: InspectorAction,
    changes?: Record<string, PluginConfigChangeValue>,
    projectId?: string
  ) => Promise<void>;
  saveSecret?: (fieldKey: string, value: string) => Promise<void>;
}) {
  const { projects } = useVisibleLocalProjects();
  const machineProjects = useMemo(
    () =>
      [...projects.values()]
        .filter((project) => project.machineId === machineId)
        .map(({ project }) => ({ id: project.id, name: project.name })),
    [machineId, projects]
  );
  return (
    <PluginInspector
      hideHeader
      initialForm={initialForm}
      inspection={activeInspection}
      projects={machineProjects}
      canControl={canControlMachine}
      machineId={machineId as MachineId}
      machineName={machineName}
      machineVisible={machineVisible}
      perform={performMachine}
      setSecret={saveSecret}
    />
  );
}

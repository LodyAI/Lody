import { useTranslation } from 'react-i18next';
import { useState, useRef, useSyncExternalStore, type FormEvent } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '@/ui/dialog';
import { pluginCapabilities } from '@lody/shared/plugins/capabilities';
import type {
  DeclaredWorkflowGrant,
  PluginErrorStage,
  PluginLastError,
  PluginLifecyclePhase,
  PluginRecoveryAction,
  PluginRestartBlocker,
} from '@lody/shared/plugins/machine-rpc';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import type { MachineId, WorkspaceId } from '@lody/shared';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import {
  activatePluginTheme,
  deactivatePluginTheme,
  isPluginThemeActive,
  subscribePluginPalette,
} from '../../plugins/appearance';
import { clientDiagnostics } from '../../plugins/client-diagnostics';
import {
  useWorkspaceClientPlugins,
  type ClientCatalogInstallation,
} from '../../plugins/client-host-provider';
import { pluginSafeMode } from '../../plugins/safe-mode';
import {
  installationSettingsSlots,
  PluginInstallationSettings,
} from '../../plugins/shell-surfaces';
import { settingsSurface as surface } from './surface';
import { settingsType as type } from './type.stylex';
import { CompactRow, CompactSection } from './compact-layout';
import { SettingsPageLead } from './settings-page-header';
import { Switch } from '@lody/ui/switch';
import { WorkflowSharingSetting } from './workflow-sharing-setting';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useOpenSettings } from '@/hooks/use-open-settings';

type Value = string | number | boolean;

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
  preferences: Readonly<Record<string, Value>>;
  projectValues?: Readonly<Record<string, Readonly<Record<string, Value>>>>;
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
    lineHeight: type.leading,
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
    padding: space[3],
    borderRadius: radius.medium,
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
    lineHeight: type.leading,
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
    lineHeight: type.leading,
    color: colors.destructive,
  },
  detailsGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  summaryLine: {
    cursor: 'pointer',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    color: colors.secondaryLabel,
  },
  logWell: {
    margin: 0,
    marginTop: space[1],
    padding: space[2],
    maxHeight: '220px',
    overflow: 'auto',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  dialogForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  dialogActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  /** The workflow grant form, one block of its section card. */
  approvalBlock: {
    margin: 0,
    borderWidth: 0,
    paddingInline: space[4],
    paddingBlock: space[3],
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  approvalTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: type.leading,
    fontWeight: type.headingWeight,
    color: colors.label,
  },
  approvalMeta: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  approvalGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  approvalField: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  approvalLabel: {
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  approvalActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
});

function resolvePhase(p: PluginInspection): PluginLifecyclePhase {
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

export function PluginInspector({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  machineId,
  machineName,
  machineVisible,
  perform,
}: {
  inspection: PluginInspection;
  projects?: readonly { id: string; name: string }[];
  canControl: boolean;
  clientConfig?: boolean;
  machineId?: MachineId;
  machineName?: string;
  machineVisible?: boolean;
  perform: (
    action: InspectorAction,
    changes?: Record<string, Value>,
    projectId?: string
  ) => Promise<void>;
}) {
  return (
    <Inspection
      key={JSON.stringify([p.manifest.id, p.clientDigest])}
      projects={projects}
      inspection={p}
      clientConfig={clientConfig}
      canControl={canControl}
      machineId={machineId}
      machineName={machineName}
      machineVisible={machineVisible}
      perform={perform}
    />
  );
}

function Inspection({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  machineId,
  machineName,
  machineVisible,
  perform,
}: Parameters<typeof PluginInspector>[0]) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const dirty = useRef(new Set<string>());
  const [form, setForm] = useState<'enable' | 'configure'>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState('');

  const phase = resolvePhase(p);
  const pendingWork = p.pendingWork ?? [];
  const lastError = p.lastError;
  const restartBlocker = p.restartBlocker;
  const recoveryActions = p.recoveryActions ?? [];

  const isInProgressPhase =
    phase === 'starting' ||
    phase === 'draining' ||
    phase === 'closing' ||
    phase === 'pending_configuration';
  const isFailedPhase =
    phase === 'start_failed' || phase === 'cleanup_failed' || phase === 'faulted';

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

  async function run(action: InspectorAction, changes?: Record<string, Value>) {
    setBusy(true);
    setError('');
    try {
      await perform(
        action,
        changes,
        action === 'configure' ? activeProject || undefined : undefined
      );
      setForm(undefined);
      dirty.current.clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('settings.plugins.failed'));
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!form) return;
    const data = new FormData(e.currentTarget);
    const changes: Record<string, Value> = Object.create(null);
    for (const [k, f] of shown) {
      if (configured.includes(k) && !dirty.current.has(k)) continue;
      const v = data.get(k);
      if (f.type === 'boolean') changes[k] = v === 'on';
      else if (typeof v === 'string' && v !== '') changes[k] = f.type === 'number' ? Number(v) : v;
    }
    void run(form, changes);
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

  return (
    <section
      aria-label={t('settings.plugins.inspector')}
      data-phase={phase}
      data-restart-blocker={restartBlocker?.code}
      {...stylex.props(styles.root)}
    >
      <div {...stylex.props(styles.header)}>
        <h2 {...stylex.props(styles.title)}>{p.manifest.title}</h2>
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
          {p.pid !== undefined && ` · PID ${p.pid}`}
        </span>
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
            <Button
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
            <Button variant="secondary" onClick={() => setForm('configure')}>
              {t('settings.plugins.configure')}
            </Button>
            <Button
              variant="secondary"
              disabled={startOrReloadBlocked}
              onClick={() => void run('reload')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupReload')
                : t('settings.plugins.reload')}
            </Button>
            <Button
              variant="secondary"
              disabled={disableBlocked || phase === 'disabled'}
              onClick={() => void run('disable')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupDisable')
                : t('settings.plugins.disable')}
            </Button>
            {showRefreshStatus && (
              <Button variant="secondary" onClick={() => void run('inspect')}>
                {t('settings.plugins.refresh')}
              </Button>
            )}
          </>
        ) : (
          <>
            <p {...stylex.props(styles.metaLine)}>{t('settings.plugins.localControl')}</p>
            {machineVisible && machineId ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => openSettings('machines', { machineId })}
              >
                {t('settings.plugins.openMachineSettings', 'Open {{machine}} settings', {
                  machine: machineName ?? machineId,
                })}
              </Button>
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
        {(canControl || clientConfig || !!projects?.length) && form && (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open && !busy) {
                dirty.current.clear();
                setForm(undefined);
              }
            }}
          >
            <Dialog.Content>
              <form
                key={JSON.stringify([form, activeProject])}
                {...stylex.props(styles.dialogForm)}
                onChange={(e) => {
                  const target = e.target;
                  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement)
                    dirty.current.add(target.name);
                }}
                onSubmit={submit}
              >
                <Dialog.Title>
                  {form === 'enable'
                    ? (p.manifest.onboarding?.title ?? t('settings.plugins.setup'))
                    : t('settings.plugins.configuration')}
                </Dialog.Title>
                {form === 'enable' && p.manifest.onboarding?.summary && (
                  <p {...stylex.props(styles.metaLine)}>{p.manifest.onboarding.summary}</p>
                )}
                {form === 'configure' &&
                projects?.length &&
                Object.values(p.manifest.config ?? {}).some((f) => f.scope === 'project') ? (
                  <select
                    aria-label={t('settings.plugins.configuration')}
                    value={activeProject}
                    onChange={(e) => {
                      dirty.current.clear();
                      setProjectId(e.target.value);
                    }}
                  >
                    <option value="">{p.manifest.title}</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                {shown.map(([k, f]) => {
                  const value = f.type === 'secret' ? undefined : (preferences[k] ?? f.default);
                  const required = f.required && !configured.includes(k);
                  return (
                    <label key={k}>
                      {f.label}
                      {f.type === 'boolean' ? (
                        <input type="checkbox" name={k} defaultChecked={value === true} />
                      ) : f.type === 'select' ? (
                        <select name={k} required={required} defaultValue={String(value ?? '')}>
                          <option value="" />
                          {f.options.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          name={k}
                          type={
                            f.type === 'secret'
                              ? 'password'
                              : f.type === 'number'
                                ? 'number'
                                : 'text'
                          }
                          autoComplete={f.type === 'secret' ? 'new-password' : undefined}
                          defaultValue={String(value ?? '')}
                          required={required}
                          {...(f.type === 'number'
                            ? { min: f.min, max: f.max, step: f.step ?? 'any' }
                            : { placeholder: f.placeholder })}
                        />
                      )}{' '}
                      {f.description}
                    </label>
                  );
                })}
                {error && (
                  <p role="alert" {...stylex.props(styles.alertText)}>
                    {error}
                  </p>
                )}
                <div {...stylex.props(styles.dialogActions)}>
                  <Button variant="secondary" type="submit" disabled={busy}>
                    {form === 'enable'
                      ? t('settings.plugins.saveEnable')
                      : t('settings.plugins.save')}
                  </Button>
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => {
                      dirty.current.clear();
                      setForm(undefined);
                    }}
                  >
                    {t('settings.plugins.cancel')}
                  </Button>
                </div>
              </form>
            </Dialog.Content>
          </Dialog.Root>
        )}
      </fieldset>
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
            <pre data-text-selectable="" {...stylex.props(styles.logWell)}>
              {lines.length > 0 ? lines.join('\n') : t('settings.plugins.emptySection')}
            </pre>
          </details>
        ))}
      </div>
    </section>
  );
}

export function WorkflowApproval({
  entry,
  machineName,
}: {
  entry: ClientCatalogInstallation;
  machineName?: string;
}) {
  const { t } = useTranslation();
  const owner = useWorkspaceClientPlugins();
  const { projects } = useVisibleLocalProjects({ workspaceId: entry.workspaceId as WorkspaceId });
  const [id, setId] = useState(''),
    [message, status] = useState(''),
    [busy, setBusy] = useState(false);
  const [role, setRole] = useState(''),
    [op, setOp] = useState<DeclaredWorkflowGrant['allowed_ops'][number]>(
      entry.dev.manifest.permissions?.includes('sessions.write')
        ? 'sessions.create'
        : 'sessions.respondInteraction'
    );
  const available = [...projects.values()].filter((p) => p.machine.id === entry.machineId);
  const change = async (action: 'grant' | 'revoke') => {
    if (
      !entry.workflowApproval ||
      !entry.workflowBinding ||
      !owner
        ?.installations()
        .some((i) => i.workflowApproval && i.workflowBinding === entry.workflowBinding) ||
      (action === 'grant' &&
        (!role || (id !== '*' && !available.some((p) => p.project.id === id)))) ||
      pluginSafeMode()
    )
      return;
    setBusy(true);
    try {
      await entry.workflowApproval(id, action, role === '*' || !role ? '*' : [role], [op]);
      status(
        action === 'grant'
          ? t('settings.plugins.workflowGranted')
          : t('settings.plugins.workflowRevoked')
      );
    } catch {
      status(t('settings.plugins.workflowFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset disabled={busy || pluginSafeMode()} {...stylex.props(styles.approvalBlock)}>
      <p {...stylex.props(styles.approvalTitle)}>{t('settings.plugins.workflowTitle')}</p>
      {entry.declaredGrant && (
        <p {...stylex.props(styles.approvalMeta)}>
          {entry.declaredGrant.allowed_ops.join(', ')} ·{' '}
          {JSON.stringify(entry.declaredGrant.allowed_project_ids)} ·{' '}
          {JSON.stringify(entry.declaredGrant.allowed_role_ids)}
        </p>
      )}
      <p {...stylex.props(styles.approvalMeta)}>
        {t('settings.plugins.workflowScope', {
          plugin: entry.pluginId,
          machine: machineName ?? entry.machineId,
        })}
      </p>
      <div {...stylex.props(styles.approvalGrid)}>
        <label {...stylex.props(styles.approvalField)}>
          <span {...stylex.props(styles.approvalLabel)}>
            {t('settings.plugins.workflowOperation')}
          </span>
          <select value={op} onChange={(e) => setOp(e.target.value as typeof op)}>
            {(
              [
                'sessions.create',
                'sessions.send',
                'sessions.respondInteraction',
                'sessions.requestStop',
                'sessions.requestArchive',
                'sessionFork',
              ] as const
            )
              .filter((o) =>
                entry.dev.manifest.permissions?.includes(
                  o === 'sessions.respondInteraction' ? 'sessions.approve' : 'sessions.write'
                )
              )
              .map((o) => (
                <option key={o}>{o}</option>
              ))}
          </select>
        </label>
        <label {...stylex.props(styles.approvalField)}>
          <span {...stylex.props(styles.approvalLabel)}>{t('settings.plugins.workflowRole')}</span>
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">{t('settings.plugins.workflowSelectRole')}</option>
            <option value="*">{t('settings.plugins.workflowAllRoles')}</option>
            {entry.dev.manifest.agentRoles?.map((r) => (
              <option key={r.id} value={`plugin:${entry.pluginId}:${r.id}`}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <label {...stylex.props(styles.approvalField)}>
          <span {...stylex.props(styles.approvalLabel)}>
            {t('settings.plugins.workflowProject')}
          </span>
          <select
            value={id}
            onChange={(e) => {
              setId(e.target.value);
              status('');
            }}
          >
            <option value="">{t('settings.plugins.workflowSelect')}</option>
            <option value="*">{t('settings.plugins.workflowAllProjects')}</option>
            {available.map(({ project }) => (
              <option key={project.id} value={project.id}>
                {project.name} ({project.id})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div {...stylex.props(styles.approvalActions)}>
        <Button
          size="small"
          disabled={!role || (id !== '*' && !available.some((p) => p.project.id === id))}
          onClick={() => void change('grant')}
        >
          {t('settings.plugins.workflowGrant')}
        </Button>
        <Button
          size="small"
          disabled={!entry.declaredGrant}
          variant="secondary"
          onClick={() => void change('revoke')}
        >
          {t('settings.plugins.workflowRevoke')}
        </Button>
        {message && (
          <p role="status" {...stylex.props(styles.approvalMeta)}>
            {message}
          </p>
        )}
      </div>
    </fieldset>
  );
}

function ExtensionThemeToggle({
  entry,
  theme,
}: {
  entry: ClientCatalogInstallation;
  theme: NonNullable<PluginManifest['themes']>[number];
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const active = useSyncExternalStore(
    subscribePluginPalette,
    () => isPluginThemeActive(entry, theme.id),
    () => false
  );
  return (
    <CompactRow
      label={theme.label}
      helper={
        failed ? t('settings.plugins.themeUnavailable') : t('settings.plugins.themeWindowHelp')
      }
    >
      <Switch
        checked={active}
        disabled={pluginSafeMode()}
        aria-label={theme.label}
        onCheckedChange={(checked) => {
          try {
            if (checked) activatePluginTheme(entry, theme.id);
            else deactivatePluginTheme(entry, theme.id);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
    </CompactRow>
  );
}

type InspectionOverride = {
  baseline: ClientCatalogInstallation['inspection'];
  current: NonNullable<ClientCatalogInstallation['inspection']>;
};

type PluginsSettingsProps = { pluginId?: string; page?: string; machineId?: string };
export function PluginsSettings(props: PluginsSettingsProps = {}) {
  const owner = useWorkspaceClientPlugins();
  if (!owner) return null;
  return <WorkspacePluginsSettings {...props} owner={owner} />;
}

function WorkspacePluginsSettings({
  pluginId,
  page,
  machineId,
  owner,
}: PluginsSettingsProps & { owner: NonNullable<ReturnType<typeof useWorkspaceClientPlugins>> }) {
  const { t } = useTranslation();
  const { projects } = useVisibleLocalProjects();
  const { machines } = useVisibleMachineMetas({
    includeMachineFlock: false,
    syncMachineFlock: false,
  });
  const [overrides, setOverrides] = useState<Record<string, InspectionOverride>>({});
  useSyncExternalStore(owner.subscribe, owner.snapshot, owner.snapshot);
  useSyncExternalStore(
    clientDiagnostics.subscribe,
    clientDiagnostics.snapshot,
    clientDiagnostics.snapshot
  );
  return (
    <div {...stylex.props(surface.container)}>
      {!pluginId && !machineId && <SettingsPageLead>{t('settings.plugins.lead')}</SettingsPageLead>}
      {!pluginId && !machineId && <WorkflowSharingSetting />}
      {owner
        .installations()
        .filter(
          (entry) =>
            (!pluginId || entry.pluginId === pluginId) &&
            (!machineId || entry.machineId === machineId)
        )
        .map((entry) => {
          const entryKey = JSON.stringify([entry.sourceKey, entry.pluginId, entry.digest]);
          const stored = overrides[entryKey];
          const activeInspection =
            stored && stored.baseline === entry.inspection ? stored.current : entry.inspection;
          const clientDiagLines = clientDiagnostics.read(entry);
          // A machine catalog row owns its inspector card; a built-in or
          // unresolved installation is only its name and its contributions,
          // so it sits in the page's ordinary section geometry.
          const builtinOnly = !activeInspection;
          // A section with no rows is a bare card sliver under its heading;
          // entries without any contribution are left out of the page.
          const hasPages = installationSettingsSlots(entry, { page }).length > 0;
          const rows = [
            ...(entry.enabled && entry.sourceKey === 'workspace'
              ? (entry.dev.manifest.themes ?? []).map((theme) => (
                  <ExtensionThemeToggle key={`theme:${theme.id}`} entry={entry} theme={theme} />
                ))
              : []),
            ...(entry.workflowApproval
              ? [
                  <WorkflowApproval
                    key="approval"
                    entry={entry}
                    machineName={machines.get(entry.machineId as MachineId)?.name}
                  />,
                ]
              : []),
            ...(hasPages
              ? [<PluginInstallationSettings key="pages" entry={entry} page={page} />]
              : []),
          ];
          const body = (
            <>
              {activeInspection ? (
                <PluginInspector
                  inspection={{
                    ...activeInspection,
                    diagnostics: [
                      ...new Set([...activeInspection.diagnostics, ...clientDiagLines]),
                    ],
                    projectValues: entry.projectValues ?? activeInspection.projectValues,
                    clientDigest: entry.digest || undefined,
                    manifest: entry.dev.manifest,
                  }}
                  projects={[...projects.values()]
                    .filter((project) => project.machineId === entry.machineId)
                    .map(({ project }) => ({ id: project.id, name: project.name }))}
                  machineId={entry.machineId as MachineId}
                  machineName={machines.get(entry.machineId as MachineId)?.name}
                  machineVisible={machines.has(entry.machineId as MachineId)}
                  canControl={!!entry.control && entry.dev.owner}
                  perform={async (action, changes, projectId) => {
                    if (
                      !entry.control ||
                      !owner.installations().includes(entry) ||
                      !entry.dev.owner
                    )
                      throw Error('Extension control unavailable');
                    try {
                      const next = await entry.control(action, changes, projectId);
                      setOverrides((prev) => ({
                        ...prev,
                        [entryKey]: { baseline: entry.inspection, current: next },
                      }));
                    } catch (err) {
                      if (action !== 'inspect') {
                        const refreshed = await entry.control('inspect').catch(() => undefined);
                        if (refreshed) {
                          setOverrides((prev) => ({
                            ...prev,
                            [entryKey]: { baseline: entry.inspection, current: refreshed },
                          }));
                        }
                      }
                      throw err;
                    }
                  }}
                />
              ) : null}
              {rows}
            </>
          );
          if (!activeInspection && rows.length === 0) return null;
          return builtinOnly ? (
            <CompactSection
              key={JSON.stringify([entry.sourceKey, entry.pluginId])}
              title={entry.dev.manifest.title}
            >
              {body}
            </CompactSection>
          ) : (
            <div key={JSON.stringify([entry.sourceKey, entry.pluginId])}>{body}</div>
          );
        })}
    </div>
  );
}

export function MachinePluginSettings({ machineId }: { machineId: string }) {
  return <PluginsSettings machineId={machineId} />;
}

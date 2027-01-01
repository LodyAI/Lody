import { Button as AuthButton } from '@lody/ui/button';
/*
 * The four configuration panels. Setup walks through them one at a time;
 * settings shows them as pages. Same components, so what you chose during
 * setup is exactly what you find later.
 *
 * Every panel targets the device selected in the header's device switcher.
 */
import { ProviderBootstrap, useProviderBootstrap } from './bootstrap';
import {
  useId,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useAtomValue } from 'jotai';
import {
  AlertTriangle,
  Globe,
  Info,
  Lock,
  LogIn,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { Input, Select } from '@lody/ui';
import { Popover } from '@lody/ui/popover';

import {
  describeMcpServer,
  machineSupportsProviderSetupProtocol,
  sanitizeProviderSetupFailureDetail,
  type MachineId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import type { SorbetScannedPluginEntry } from '@lody/shared/local-machine-rpc';

import { localMachineIdAtom } from '@/atoms/local-probe';
import { SearchableSelect } from '@/components/shared/searchable-select';
import { useScopedMcpDefaults } from '@/hooks/use-scoped-mcp-defaults';
import { useWorkspaceMcpCatalog } from '@/hooks/use-workspace-mcp-catalog';
import { AcpAuthenticationPanel } from '@/components/settings/acp-authentication-panel';
import { formatRuntimeProgress } from '@/components/settings/provider-setup-row';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineAcpBinaryProgress } from '@/hooks/use-machine-acp-binary-progress';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useProviderSetupRuntimeProgress } from '@/hooks/use-provider-setup-runtime-progress';

import {
  AUTONOMY,
  defaultDerivedAccountName,
  derivedAccountRows,
  firstGrapheme,
  // GUARDED_ACTIONS,
  providerAppearance,
  providerRows,
  providerSubtitleKey,
  resolveAllowedAccountMethods,
  type AuthenticationMethod,
  type Autonomy,
  type DerivedProviderAccount,
  type Provider,
  type ProviderKind,
} from './catalog';
import {
  Button,
  DrawnCheck,
  NoticeBanner,
  ProviderMark,
  Row,
  Segmented,
  SkeletonRows,
  Spinner,
  Switch,
  spring,
} from './primitives';
import { useDeviceCapabilities, type HarnessModel } from './device-capabilities';
import { useHostSettings } from './host-settings';
import { useActiveDevice } from './machines';
import {
  useSessionDefaults,
  type SessionDefaults,
  type SessionDefaultsWriteFailure,
  type SessionDefaultsWriteFailureCode,
} from './session-defaults';
import { parts } from './parts';
import { panelStyles as ps } from './panels.styles';
import { settingsStyles as page } from './settings.styles';
import {
  supportsSorbetEndpointEdit,
  supportsSorbetLocalProviders,
  supportsSorbetProviderAccounts,
  supportsSorbetProviderAuthMode,
  supportsSorbetProviderEndpoints,
  useHarnessMachine,
  useSorbetActions,
  useSorbetManagementTarget,
  useSorbetPlugins,
  useSorbetState,
  useSorbetTarget,
  type SorbetActions,
  type SorbetState,
} from './sorbet';
import {
  storeLocked,
  storeMirrored,
  storeUnreadable,
  type ConfigurableEndpoint,
  type CustomProvider,
  type EndpointAuthMode,
  type EndpointKind,
  type EndpointProtocol,
  type LocalGatewayProbeResult,
  type ProviderAccount,
} from './store';
import {
  ENDPOINT_AUTH_MODES,
  ENDPOINT_PROTOCOLS,
  LOCAL_GATEWAY_UI_PRESETS,
  formatEndpointProtocol,
  type LocalGatewayPresetOption,
} from './endpoint-models';
import { useHarnessSavingToast } from './toast';

/** A titled section: its name, what it is for, and the block under it. */
export function Section({
  title,
  hint,
  children,
  aside,
}: {
  title?: string;
  hint?: ReactNode;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <section {...stylex.props(page.section)}>
      <header {...stylex.props(page.sectionHead)}>
        <div>
          {title ? <h3 {...stylex.props(page.sectionTitle)}>{title}</h3> : null}
          {hint ? <p {...stylex.props(page.sectionHint)}>{hint}</p> : null}
        </div>
        {aside}
      </header>
      {children}
    </section>
  );
}

/* ── providers ─────────────────────────────────────────────────────────── */

function providerGroups(t: TFunction): { kind: ProviderKind; label: string; hint: string }[] {
  return [
    {
      kind: 'subscription',
      label: t('harness.providers.groupSubscriptions', 'Subscriptions'),
      hint: t(
        'harness.providers.groupSubscriptionsHint',
        'Sign in once; the runtime keeps the session per device.'
      ),
    },
    {
      kind: 'token',
      label: t('harness.providers.groupTokens', 'API keys'),
      hint: t(
        'harness.providers.groupTokensHint',
        'Brand tokens. Pick the endpoint your key belongs to.'
      ),
    },
    {
      kind: 'local',
      label: t('harness.providers.groupLocal', 'Local runtimes & gateways'),
      hint: t('harness.providers.groupLocalHint', 'Local runtimes and gateways on this device.'),
    },
    {
      kind: 'custom',
      label: t('harness.providers.groupCustom', 'Custom endpoints'),
      hint: t('harness.providers.groupCustomHint', 'Any OpenAI- or Anthropic-compatible base URL.'),
    },
  ];
}

export function formatLocalizedMirrorAge(
  mirroredAt: number,
  t: TFunction,
  nowMs = Date.now()
): string {
  if (!Number.isFinite(mirroredAt)) return '';
  const elapsedMs = Math.max(0, nowMs - mirroredAt);
  if (elapsedMs < 60_000) return t('harness.mirror.ageJustNow', 'just now');
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) {
    return t('harness.mirror.ageMinutes', '{{count}} min ago', { count: minutes });
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return t('harness.mirror.ageHours', '{{count}} h ago', { count: hours });
  }
  return t('harness.mirror.ageDays', '{{count}} d ago', { count: Math.floor(hours / 24) });
}

/**
 * Why a store's write controls cannot be used from here, in the page's own
 * words. Two situations look alike and must not be told alike: a store nothing
 * was published from, and a machine's own read that this client can see but not
 * write back to.
 */
function lockedReason(state: Pick<SorbetState, 'status'>, t: TFunction): string {
  return storeMirrored(state)
    ? t(
        'harness.providers.lockedMirrored',
        'This is the machine’s last synced list; change it on the machine that owns the store.'
      )
    : t(
        'harness.providers.lockedUnreadable',
        'This machine’s connections cannot be read from this app.'
      );
}

/**
 * The one place this page explains Lody Agent setup on the selected machine.
 * Setup is machine-shared state, not a property of whichever provider row
 * was clicked last, so its status, failure code and recovery actions live
 * here, above the groups, with the machine named. Provider rows only record
 * which sign-in to auto-start when setup reaches awaiting-auth.
 */
function ProviderSetupNotice({
  machineName,
  needsSetup,
  selectedProviderName,
}: {
  machineName: string;
  needsSetup: boolean;
  selectedProviderName?: string;
}) {
  const { t } = useTranslation();
  const bootstrap = useProviderBootstrap();
  const { machine } = useHarnessMachine();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const setup = bootstrap?.setup;
  const setupList = useMemo(() => (setup ? [setup] : []), [setup]);
  const installProgressRuntime =
    runtime &&
    typeof runtime.waitForMachineAcpBinaryInstallResponse === 'function' &&
    typeof runtime.sendControl === 'function'
      ? runtime
      : null;
  useProviderSetupRuntimeProgress(
    installProgressRuntime,
    installProgressRuntime?.workspaceId ?? null,
    setupList
  );
  const progressRuntime =
    runtime && typeof runtime.subscribeMachineAcpBinaryProgress === 'function' ? runtime : null;
  const runtimeProgress = useMachineAcpBinaryProgress(
    progressRuntime,
    setup?.machineId ?? null,
    setup?.config.agentType ?? null
  );
  const onlineStatus = useMachineOnlineStatus(setup?.machineId);
  const [removing, setRemoving] = useState(false);
  if (!bootstrap) return null;
  const title = t('harness.bootstrap.title', 'Lody Agent on {{name}}', { name: machineName });
  const removeButton = setup ? (
    <Button
      size="sm"
      variant="ghost"
      disabled={removing}
      onClick={() => {
        setRemoving(true);
        void bootstrap.removeSetup().finally(() => setRemoving(false));
      }}
    >
      <Trash2 size={13} />{' '}
      {setup.status === 'failed'
        ? t('harness.bootstrap.removeSetup', 'Remove setup')
        : t('harness.bootstrap.cancelSetup', 'Cancel setup')}
    </Button>
  ) : null;
  if (!setup) {
    if (bootstrap.failed) {
      return (
        <NoticeBanner
          tone="danger"
          role="alert"
          sticky
          title={title}
          action={
            <Button
              size="sm"
              variant="secondary"
              disabled={bootstrap.busy}
              onClick={() =>
                void bootstrap.prepare(bootstrap.selectedProvider, bootstrap.selectedMethod)
              }
            >
              {bootstrap.busy ? <Spinner size={13} /> : null} {t('common.retry', 'Retry')}
            </Button>
          }
        >
          {bootstrap.error ? <>{bootstrap.error.replace(/[.。]\s*$/, '')}. </> : null}
          {t(
            'harness.bootstrap.failedOnMachine',
            'Could not complete setup action on {{name}}. Try again.',
            { name: machineName }
          )}
        </NoticeBanner>
      );
    }
    if (!needsSetup || !bootstrap.supported) return null;
    return (
      <NoticeBanner tone="info" title={title}>
        {t(
          'harness.bootstrap.needsSetup',
          'Adding a key first sets up Lody Agent on {{name}}: it prepares and checks the built-in runtime on that machine, then the key field opens here.',
          { name: machineName }
        )}
      </NoticeBanner>
    );
  }
  let body: ReactNode;
  switch (setup.status) {
    case 'queued':
      body =
        machine && !machineSupportsProviderSetupProtocol(machine)
          ? t(
              'settings.agent.setup.unsupportedTarget',
              'Update Lody on the target machine to finish this provider setup.'
            )
          : onlineStatus === 'offline'
            ? t(
                'settings.agent.setup.machineOffline',
                'Waiting for the target machine to come online…'
              )
            : t('settings.agent.setup.queued', 'Waiting for {{name}}…', { name: machineName });
      break;
    case 'preparing-runtime':
      body = runtimeProgress
        ? formatRuntimeProgress(t, runtimeProgress)
        : t(
            'harness.bootstrap.preparingRuntime',
            'Preparing the built-in Lody Agent runtime on {{name}}…',
            { name: machineName }
          );
      break;
    case 'verifying':
      body = t(
        'settings.agent.setup.verifying',
        'Checking credentials and provider access… on {{name}}',
        { name: machineName }
      );
      break;
    case 'awaiting-auth':
      body = (
        <>
          {t(
            'settings.agent.setup.awaitingAuthOnMachine',
            'Lody Agent is ready on {{name}}. Sign in to finish this provider setup.',
            { name: machineName }
          )}
          {selectedProviderName
            ? ` ${t('harness.bootstrap.awaitingAuthProvider', 'Enter your credentials in the {{provider}} row below.', { provider: selectedProviderName })}`
            : null}
        </>
      );
      break;
    case 'failed':
      body = (
        <>
          {setup.failureCode === 'runtime-unavailable'
            ? t(
                'harness.bootstrap.runtimeUnavailableOnMachine',
                "Lody Agent can't run on {{name}}: its built-in runtime doesn't support that machine's system. Update Lody on {{name}}, then try again.",
                { name: machineName }
              )
            : setup.failureCode === 'runtime-install-failed'
              ? t(
                  'harness.bootstrap.runtimeInstallFailedOnMachine',
                  "The built-in Lody Agent runtime couldn't be prepared on {{name}}. Check or reinstall Lody on that machine, then try again.",
                  { name: machineName }
                )
              : t(
                  'harness.bootstrap.verificationFailedOnMachine',
                  "Lody Agent on {{name}} didn't pass verification: it may not have started, timed out, or returned no models. This isn't about an API key in a provider row. Check {{name}}, then try again.",
                  { name: machineName }
                )}
          {setup.failureCode ? (
            <span {...stylex.props(parts.provMeta)}>
              {' '}
              {t('harness.bootstrap.failureCode', 'Failure code: {{code}}', {
                code: setup.failureCode,
              })}
            </span>
          ) : null}
          {setup.failureDetail ? (
            <span {...stylex.props(parts.noticeDetail)}>{setup.failureDetail}</span>
          ) : null}
        </>
      );
      break;
    default:
      body = setup.status satisfies never;
  }
  const failed = setup.status === 'failed';
  return (
    <NoticeBanner
      tone={failed ? 'danger' : setup.status === 'awaiting-auth' ? 'info' : 'neutral'}
      role={failed ? 'alert' : 'status'}
      sticky={failed}
      title={title}
      action={
        <>
          {failed ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={bootstrap.busy}
              onClick={() =>
                void bootstrap.prepare(bootstrap.selectedProvider, bootstrap.selectedMethod)
              }
            >
              {bootstrap.busy ? <Spinner size={13} /> : null}{' '}
              {setup.failureCode === 'runtime-unavailable'
                ? t('harness.bootstrap.retryAfterFix', 'Retry after fixing {{name}}', {
                    name: machineName,
                  })
                : t('common.retry', 'Retry')}
            </Button>
          ) : null}
          {removeButton}
        </>
      }
    >
      {body}
    </NoticeBanner>
  );
}

export function ProvidersPanel() {
  return (
    <ProviderBootstrap>
      <ProvidersContent />
    </ProviderBootstrap>
  );
}

function ProvidersContent() {
  const { t } = useTranslation();
  const state = useSorbetState();
  const sorbetActions = useSorbetActions();
  const [adding, setAdding] = useState(false);
  const [addingLocal, setAddingLocal] = useState(false);
  const [localPresetDraft, setLocalPresetDraft] = useState<LocalGatewayPresetOption | null>(null);
  const bootstrap = useProviderBootstrap();
  const managementTarget = useSorbetManagementTarget();
  const unreadable = storeUnreadable(state);
  const mirrored = storeMirrored(state);
  const locked = storeLocked(state);
  const { machine } = useHarnessMachine();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const machineName =
    machine?.name?.trim() || machine?.id || t('harness.device.thisMachine', 'this machine');
  const canProbeLocal = Boolean(machine && supportsSorbetLocalProviders(machine, localMachineId));
  const canAuthMode = Boolean(machine && supportsSorbetProviderAuthMode(machine, localMachineId));
  const canOverrideEndpoint = Boolean(
    machine && supportsSorbetProviderEndpoints(machine, localMachineId)
  );
  const canManageAccounts = Boolean(
    machine && supportsSorbetProviderAccounts(machine, localMachineId)
  );

  const connectedIds = useMemo(() => Object.keys(state.credentials), [state.credentials]);
  const overriddenIds = useMemo(
    () =>
      state.configurableEndpoints
        .filter((entry) => entry.overridden)
        .map((entry) => entry.providerId),
    [state.configurableEndpoints]
  );

  const allProviders = providerRows(
    state.authenticationMethods,
    connectedIds,
    state.customs.map((custom) => custom.id),
    overriddenIds,
    state.accounts
  );
  const localCustoms = state.customs.filter((custom) => custom.kind === 'local');
  const remoteCustoms = state.customs.filter((custom) => custom.kind !== 'local');
  // One detected service is one row: once any of its protocol options is saved
  // on this machine, the custom row owns it and the probe row disappears.
  const detectedLocal = state.localProbeResults
    .filter((result) => result.status !== 'offline')
    .filter(
      (result) =>
        !result.protocolOptions.some((option) =>
          localCustoms.some(
            (custom) => custom.baseUrl === option.baseUrl && custom.protocol === option.protocol
          )
        )
    )
    .map((result) => ({ result, availableProtocolOptions: result.protocolOptions }));
  const configurableByProviderId = useMemo(
    () => new Map(state.configurableEndpoints.map((entry) => [entry.providerId, entry])),
    [state.configurableEndpoints]
  );
  const hasAnyRows =
    allProviders.length > 0 || state.customs.length > 0 || detectedLocal.length > 0;
  const isLoading = state.status === 'loading' || state.authenticationStatus === 'loading';
  const hasError = state.status === 'error' || state.authenticationStatus === 'error';
  const groups = providerGroups(t);

  return (
    <div {...stylex.props(parts.panel)}>
      {mirrored ? (
        <NoticeBanner tone="info" icon={<Lock size={14} />}>
          {state.mirroredAt !== null && Number.isFinite(state.mirroredAt)
            ? t(
                'harness.mirror.banner',
                'Read-only · synced from {{name}} {{age}}. Sign in, add or edit a connection on that machine.',
                {
                  name: machineName,
                  age: formatLocalizedMirrorAge(state.mirroredAt, t),
                }
              )
            : t(
                'harness.mirror.bannerNoAge',
                'Read-only · synced from {{name}}. Sign in, add or edit a connection on that machine.',
                { name: machineName }
              )}
        </NoticeBanner>
      ) : hasError ? (
        <NoticeBanner
          tone="danger"
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                void sorbetActions.syncStore().catch(() => undefined);
              }}
            >
              <RefreshCw size={13} /> {t('common.retry', 'Retry')}
            </Button>
          }
        >
          {state.status === 'error'
            ? t('harness.status.error', 'Could not read connections from {{name}}.', {
                name: machineName,
              })
            : t('agents.acpCapabilities.refreshError', 'Refresh failed')}
        </NoticeBanner>
      ) : state.status === 'unreachable' ? (
        <NoticeBanner tone="warning">
          {t(
            'harness.status.unreachable',
            'Connections on {{name}} can only be read from that device, or from an end-to-end encrypted workspace.',
            { name: machineName }
          )}
        </NoticeBanner>
      ) : state.status === 'unsupported' ? (
        <NoticeBanner tone="warning">
          {t(
            'harness.status.unsupported',
            'Update Lody on {{name}} to view and manage its connections from here.',
            { name: machineName }
          )}
        </NoticeBanner>
      ) : state.status === 'no-runtime' ? (
        <NoticeBanner tone="warning">
          {t(
            'harness.status.noRuntime',
            'Workspace connection unavailable — wait for it to reconnect.'
          )}
        </NoticeBanner>
      ) : state.authenticationStatus === 'unsupported' ? (
        <NoticeBanner tone="warning">
          {t(
            'settings.agent.setup.unsupportedTarget',
            'Update Lody on the target machine to finish this provider setup.'
          )}
        </NoticeBanner>
      ) : null}

      <ProviderSetupNotice
        machineName={machineName}
        needsSetup={state.status === 'no-agent'}
        selectedProviderName={
          allProviders.find((provider) => provider.id === bootstrap?.selectedProvider)?.name
        }
      />

      {isLoading && !hasAnyRows && !adding ? (
        <SkeletonRows
          count={4}
          label={t('harness.status.loading', 'Reading connections from {{name}}…', {
            name: machineName,
          })}
        />
      ) : null}

      {groups.map((group) => {
        const providers = allProviders.filter((provider) => provider.kind === group.kind);
        const customs =
          group.kind === 'custom' ? remoteCustoms : group.kind === 'local' ? localCustoms : [];
        const detected = group.kind === 'local' ? detectedLocal : [];
        const showLocalGroup =
          group.kind === 'local' &&
          (customs.length > 0 ||
            detected.length > 0 ||
            canProbeLocal ||
            canAuthMode ||
            addingLocal);
        if (
          !providers.length &&
          !customs.length &&
          !detected.length &&
          group.kind !== 'custom' &&
          !showLocalGroup
        ) {
          return null;
        }
        return (
          <section key={group.kind} {...stylex.props(ps.plugroup)}>
            <header {...stylex.props(ps.plugroupHead)}>
              <h4 {...stylex.props(ps.plugroupTitle)}>{group.label}</h4>
              <span {...stylex.props(ps.plugroupHint)}>{group.hint}</span>
              {group.kind === 'local' ? (
                <span {...stylex.props(ps.plugroupActions)}>
                  {canProbeLocal ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={state.localProbeScanning || locked}
                      onClick={() => void sorbetActions.scanLocalProviders()}
                    >
                      {state.localProbeScanning ? <Spinner size={12} /> : <RefreshCw size={12} />}{' '}
                      {t('harness.local.scan', 'Scan local services')}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={locked && !(state.status === 'no-agent' && bootstrap?.supported)}
                    title={locked && !bootstrap?.supported ? lockedReason(state, t) : undefined}
                    onClick={() => {
                      setLocalPresetDraft(null);
                      setAddingLocal(true);
                      if (!managementTarget) void bootstrap?.prepare(null, null);
                    }}
                  >
                    <Plus size={13} /> {t('harness.local.add', 'Add local gateway')}
                  </Button>
                </span>
              ) : group.kind === 'custom' ? (
                <span style={{ marginInlineStart: 'auto' }}>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={locked && !(state.status === 'no-agent' && bootstrap?.supported)}
                    title={locked && !bootstrap?.supported ? lockedReason(state, t) : undefined}
                    onClick={() => {
                      setAdding(true);
                      if (!managementTarget) void bootstrap?.prepare(null, null);
                    }}
                  >
                    <Plus size={13} /> {t('harness.endpoint.add')}
                  </Button>
                </span>
              ) : null}
            </header>
            <div {...stylex.props(parts.list)}>
              {providers.map((provider, index) => (
                <ProviderRow
                  key={provider.id}
                  provider={provider}
                  ruled={index > 0}
                  canManageAccounts={canManageAccounts}
                  connectedIds={connectedIds}
                  overriddenIds={overriddenIds}
                  configurableByProviderId={
                    canOverrideEndpoint ? configurableByProviderId : undefined
                  }
                />
              ))}
              {customs.map((custom, index) => (
                <CustomRow
                  key={custom.id}
                  custom={custom}
                  ruled={index > 0 || providers.length > 0}
                />
              ))}
              {detected.map(({ result, availableProtocolOptions }, index) => (
                <DetectedLocalGatewayRow
                  key={result.presetId}
                  detected={result}
                  availableProtocolOptions={availableProtocolOptions}
                  ruled={index > 0 || customs.length > 0 || providers.length > 0}
                  onNeedsBootstrap={(draft) => {
                    setLocalPresetDraft(draft);
                    setAddingLocal(true);
                    void bootstrap?.prepare(null, null);
                  }}
                />
              ))}
              {group.kind === 'local' && addingLocal ? (
                <AddEndpointForm
                  kind="local"
                  preset={localPresetDraft ?? undefined}
                  onSelectPreset={(preset) => setLocalPresetDraft(preset)}
                  onDone={() => {
                    setAddingLocal(false);
                    setLocalPresetDraft(null);
                  }}
                />
              ) : null}
              {group.kind === 'local' && !customs.length && !detected.length && !addingLocal ? (
                <div {...stylex.props(parts.emptyInline)}>
                  <div>
                    {mirrored
                      ? t(
                          'harness.providers.emptyLocalMirrored',
                          'No local runtimes or gateways configured on this machine.'
                        )
                      : unreadable
                        ? t(
                            'harness.providers.emptyLocalUnreadable',
                            'Local runtimes on this machine cannot be read from this app.'
                          )
                        : t(
                            'harness.providers.emptyLocal',
                            'No running local runtimes or gateways detected. Start Ollama, LM Studio, Magpie, CLIProxy, or LiteLLM — or add one below.'
                          )}
                  </div>
                  {!locked || (state.status === 'no-agent' && bootstrap?.supported) ? (
                    <div {...stylex.props(ps.provModels)} style={{ marginTop: 8 }}>
                      {LOCAL_GATEWAY_UI_PRESETS.map((preset) => (
                        <button
                          key={preset.presetId}
                          type="button"
                          {...stylex.props(parts.link)}
                          onClick={() => {
                            setLocalPresetDraft(preset);
                            setAddingLocal(true);
                            if (!managementTarget) void bootstrap?.prepare(null, null);
                          }}
                        >
                          <Plus size={11} /> {preset.name}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {group.kind === 'custom' && adding ? (
                <AddEndpointForm kind="custom" onDone={() => setAdding(false)} />
              ) : null}
              {group.kind === 'custom' && !customs.length && !adding ? (
                <div {...stylex.props(parts.emptyInline)}>
                  {mirrored
                    ? t('harness.providers.emptyCustomMirrored', 'No endpoints on this machine.')
                    : unreadable
                      ? t(
                          'harness.providers.emptyCustomUnreadable',
                          'Endpoints on this machine cannot be read from this app.'
                        )
                      : t(
                          'harness.providers.emptyCustom',
                          'No endpoints yet. Add one when your gateway speaks the OpenAI or Anthropic API.'
                        )}
                </div>
              ) : null}
            </div>
          </section>
        );
      })}
      <p {...stylex.props(parts.footnote)}>
        <Lock size={12} {...stylex.props(parts.footnoteGlyph)} />
        {t(
          'harness.providers.footnote',
          'Credentials stay in Lody Agent’s local store on the selected device; Lody never stores your secret.'
        )}
      </p>
    </div>
  );
}

/**
 * The button that opens the agent's own sign-in for one method. The panel draws
 * the key field or the browser hand-off itself — the key never passes through
 * this row — and the agent's store answers the next read, which settles the row.
 */
function SignInAction({
  provider,
  method,
  reauthentication = false,
  disableAutoOpenBrowser = false,
  autoStartOverride = false,
  onAutoStartOverride,
}: {
  provider: Pick<Provider, 'id' | 'name'>;
  method: AuthenticationMethod;
  reauthentication?: boolean;
  disableAutoOpenBrowser?: boolean;
  autoStartOverride?: boolean;
  onAutoStartOverride?: () => void;
}) {
  const { t } = useTranslation();
  const target = useSorbetTarget();
  const sorbetActions = useSorbetActions();
  const bootstrap = useProviderBootstrap();
  const { machine } = useHarnessMachine();
  const setup = bootstrap?.setup;
  const authTarget =
    target ??
    (setup?.status === 'awaiting-auth'
      ? { machineId: setup.machineId, configId: setup.config.id, config: setup.config }
      : null);
  if (!authTarget) {
    const machineName =
      machine?.name || machine?.id || t('harness.device.thisMachine', 'this machine');
    const selected =
      bootstrap?.selectedProvider === provider.id && bootstrap.selectedMethod === method.id;
    const settingUp = !!setup && setup.status !== 'failed';
    const showSpinner =
      selected &&
      (bootstrap?.busy ||
        setup?.status === 'queued' ||
        setup?.status === 'preparing-runtime' ||
        setup?.status === 'verifying');
    const title = !bootstrap?.supported
      ? t('harness.bootstrap.unsupportedOnMachine', 'Update Lody on {{name}} to add a key here.', {
          name: machineName,
        })
      : setup?.status === 'failed'
        ? undefined
        : settingUp
          ? selected
            ? t('harness.bootstrap.settingUpOnMachine', 'Setting up Lody Agent on {{name}}…', {
                name: machineName,
              })
            : t(
                'harness.bootstrap.willOpenOnMachine',
                'Selecting this row opens its sign-in as soon as Lody Agent is ready on {{name}}.',
                { name: machineName }
              )
          : t(
              'harness.bootstrap.firstSetupOnMachine',
              'First sets up Lody Agent on {{name}}, then asks for your key.',
              { name: machineName }
            );
    return (
      <AuthButton
        type="button"
        size="small"
        variant={reauthentication ? 'ghost' : 'secondary'}
        disabled={!bootstrap?.supported || (showSpinner && !!bootstrap?.busy)}
        aria-busy={showSpinner || undefined}
        onClick={() => void bootstrap?.prepare(provider.id, method.id)}
        title={title}
      >
        {showSpinner ? <Spinner size={13} /> : null}
        {method.type === 'api_key'
          ? reauthentication
            ? t('lodyAgentConnections.updateKey', 'Update API key')
            : t('lodyAgentConnections.addKey', 'Add API key')
          : reauthentication
            ? t('agents.authentication.signInAgain', 'Sign in again')
            : t('agents.authentication.signInShort', 'Sign in')}
      </AuthButton>
    );
  }
  return (
    <AcpAuthenticationPanel
      key={`${authTarget.machineId}:${authTarget.configId}:${method.id}:${reauthentication ? 'reauth' : 'auth'}`}
      machineId={authTarget.machineId}
      configId={authTarget.configId}
      cliType={authTarget.config.cliType}
      agentType={authTarget.config.agentType}
      providerName={provider.name}
      runtimeOverrides={authTarget.config.runtimeOverrides}
      env={authTarget.config.env}
      compact
      layout="action"
      actionVariant={reauthentication ? 'ghost' : 'secondary'}
      reauthentication={reauthentication}
      disableAutoOpenBrowser={disableAutoOpenBrowser}
      onlyMethodId={method.id}
      onlyMethodType={method.type}
      autoStart={
        autoStartOverride ||
        (bootstrap?.selectedProvider === provider.id && bootstrap.selectedMethod === method.id)
      }
      onAutoStart={autoStartOverride ? onAutoStartOverride : bootstrap?.consumeAuthentication}
      onAuthenticated={sorbetActions.syncStore}
      onAuthenticatedWithoutCapabilities={() => sorbetActions.refresh(provider.id)}
    />
  );
}

function localizeMethodSummary(name: string, t: TFunction): string {
  if (name === 'API key') return t('harness.providers.methodApiKey', 'API key');
  if (name === 'Signed in') return t('harness.providers.methodSignedIn', 'Signed in');
  if (name === 'Local') return t('harness.providers.methodLocal', 'Local');
  return name;
}

/** What this row's sign-in offers. Method names are the fallback for rows whose
 * one method already says it; rows that hold two backends ship their own copy. */
function providerSubtitle(provider: Provider, t: TFunction): string {
  const methods = provider.methods.map((method) => localizeMethodSummary(method.name, t));
  const key = providerSubtitleKey(provider.id);
  return key === undefined ? methods.join(' · ') : t(key, methods.join(' · '));
}

function ProviderRow({
  provider,
  ruled,
  canManageAccounts = false,
  connectedIds = [],
  overriddenIds = [],
  configurableByProviderId,
}: {
  provider: Provider;
  ruled: boolean;
  canManageAccounts?: boolean;
  connectedIds?: readonly string[];
  overriddenIds?: readonly string[];
  configurableByProviderId?: ReadonlyMap<string, ConfigurableEndpoint>;
}) {
  const state = useSorbetState();
  const sorbetActions = useSorbetActions();
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const credential = state.credentials[provider.id];
  const configurableEndpoint = configurableByProviderId?.get(provider.id);
  const [pending, setPending] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [editingEndpoint, setEditingEndpoint] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [pendingAutoStart, setPendingAutoStart] = useState<{
    providerId: string;
    methodType: 'oauth' | 'api_key';
  } | null>(null);
  const bootstrap = useProviderBootstrap();
  const target = useSorbetTarget();
  const locked = storeLocked(state) && (!!target || !bootstrap?.supported);
  const isOverridden = Boolean(configurableEndpoint?.overridden && configurableEndpoint.current);
  const canEditOverride = Boolean(configurableEndpoint && !locked);

  const derivedAccounts = useMemo(
    () =>
      derivedAccountRows(
        provider,
        state.accounts,
        state.authenticationMethods,
        connectedIds,
        overriddenIds
      ),
    [connectedIds, overriddenIds, provider, state.accounts, state.authenticationMethods]
  );
  const { allowedMethods: baseAllowedMethods, kimiOauthBlocked: baseKimiBlocked } = useMemo(
    () =>
      resolveAllowedAccountMethods({
        baseProviderId: provider.id,
        methods: provider.methods,
        credentials: state.credentials,
        accounts: state.accounts,
        targetProviderId: provider.id,
      }),
    [provider.id, provider.methods, state.accounts, state.credentials]
  );
  const { allowedMethods: newAccountMethods, kimiOauthBlocked: newAccountKimiBlocked } = useMemo(
    () =>
      resolveAllowedAccountMethods({
        baseProviderId: provider.id,
        methods: provider.methods,
        credentials: state.credentials,
        accounts: state.accounts,
      }),
    [provider.id, provider.methods, state.accounts, state.credentials]
  );

  const providerModels = state.models.filter((model) => model.providerId === provider.id).length;
  const modelsCountText = providerModels
    ? providerModels === 1
      ? t('harness.providers.modelsCountOne', '{{count}} model', { count: providerModels })
      : t('harness.providers.modelsCountMany', '{{count}} models', { count: providerModels })
    : null;
  const subtitle = credential
    ? [localizeMethodSummary(credential.account, t), modelsCountText].filter(Boolean).join(' · ')
    : baseKimiBlocked
      ? [
          baseAllowedMethods.map((method) => localizeMethodSummary(method.name, t)).join(' · '),
          t(
            'harness.accounts.kimiSingleOauthHint',
            'Kimi For Coding allows one subscription sign-in per device under its Terms of Service. You can still add an API key account.'
          ),
        ]
          .filter(Boolean)
          .join(' · ')
      : providerSubtitle(provider, t);
  const displayName =
    provider.name.trim() || t('lodyAgentConnections.unnamedProvider', 'Unnamed provider');
  const rowSyncing = state.credentialsFetching || (Boolean(credential) && state.modelsFetching);
  const showRowSpinner = rowSyncing && !(pending && confirmDisconnect);
  const showAddAccountAction =
    canManageAccounts && !locked && (Boolean(credential) || derivedAccounts.length > 0);
  const addAccountDisabled = newAccountMethods.length === 0;
  const addAccountTitle = addAccountDisabled
    ? newAccountKimiBlocked
      ? t(
          'harness.accounts.kimiSingleOauthHint',
          'Kimi For Coding allows one subscription sign-in per device under its Terms of Service. You can still add an API key account.'
        )
      : undefined
    : t('harness.accounts.add', 'Add account');

  return (
    <div {...stylex.props(ruled && parts.listRuled)}>
      <div
        aria-busy={rowSyncing || pending || undefined}
        {...stylex.props(parts.prov, (credential || isOverridden) && parts.provConnected)}
      >
        <div {...stylex.props(parts.provLead)}>
          <ProviderMark provider={provider} />
          <div {...stylex.props(parts.provText)}>
            <div {...stylex.props(parts.provName)}>
              <span {...stylex.props(parts.provTitleText)}>
                <bdi dir="auto">{displayName}</bdi>
              </span>
              <AnimatePresence initial={false}>
                {credential ? (
                  <motion.span
                    {...stylex.props(parts.tag, parts.tagOk)}
                    initial={reducedMotion ? false : { opacity: 0, x: -4 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={reducedMotion ? undefined : { opacity: 0 }}
                    transition={reducedMotion ? { duration: 0 } : spring}
                  >
                    <DrawnCheck size={10} />
                    {credential.method === 'oauth'
                      ? t('harness.providers.methodSignedIn', 'Signed in')
                      : credential.method === 'key'
                        ? t('harness.providers.methodApiKey', 'API key')
                        : t('harness.providers.methodLocal', 'Local')}
                  </motion.span>
                ) : null}
              </AnimatePresence>
              {isOverridden ? (
                <span {...stylex.props(parts.tag)}>
                  {t('harness.providers.customGatewayBadge', 'Custom gateway')}
                </span>
              ) : null}
              {showRowSpinner ? (
                <span {...stylex.props(parts.provSpinner)}>
                  <Spinner size={12} />
                </span>
              ) : null}
            </div>
            <div {...stylex.props(parts.provSub)} title={subtitle}>
              <bdi dir="auto">{subtitle}</bdi>
            </div>
            {isOverridden && configurableEndpoint?.current?.baseUrl ? (
              <div
                {...stylex.props(parts.provSub)}
                style={{ fontFamily: 'var(--font-mono)' }}
                title={configurableEndpoint.current.baseUrl}
              >
                <bdi dir="auto">{configurableEndpoint.current.baseUrl}</bdi>
              </div>
            ) : null}
          </div>
        </div>

        <div {...stylex.props(parts.provActions)}>
          {credential ? (
            confirmDisconnect ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => setConfirmDisconnect(false)}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={pending || locked}
                  onClick={() => {
                    setPending(true);
                    sorbetActions.disconnect(provider.id).finally(() => {
                      setPending(false);
                      setConfirmDisconnect(false);
                    });
                  }}
                >
                  {pending ? <Spinner size={12} /> : null}{' '}
                  {t('harness.providers.disconnect', 'Disconnect')}
                </Button>
              </>
            ) : (
              <>
                {!locked
                  ? (() => {
                      const matching = provider.methods.filter((method) =>
                        credential.method === 'key'
                          ? method.type === 'api_key'
                          : credential.method === 'oauth'
                            ? method.type === 'oauth'
                            : true
                      );
                      const reauthMethods = matching.length ? matching : provider.methods;
                      return reauthMethods.map((method) => (
                        <SignInAction
                          key={method.id}
                          provider={provider}
                          method={method}
                          reauthentication
                        />
                      ));
                    })()
                  : null}
                {showAddAccountAction ? (
                  <button
                    type="button"
                    {...stylex.props(parts.iconBtn, addingAccount && ps.iconBtnActive)}
                    aria-expanded={addingAccount}
                    aria-label={t('harness.accounts.addAria', 'Add {{name}} account', {
                      name: displayName,
                    })}
                    title={addAccountTitle}
                    disabled={addAccountDisabled}
                    onClick={() => {
                      setEditingEndpoint(false);
                      setAddingAccount((value) => !value);
                    }}
                  >
                    <Plus size={13} />
                  </button>
                ) : null}
                {canEditOverride ? (
                  <button
                    type="button"
                    {...stylex.props(parts.iconBtn)}
                    aria-label={t(
                      'harness.providers.overrideEndpointAria',
                      'Custom gateway URL for {{name}}',
                      {
                        name: displayName,
                      }
                    )}
                    title={t('harness.providers.overrideEndpoint', 'Custom gateway URL')}
                    onClick={() => {
                      setAddingAccount(false);
                      setEditingEndpoint((value) => !value);
                    }}
                  >
                    <Globe size={13} />
                  </button>
                ) : null}
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn)}
                  aria-label={t('harness.providers.disconnectAria', 'Disconnect {{name}}', {
                    name: displayName,
                  })}
                  title={
                    locked
                      ? lockedReason(state, t)
                      : t('harness.providers.disconnect', 'Disconnect')
                  }
                  disabled={pending || locked}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  <LogOut size={13} />
                </button>
              </>
            )
          ) : locked && state.status !== 'error' ? (
            <Button size="sm" variant="secondary" disabled title={lockedReason(state, t)}>
              <LogIn size={13} /> {t('agents.authentication.signInShort', 'Sign in')}
            </Button>
          ) : (
            <>
              {baseAllowedMethods.map((method) => (
                <SignInAction key={method.id} provider={provider} method={method} />
              ))}
              {showAddAccountAction ? (
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn, addingAccount && ps.iconBtnActive)}
                  aria-expanded={addingAccount}
                  aria-label={t('harness.accounts.addAria', 'Add {{name}} account', {
                    name: displayName,
                  })}
                  title={addAccountTitle}
                  disabled={addAccountDisabled}
                  onClick={() => {
                    setEditingEndpoint(false);
                    setAddingAccount((value) => !value);
                  }}
                >
                  <Plus size={13} />
                </button>
              ) : null}
              {canEditOverride ? (
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn)}
                  aria-label={t(
                    'harness.providers.overrideEndpointAria',
                    'Custom gateway URL for {{name}}',
                    {
                      name: displayName,
                    }
                  )}
                  title={t('harness.providers.overrideEndpoint', 'Custom gateway URL')}
                  onClick={() => {
                    setAddingAccount(false);
                    setEditingEndpoint((value) => !value);
                  }}
                >
                  <Globe size={13} />
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
      {editingEndpoint && configurableEndpoint ? (
        <OfficialEndpointOverrideForm
          providerName={provider.name}
          configurable={configurableEndpoint}
          onDone={() => setEditingEndpoint(false)}
        />
      ) : null}
      {derivedAccounts.map((account) => (
        <DerivedAccountRow
          key={account.id}
          account={account}
          canManageAccounts={canManageAccounts}
          configurableEndpoint={configurableByProviderId?.get(account.id)}
          autoStartMethodType={
            pendingAutoStart?.providerId === account.id ? pendingAutoStart.methodType : undefined
          }
          onConsumeAutoStart={() =>
            setPendingAutoStart((current) => (current?.providerId === account.id ? null : current))
          }
        />
      ))}
      {addingAccount && !locked ? (
        <AddAccountForm
          provider={provider}
          existingDerived={derivedAccounts}
          allowedMethods={newAccountMethods}
          kimiOauthBlocked={newAccountKimiBlocked}
          onCancel={() => setAddingAccount(false)}
          onCreated={(createdId, methodType) => {
            setAddingAccount(false);
            if (methodType) {
              setPendingAutoStart({ providerId: createdId, methodType });
            }
          }}
        />
      ) : null}
    </div>
  );
}

function AddAccountForm({
  provider,
  existingDerived,
  allowedMethods,
  kimiOauthBlocked,
  onCancel,
  onCreated,
}: {
  provider: Provider;
  existingDerived: readonly DerivedProviderAccount[];
  allowedMethods: readonly AuthenticationMethod[];
  kimiOauthBlocked: boolean;
  onCancel: () => void;
  onCreated: (createdProviderId: string, methodType?: 'oauth' | 'api_key') => void;
}) {
  const { t } = useTranslation();
  const sorbetActions = useSorbetActions();
  const defaultName = useMemo(
    () => defaultDerivedAccountName(provider, existingDerived),
    [existingDerived, provider]
  );
  const [name, setName] = useState('');
  const [busyMethod, setBusyMethod] = useState<string | null>(null);
  const [error, setError] = useState('');
  const resolvedName = name.trim() || defaultName;
  const valid = resolvedName.length > 0 && allowedMethods.length > 0;
  const busy = busyMethod !== null;

  const createWithMethod = async (method: AuthenticationMethod | undefined) => {
    if (!valid || busy || !method) return;
    setBusyMethod(method.id);
    setError('');
    try {
      const created = await sorbetActions.createAccount({
        baseProviderId: provider.id,
        name: resolvedName,
      });
      await sorbetActions.reloadMethods(created.id).catch(() => undefined);
      onCreated(created.id, method.type);
    } catch {
      setError(
        t('harness.accounts.createFailed', 'Could not create account for {{name}}.', {
          name: provider.name,
        })
      );
    } finally {
      setBusyMethod(null);
    }
  };

  const defaultMethod = allowedMethods[allowedMethods.length - 1];

  return (
    <div {...stylex.props(ps.addAccountWrap)}>
      <form
        {...stylex.props(ps.addAccountCard)}
        onSubmit={(event) => {
          event.preventDefault();
          void createWithMethod(defaultMethod);
        }}
      >
        <div {...stylex.props(ps.addAccountHead)}>
          <ProviderMark provider={provider} size={22} />
          <div {...stylex.props(ps.addAccountHeadText)}>
            <div {...stylex.props(ps.addAccountTitleRow)}>
              <span>
                {t('harness.accounts.newTitle', 'Add another {{name}} account', {
                  name: provider.name,
                })}
              </span>
              <span {...stylex.props(parts.tag, ps.addAccountBadge)}>
                {t('harness.accounts.newBadge', 'New slot')}
              </span>
            </div>
            <div {...stylex.props(ps.addAccountDesc)}>
              {t(
                'harness.accounts.newDesc',
                'Creates a separate parallel account without changing existing connections above.'
              )}
            </div>
          </div>
        </div>
        <div {...stylex.props(ps.endpointFields)}>
          <label {...stylex.props(ps.field)}>
            <span {...stylex.props(ps.fieldLabel)}>
              {t('harness.accounts.newNameLabel', 'New account name (optional)')}
            </span>
            <Input
              size="small"
              disabled={busy}
              value={name}
              placeholder={t(
                'harness.accounts.newNamePlaceholder',
                'e.g. {{name}} · Work (defaults to {{fallback}})',
                {
                  name: provider.name,
                  fallback: defaultName,
                }
              )}
              autoFocus
              onValueChange={(value) => setName(value)}
            />
          </label>
        </div>
        <div {...stylex.props(ps.endpointFoot)}>
          <span {...stylex.props(parts.provMeta)}>
            {kimiOauthBlocked
              ? t(
                  'harness.accounts.kimiSingleOauthHint',
                  'Kimi For Coding allows one subscription sign-in per device under its Terms of Service. You can still add an API key account.'
                )
              : t(
                  'harness.accounts.tosComplianceHint',
                  'Only add accounts permitted by the provider’s Terms of Service.'
                )}
          </span>
          {error ? (
            <span {...stylex.props(parts.error)} role="alert">
              {error}
            </span>
          ) : null}
          <div {...stylex.props(ps.endpointActions)}>
            <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onCancel}>
              {t('common.cancel', 'Cancel')}
            </Button>
            {allowedMethods.map((method, index) => (
              <Button
                key={method.id}
                size="sm"
                variant={index === allowedMethods.length - 1 ? 'primary' : 'secondary'}
                type="button"
                disabled={!valid || busy}
                onClick={() => void createWithMethod(method)}
              >
                {busyMethod === method.id ? <Spinner size={12} /> : <Plus size={12} />}{' '}
                {method.type === 'api_key'
                  ? t('harness.accounts.createAndAddKey', 'Add & enter API key')
                  : t('harness.accounts.createAndSignIn', 'Add & sign in')}
              </Button>
            ))}
          </div>
        </div>
      </form>
    </div>
  );
}

function DerivedAccountRow({
  account,
  canManageAccounts,
  configurableEndpoint,
  autoStartMethodType,
  onConsumeAutoStart,
}: {
  account: DerivedProviderAccount;
  canManageAccounts: boolean;
  configurableEndpoint?: ConfigurableEndpoint;
  autoStartMethodType?: 'oauth' | 'api_key';
  onConsumeAutoStart?: () => void;
}) {
  const state = useSorbetState();
  const sorbetActions = useSorbetActions();
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const credential = state.credentials[account.id];
  const locked = storeLocked(state);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(account.name);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [editingEndpoint, setEditingEndpoint] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const isOverridden = Boolean(configurableEndpoint?.overridden && configurableEndpoint.current);
  const canEditOverride = Boolean(configurableEndpoint && !locked);
  const displayName =
    account.name.trim() || t('lodyAgentConnections.unnamedProvider', 'Unnamed provider');

  const { allowedMethods, kimiOauthBlocked } = useMemo(
    () =>
      resolveAllowedAccountMethods({
        baseProviderId: account.baseProviderId,
        methods: account.methods,
        credentials: state.credentials,
        accounts: state.accounts,
        targetProviderId: account.id,
      }),
    [account.baseProviderId, account.id, account.methods, state.accounts, state.credentials]
  );

  const accountModels = state.models.filter((model) => model.providerId === account.id).length;
  const modelsCountText = accountModels
    ? accountModels === 1
      ? t('harness.providers.modelsCountOne', '{{count}} model', { count: accountModels })
      : t('harness.providers.modelsCountMany', '{{count}} models', { count: accountModels })
    : null;
  const subtitle = credential
    ? [localizeMethodSummary(credential.account, t), modelsCountText].filter(Boolean).join(' · ')
    : [
        allowedMethods.map((method) => localizeMethodSummary(method.name, t)).join(' · '),
        kimiOauthBlocked
          ? t(
              'harness.accounts.kimiSingleOauthHint',
              'Kimi For Coding allows one subscription sign-in per device under its Terms of Service. You can still add an API key account.'
            )
          : null,
      ]
        .filter(Boolean)
        .join(' · ');
  const rowSyncing = state.credentialsFetching || (Boolean(credential) && state.modelsFetching);
  const showRowSpinner = rowSyncing && !(deleteBusy && confirmDelete);

  const saveRename = async () => {
    const trimmed = draftName.trim();
    if (!trimmed || renameBusy) return;
    if (trimmed === account.name.trim()) {
      setRenaming(false);
      return;
    }
    setRenameBusy(true);
    setRenameError('');
    try {
      await sorbetActions.updateAccount(account.id, { name: trimmed });
      setRenaming(false);
    } catch {
      setRenameError(
        t('harness.accounts.renameFailed', 'Could not rename {{name}}.', {
          name: displayName,
        })
      );
    } finally {
      setRenameBusy(false);
    }
  };

  return (
    <div {...stylex.props(ps.derivedAccountWrap)}>
      <div
        aria-busy={rowSyncing || deleteBusy || renameBusy || undefined}
        {...stylex.props(
          parts.prov,
          ps.derivedAccountRow,
          (credential || isOverridden) && parts.provConnected
        )}
      >
        <div {...stylex.props(parts.provLead)}>
          <ProviderMark provider={account} size={24} />
          <div {...stylex.props(parts.provText)}>
            <div {...stylex.props(parts.provName)}>
              <span {...stylex.props(parts.provTitleText)}>
                <bdi dir="auto">{displayName}</bdi>
              </span>
              <AnimatePresence initial={false}>
                {credential ? (
                  <motion.span
                    {...stylex.props(parts.tag, parts.tagOk)}
                    initial={reducedMotion ? false : { opacity: 0, x: -4 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={reducedMotion ? undefined : { opacity: 0 }}
                    transition={reducedMotion ? { duration: 0 } : spring}
                  >
                    <DrawnCheck size={10} />
                    {credential.method === 'oauth'
                      ? t('harness.providers.methodSignedIn', 'Signed in')
                      : credential.method === 'key'
                        ? t('harness.providers.methodApiKey', 'API key')
                        : t('harness.providers.methodLocal', 'Local')}
                  </motion.span>
                ) : null}
              </AnimatePresence>
              {isOverridden ? (
                <span {...stylex.props(parts.tag)}>
                  {t('harness.providers.customGatewayBadge', 'Custom gateway')}
                </span>
              ) : null}
              {showRowSpinner ? (
                <span {...stylex.props(parts.provSpinner)}>
                  <Spinner size={12} />
                </span>
              ) : null}
            </div>
            {subtitle ? (
              <div {...stylex.props(parts.provSub)} title={subtitle}>
                <bdi dir="auto">{subtitle}</bdi>
              </div>
            ) : null}
            {isOverridden && configurableEndpoint?.current?.baseUrl ? (
              <div
                {...stylex.props(parts.provSub)}
                style={{ fontFamily: 'var(--font-mono)' }}
                title={configurableEndpoint.current.baseUrl}
              >
                <bdi dir="auto">{configurableEndpoint.current.baseUrl}</bdi>
              </div>
            ) : null}
            {deleteError ? (
              <span {...stylex.props(parts.error)} role="alert">
                {deleteError}
              </span>
            ) : null}
          </div>
        </div>

        <div {...stylex.props(parts.provActions)}>
          {confirmDelete ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={deleteBusy}
                onClick={() => {
                  setConfirmDelete(false);
                  setDeleteError('');
                }}
              >
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={deleteBusy || locked}
                onClick={() => {
                  setDeleteBusy(true);
                  setDeleteError('');
                  sorbetActions
                    .deleteAccount(account.id)
                    .then(() => {
                      setConfirmDelete(false);
                    })
                    .catch(() => {
                      setDeleteError(
                        t('harness.accounts.deleteFailed', 'Could not delete {{name}}.', {
                          name: displayName,
                        })
                      );
                    })
                    .finally(() => {
                      setDeleteBusy(false);
                    });
                }}
              >
                {deleteBusy ? <Spinner size={12} /> : null}{' '}
                {t('harness.accounts.delete', 'Delete account')}
              </Button>
            </>
          ) : locked && state.status !== 'error' ? null : (
            <>
              {credential
                ? (() => {
                    const matching = account.methods.filter((method) =>
                      credential.method === 'key'
                        ? method.type === 'api_key'
                        : credential.method === 'oauth'
                          ? method.type === 'oauth'
                          : true
                    );
                    const reauthMethods = matching.length ? matching : account.methods;
                    return reauthMethods.map((method) => (
                      <SignInAction
                        key={method.id}
                        provider={{ id: account.id, name: displayName }}
                        method={method}
                        reauthentication
                        disableAutoOpenBrowser={method.type === 'oauth'}
                      />
                    ));
                  })()
                : allowedMethods.map((method) => (
                    <SignInAction
                      key={method.id}
                      provider={{ id: account.id, name: displayName }}
                      method={method}
                      disableAutoOpenBrowser={method.type === 'oauth'}
                      autoStartOverride={autoStartMethodType === method.type}
                      onAutoStartOverride={onConsumeAutoStart}
                    />
                  ))}
              {canManageAccounts && !locked ? (
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn)}
                  aria-label={t('harness.accounts.renameAria', 'Rename {{name}}', {
                    name: displayName,
                  })}
                  title={t('harness.accounts.rename', 'Rename account')}
                  onClick={() => {
                    setEditingEndpoint(false);
                    setDraftName(account.name);
                    setRenameError('');
                    setRenaming((value) => !value);
                  }}
                >
                  <Pencil size={13} />
                </button>
              ) : null}
              {canEditOverride ? (
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn)}
                  aria-label={t(
                    'harness.providers.overrideEndpointAria',
                    'Custom gateway URL for {{name}}',
                    {
                      name: displayName,
                    }
                  )}
                  title={t('harness.providers.overrideEndpoint', 'Custom gateway URL')}
                  onClick={() => {
                    setRenaming(false);
                    setEditingEndpoint((value) => !value);
                  }}
                >
                  <Globe size={13} />
                </button>
              ) : null}
              {canManageAccounts && !locked ? (
                <button
                  type="button"
                  {...stylex.props(parts.iconBtn)}
                  aria-label={t('harness.accounts.deleteAria', 'Delete {{name}}', {
                    name: displayName,
                  })}
                  title={t('harness.accounts.delete', 'Delete account')}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} />
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
      {renaming && !locked ? (
        <form
          {...stylex.props(ps.endpointForm, ps.derivedAccountForm)}
          onSubmit={(event) => {
            event.preventDefault();
            void saveRename();
          }}
        >
          <div {...stylex.props(ps.endpointFields)}>
            <label {...stylex.props(ps.field)}>
              <span {...stylex.props(ps.fieldLabel)}>
                {t('harness.accounts.nameLabel', 'Account label')}
              </span>
              <Input
                size="small"
                disabled={renameBusy}
                value={draftName}
                autoFocus
                onValueChange={(value) => setDraftName(value)}
              />
            </label>
          </div>
          <div {...stylex.props(ps.endpointFoot)}>
            {renameError ? (
              <span {...stylex.props(parts.error)} role="alert">
                {renameError}
              </span>
            ) : null}
            <div {...stylex.props(ps.endpointActions)}>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                disabled={renameBusy}
                onClick={() => setRenaming(false)}
              >
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                type="submit"
                disabled={!draftName.trim() || renameBusy}
              >
                {renameBusy ? <Spinner size={12} /> : null} {t('common.save', 'Save')}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
      {editingEndpoint && configurableEndpoint ? (
        <div {...stylex.props(ps.derivedAccountForm)}>
          <OfficialEndpointOverrideForm
            providerName={displayName}
            configurable={configurableEndpoint}
            onDone={() => setEditingEndpoint(false)}
          />
        </div>
      ) : null}
    </div>
  );
}

function OfficialEndpointOverrideForm({
  providerName,
  configurable,
  onDone,
}: {
  providerName: string;
  configurable: ConfigurableEndpoint;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const sorbetActions = useSorbetActions();
  const defaultApiType =
    configurable.current?.apiType ??
    configurable.defaultConfiguration?.apiType ??
    configurable.supported[0] ??
    '';
  const [apiType, setApiType] = useState(defaultApiType);
  const [baseUrl, setBaseUrl] = useState(
    configurable.overridden && configurable.current?.baseUrl ? configurable.current.baseUrl : ''
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const valid = Boolean(apiType) && isValidHttpEndpointUrl(baseUrl.trim());

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await sorbetActions.setProviderEndpoint(configurable.providerId, apiType, baseUrl.trim());
      onDone();
    } catch {
      setError(
        t('harness.providers.overrideSaveFailed', 'Could not save gateway URL for {{name}}.', {
          name: providerName,
        })
      );
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await sorbetActions.resetProviderEndpoint(configurable.providerId);
      onDone();
    } catch {
      setError(
        t('harness.providers.overrideResetFailed', 'Could not restore official URL for {{name}}.', {
          name: providerName,
        })
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      {...stylex.props(ps.endpointForm)}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div {...stylex.props(ps.endpointFields)}>
        {configurable.supported.length > 1 ? (
          <label {...stylex.props(ps.field)}>
            <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.protocol')}</span>
            <Select.Root
              disabled={busy}
              items={configurable.supported.map((value) => ({ value, label: value }))}
              value={apiType}
              onValueChange={(value) => setApiType(String(value))}
            >
              <Select.Trigger size="small">
                <Select.Value />
              </Select.Trigger>
              <Select.Content align="end">
                {configurable.supported.map((value) => (
                  <Select.Item key={value} value={value}>
                    {value}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </label>
        ) : null}
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>
            {t('harness.providers.overrideUrlLabel', 'Gateway base URL')}
          </span>
          <Input
            size="small"
            disabled={busy}
            value={baseUrl}
            placeholder={configurable.defaultConfiguration?.baseUrl ?? 'http://127.0.0.1:3425'}
            autoFocus
            onValueChange={(value) => setBaseUrl(normalizeEndpointBaseUrlInput(value))}
          />
        </label>
      </div>
      <div {...stylex.props(ps.endpointFoot)}>
        <span {...stylex.props(parts.provMeta)}>
          {configurable.defaultConfiguration?.baseUrl
            ? t('harness.providers.overrideDefaultHint', 'Official default: {{url}}', {
                url: configurable.defaultConfiguration.baseUrl,
              })
            : t(
                'harness.providers.overrideHint',
                'Route this official provider through a local or custom gateway.'
              )}
        </span>
        {error ? (
          <span {...stylex.props(parts.error)} role="alert">
            {error}
          </span>
        ) : null}
        <div {...stylex.props(ps.endpointActions)}>
          {configurable.overridden !== false && configurable.current !== null ? (
            <Button
              size="sm"
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={() => void reset()}
            >
              {t('harness.providers.overrideReset', 'Restore official URL')}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onDone}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" variant="primary" type="submit" disabled={!valid || busy}>
            {busy ? <Spinner size={12} /> : null} {t('common.save')}
          </Button>
        </div>
      </div>
    </form>
  );
}

/** How many model chips a row draws before it offers the rest. */
const ENDPOINT_MODEL_PREVIEW = 12;

/**
 * A provider the user added: its base URL is the row's subtitle, the models
 * Sorbet discovered on it are the chips. The row refreshes discovery and, on a
 * daemon that supports it, edits the endpoint in place.
 */
function CustomRow({ custom, ruled }: { custom: CustomProvider; ruled: boolean }) {
  const bootstrap = useProviderBootstrap();
  const state = useSorbetState();
  const sorbetActions = useSorbetActions();
  const actionsRef = useRef(sorbetActions);
  actionsRef.current = sorbetActions;
  const { t } = useTranslation();
  const credential = state.credentials[custom.id];
  const { machine } = useHarnessMachine();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const locked = storeLocked(state);
  const canEdit = !locked && !!machine && supportsSorbetEndpointEdit(machine, localMachineId);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState('');

  // The machine's model catalog is what the agent can actually select; the
  // stored definition's own list is only a fallback for older reads.
  const discovered = state.models
    .filter((model) => model.providerId === custom.id)
    .map((model) => ({ id: model.modelId, name: model.displayName }));
  const rawModels = discovered.length ? discovered : custom.models;
  const models = rawModels.filter((model) => Boolean(model.name?.trim() || model.id.trim()));
  const shown = showAll ? models : models.slice(0, ENDPOINT_MODEL_PREVIEW);
  const customDisplayName =
    custom.name.trim() || t('lodyAgentConnections.unnamedEndpoint', 'Unnamed endpoint');

  const refresh = async (actions: SorbetActions = actionsRef.current) => {
    setRefreshing(true);
    setError('');
    try {
      await actions.refresh(custom.id);
      if (bootstrap?.setup?.status === 'failed' && actionsRef.current === actions) {
        await bootstrap.prepare(null, null);
      }
    } catch {
      setError(t('harness.endpoint.refreshFailed', 'Could not refresh models on this machine.'));
    } finally {
      setRefreshing(false);
    }
  };

  const effectiveAuthMode: EndpointAuthMode = custom.authMode ?? 'api_key';
  const keylessReady = effectiveAuthMode === 'none' || effectiveAuthMode === 'optional';

  if (editing) {
    return (
      <div {...stylex.props(ruled && parts.listRuled)}>
        <EndpointForm
          initial={custom}
          kind={custom.kind ?? 'custom'}
          submitLabel={t('common.save')}
          busyLabel={t('harness.endpoint.saving')}
          hint={t('harness.endpoint.editHint')}
          onCancel={() => setEditing(false)}
          onSubmit={async (endpoint) => {
            const actions = actionsRef.current;
            await actions.updateEndpoint(custom.id, endpoint);
            setEditing(false);
            void refresh(actions);
          }}
          failure={t('harness.endpoint.editFailed')}
        />
      </div>
    );
  }

  return (
    <div
      {...stylex.props(
        parts.prov,
        ruled && parts.listRuled,
        (credential || keylessReady) && parts.provConnected
      )}
    >
      <div {...stylex.props(parts.provLead)}>
        <ProviderMark
          provider={{
            id: custom.presetId ?? custom.id,
            name: customDisplayName,
            mark: firstGrapheme(custom.name, 'E'),
            tint: '#64748b',
          }}
        />
        <div {...stylex.props(parts.provText)}>
          <div {...stylex.props(parts.provName)}>
            <span {...stylex.props(parts.provTitleText)}>
              <bdi dir="auto">{customDisplayName}</bdi>
            </span>
            <span {...stylex.props(parts.tag)}>{formatEndpointProtocol(custom.protocol, t)}</span>
            {credential ? (
              <span {...stylex.props(parts.tag, parts.tagOk)}>
                {t('harness.endpoint.connected', 'Connected')}
              </span>
            ) : effectiveAuthMode === 'none' ? (
              <span {...stylex.props(parts.tag, parts.tagOk)}>
                {t('harness.endpoint.authModeNoneTag', 'No key needed')}
              </span>
            ) : effectiveAuthMode === 'optional' ? (
              <span {...stylex.props(parts.tag, parts.tagOk)}>
                {t('harness.endpoint.authModeOptionalTag', 'Key optional')}
              </span>
            ) : null}
          </div>
          {custom.baseUrl.trim() ? (
            <div
              {...stylex.props(parts.provSub)}
              style={{ fontFamily: 'var(--font-mono)' }}
              title={custom.baseUrl}
            >
              <bdi dir="auto">{custom.baseUrl}</bdi>
            </div>
          ) : null}
          <div {...stylex.props(ps.provModels)}>
            {models.length ? (
              <>
                {shown.map((model, modelIndex) => {
                  const chipLabel = model.name?.trim() || model.id.trim();
                  return (
                    <span
                      key={model.id || `${chipLabel}-${modelIndex}`}
                      {...stylex.props(ps.modelChip)}
                      title={model.id || chipLabel}
                    >
                      <bdi dir="auto">{chipLabel}</bdi>
                    </span>
                  );
                })}
                {models.length > ENDPOINT_MODEL_PREVIEW ? (
                  <button
                    type="button"
                    {...stylex.props(parts.link)}
                    onClick={() => setShowAll((value) => !value)}
                  >
                    {showAll
                      ? t('harness.endpoint.showFewer', 'Show fewer')
                      : t('harness.endpoint.showMore', '+{{count}} more', {
                          count: models.length - ENDPOINT_MODEL_PREVIEW,
                        })}
                  </button>
                ) : null}
              </>
            ) : (
              <span {...stylex.props(parts.provMeta)}>
                {locked
                  ? t(
                      'harness.endpoint.modelsLocked',
                      'Models on this endpoint are read on the machine that owns it.'
                    )
                  : refreshing
                    ? t('harness.endpoint.discovering', 'Discovering models…')
                    : credential || keylessReady
                      ? t(
                          'harness.endpoint.noModelsDiscovered',
                          'No models discovered yet — refresh to ask the endpoint again.'
                        )
                      : t(
                          'harness.endpoint.addKeyToDiscover',
                          'Add a key, then refresh to discover models.'
                        )}
              </span>
            )}
          </div>
          {error ? (
            <span {...stylex.props(parts.error)} role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </div>
      <div {...stylex.props(parts.provActions)}>
        {confirmDelete ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={deleting}
              onClick={() => setConfirmDelete(false)}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={deleting || locked}
              onClick={() => {
                setDeleting(true);
                setError('');
                void sorbetActions
                  .deleteEndpoint(custom.id)
                  .catch(() => {
                    setError(t('harness.endpoint.removeFailed', 'Could not remove this endpoint.'));
                  })
                  .finally(() => {
                    setDeleting(false);
                    setConfirmDelete(false);
                  });
              }}
            >
              {deleting ? <Spinner size={12} /> : null} {t('harness.endpoint.remove', 'Remove')}
            </Button>
          </>
        ) : (
          <>
            {locked ? (
              credential || effectiveAuthMode === 'none' ? null : (
                <Button size="sm" variant="secondary" disabled title={lockedReason(state, t)}>
                  <LogIn size={13} /> {t('harness.endpoint.addKeyShort', 'Add key')}
                </Button>
              )
            ) : effectiveAuthMode === 'none' ? null : (
              <>
                {state.authenticationMethods
                  .filter((method) => method.providerId === custom.id)
                  .map((method) => (
                    <SignInAction
                      key={method.id}
                      provider={{ id: custom.id, name: customDisplayName }}
                      method={method}
                      reauthentication={Boolean(credential)}
                    />
                  ))}
              </>
            )}
            <button
              type="button"
              {...stylex.props(parts.iconBtn)}
              aria-label={t('harness.endpoint.refreshAria', 'Refresh models for {{name}}', {
                name: customDisplayName,
              })}
              title={
                locked
                  ? lockedReason(state, t)
                  : t('harness.endpoint.refreshModels', 'Refresh models')
              }
              disabled={refreshing || locked}
              onClick={() => void refresh()}
            >
              {refreshing ? <Spinner size={12} /> : <RefreshCw size={13} />}
            </button>
            {canEdit ? (
              <button
                type="button"
                {...stylex.props(parts.iconBtn)}
                aria-label={t('harness.endpoint.edit', { name: customDisplayName })}
                title={t('harness.endpoint.edit', { name: customDisplayName })}
                onClick={() => setEditing(true)}
              >
                <Pencil size={13} />
              </button>
            ) : null}
            <button
              type="button"
              {...stylex.props(parts.iconBtn)}
              aria-label={t('harness.endpoint.removeAria', 'Remove {{name}}', {
                name: customDisplayName,
              })}
              title={locked ? lockedReason(state, t) : t('harness.endpoint.remove', 'Remove')}
              disabled={locked}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={13} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function DetectedLocalGatewayRow({
  detected,
  availableProtocolOptions,
  ruled,
  onNeedsBootstrap,
}: {
  detected: LocalGatewayProbeResult;
  availableProtocolOptions: readonly { protocol: EndpointProtocol; baseUrl: string }[];
  ruled: boolean;
  onNeedsBootstrap: (draft: LocalGatewayPresetOption) => void;
}) {
  const { t } = useTranslation();
  const state = useSorbetState();
  const sorbetActions = useSorbetActions();
  const bootstrap = useProviderBootstrap();
  const managementTarget = useSorbetManagementTarget();
  const locked = storeLocked(state) && !(state.status === 'no-agent' && bootstrap?.supported);
  const firstOption = availableProtocolOptions[0] ?? {
    protocol: detected.defaultProtocol,
    baseUrl: detected.defaultBaseUrl,
  };
  const [selectedProtocol, setSelectedProtocol] = useState<EndpointProtocol>(firstOption.protocol);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState('');

  const chosenOption =
    availableProtocolOptions.find((option) => option.protocol === selectedProtocol) ?? firstOption;

  const connect = async () => {
    if (connecting || locked) return;
    const authMode: EndpointAuthMode =
      detected.status === 'requires_auth' ? 'api_key' : detected.defaultAuthMode;
    if (!managementTarget) {
      // Hand off to AddEndpointForm which waits for bootstrap completion and uses live actionsRef.
      onNeedsBootstrap({
        presetId: detected.presetId,
        name: detected.name,
        category: detected.category,
        defaultProtocol: chosenOption.protocol,
        defaultBaseUrl: chosenOption.baseUrl,
        protocolOptions: availableProtocolOptions,
        defaultAuthMode: authMode,
      });
      return;
    }
    setConnecting(true);
    setError('');
    try {
      const createdId = await sorbetActions.createEndpoint({
        name: detected.name,
        protocol: chosenOption.protocol,
        baseUrl: chosenOption.baseUrl,
        authMode,
        kind: 'local',
        presetId: detected.presetId,
      });
      if (authMode !== 'none') {
        await sorbetActions.reloadMethods(createdId).catch(() => undefined);
      }
      if (authMode !== 'api_key') {
        await sorbetActions.refresh(createdId).catch(() => undefined);
      }
    } catch {
      setError(t('harness.local.connectFailed', 'Could not connect local service.'));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div {...stylex.props(parts.prov, ruled && parts.listRuled)}>
      <ProviderMark
        provider={{
          id: detected.presetId,
          name: detected.name,
          mark: detected.name[0] ?? 'L',
          tint: '#64748b',
        }}
      />
      <div {...stylex.props(parts.provText)}>
        <div {...stylex.props(parts.provName)}>
          {detected.name}
          <span {...stylex.props(parts.tag)}>
            {detected.status === 'requires_auth'
              ? t('harness.local.detectedRequiresAuth', 'Running · API key required')
              : detected.discoveredModelCount !== undefined
                ? t('harness.local.detectedWithCount', 'Running · {{count}} models', {
                    count: detected.discoveredModelCount,
                  })
                : t('harness.local.detected', 'Running locally')}
          </span>
        </div>
        <div {...stylex.props(parts.provSub)} style={{ fontFamily: 'var(--font-mono)' }}>
          {chosenOption.baseUrl}
        </div>
        {error ? (
          <span {...stylex.props(parts.error)} role="alert">
            {error}
          </span>
        ) : null}
      </div>
      <div {...stylex.props(parts.provActions)}>
        {availableProtocolOptions.length > 1 ? (
          <Select.Root
            disabled={connecting || locked}
            items={availableProtocolOptions.map((option) => ({
              value: option.protocol,
              label: formatEndpointProtocol(option.protocol, t),
            }))}
            value={chosenOption.protocol}
            onValueChange={(value) => setSelectedProtocol(String(value) as EndpointProtocol)}
          >
            <Select.Trigger size="small" xstyle={parts.provSelect}>
              <Select.Value />
            </Select.Trigger>
            <Select.Content align="end">
              {availableProtocolOptions.map((option) => (
                <Select.Item key={option.protocol} value={option.protocol}>
                  {formatEndpointProtocol(option.protocol, t)}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          disabled={connecting || locked}
          onClick={() => void connect()}
        >
          {connecting ? <Spinner size={12} /> : <Plus size={12} />}{' '}
          {t('harness.local.connect', 'Connect')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Adding an endpoint grows the group instead of opening a second dialog: the
 * settings dialog already is one. Nothing here asks for a model — the endpoint
 * is discovered once it answers, and edited afterwards on its row.
 */
function AddEndpointForm({
  kind = 'custom',
  preset,
  onSelectPreset,
  onDone,
}: {
  kind?: EndpointKind;
  preset?: LocalGatewayPresetOption;
  onSelectPreset?: (preset: LocalGatewayPresetOption) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const bootstrap = useProviderBootstrap();
  const target = useSorbetManagementTarget();
  const sorbetActions = useSorbetActions();
  const actionsRef = useRef(sorbetActions);
  actionsRef.current = sorbetActions;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [phase, setPhase] = useState<
    'edit' | 'checking' | 'unknown' | 'checkFailed' | 'absent' | 'loading' | 'saved'
  >('edit');
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const operation = useRef<{
    actions: SorbetActions;
    providerId?: string;
    endpoint: {
      name: string;
      protocol: EndpointProtocol;
      baseUrl: string;
      authMode?: EndpointAuthMode;
      kind?: EndpointKind;
      presetId?: string;
      models?: { id: string }[];
    };
  } | null>(null);
  async function reload() {
    if (!operation.current?.providerId || !mounted.current) return;
    const authMode = operation.current.endpoint.authMode ?? 'api_key';
    const providerId = operation.current.providerId;
    setPhase('loading');
    try {
      if (authMode !== 'none') {
        await operation.current.actions.reloadMethods(providerId);
      }
      if (authMode !== 'api_key') {
        await operation.current.actions.refresh(providerId).catch(() => undefined);
      }
      if (mounted.current) onDone();
    } catch {
      if (mounted.current) setPhase('saved');
    }
  }
  async function check() {
    if (!operation.current) return;
    setPhase('checking');
    setFailureDetail(null);
    try {
      const found = await operation.current.actions.checkEndpoint(operation.current.endpoint);
      if (!mounted.current) return;
      if (found) {
        operation.current.providerId = found;
        await reload();
      } else setPhase('absent');
    } catch (caught) {
      if (mounted.current) {
        setFailureDetail(
          caught instanceof Error
            ? (sanitizeProviderSetupFailureDetail(caught.message) ?? null)
            : null
        );
        setPhase('checkFailed');
      }
    }
  }
  const setupFailed = Boolean(bootstrap?.failed || bootstrap?.setup?.status === 'failed');
  const setupFailureDetail = bootstrap?.error
    ? bootstrap.error.replace(/[.。]\s*$/, '')
    : (bootstrap?.setup?.failureDetail ?? null);
  const setupNotice = setupFailed ? (
    <div role="alert" {...stylex.props(ps.endpointStatusRow)}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <span>
          {t(
            'harness.bootstrap.endpointSetupFailed',
            'Lody Agent setup on this machine needs attention — see the notice at the top of this page, fix it there, then retry.'
          )}
        </span>
        {setupFailureDetail ? (
          <span {...stylex.props(parts.noticeDetail)}>{setupFailureDetail}</span>
        ) : null}
      </div>
      <div {...stylex.props(ps.endpointStatusActions)}>
        <Button
          size="sm"
          variant="secondary"
          type="button"
          onClick={() => void bootstrap?.prepare(null, null)}
        >
          {t('common.retry', 'Retry')}
        </Button>
      </div>
    </div>
  ) : null;
  if (phase === 'saved' || phase === 'loading')
    return (
      <div role="status" {...stylex.props(ps.endpointStatusRow)}>
        <span>
          {phase === 'loading' ? <Spinner size={12} /> : null} {t(`harness.endpoint.${phase}`)}
        </span>
        <div {...stylex.props(ps.endpointStatusActions)}>
          {phase !== 'loading' && (
            <Button size="sm" variant="secondary" onClick={() => void reload()}>
              {t('harness.endpoint.reload')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onDone}>
            {t('common.close')}
          </Button>
        </div>
      </div>
    );
  return (
    <EndpointForm
      key={preset?.presetId ?? kind}
      kind={kind}
      preset={preset}
      onSelectPreset={onSelectPreset}
      initial={
        preset
          ? {
              name: preset.name,
              protocol: preset.defaultProtocol,
              baseUrl: preset.defaultBaseUrl,
              authMode: preset.defaultAuthMode,
              kind: 'local',
              presetId: preset.presetId,
            }
          : undefined
      }
      allowInitialModels
      fieldsLocked={phase !== 'edit' && phase !== 'absent'}
      submitLabel={
        kind === 'local' ? t('harness.local.add', 'Add local gateway') : t('harness.endpoint.add')
      }
      disabled={!target || (phase !== 'edit' && phase !== 'absent')}
      preparation={
        phase !== 'edit' || setupNotice || !target ? (
          <>
            {setupNotice}
            {phase !== 'edit' ? (
              <div role="status" {...stylex.props(ps.endpointStatusRow)}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <span>{t(`harness.endpoint.${phase}`)}</span>
                  {failureDetail ? (
                    <span {...stylex.props(parts.noticeDetail)}>{failureDetail}</span>
                  ) : null}
                </div>
                {(phase === 'unknown' || phase === 'checkFailed') && (
                  <div {...stylex.props(ps.endpointStatusActions)}>
                    <Button
                      size="sm"
                      variant="secondary"
                      type="button"
                      onClick={() => void check()}
                    >
                      {t('harness.endpoint.check')}
                    </Button>
                  </div>
                )}
              </div>
            ) : !target && !setupFailed ? (
              <div role="status" {...stylex.props(ps.endpointStatusRow)}>
                <span>
                  <Spinner size={12} /> {t('settings.agent.setup.verifying', 'Verifying provider…')}
                </span>
              </div>
            ) : null}
          </>
        ) : null
      }
      busyLabel={t('harness.endpoint.adding')}
      hint={t('harness.endpoint.addHint')}
      failure={t('harness.endpoint.unknown')}
      onCancel={onDone}
      onSubmit={async (endpoint) => {
        // Sorbet assigns the endpoint's id and can discover its models; the key
        // is the sign-in the row then offers on its own.
        const actions = actionsRef.current;
        operation.current = { actions, endpoint };
        setFailureDetail(null);
        try {
          operation.current.providerId = await actions.createEndpoint(endpoint);
        } catch (caught) {
          if (mounted.current) {
            setFailureDetail(
              caught instanceof Error
                ? (sanitizeProviderSetupFailureDetail(caught.message) ?? null)
                : null
            );
            setPhase('unknown');
          }
          return;
        }
        await reload();
      }}
    />
  );
}

function isValidHttpEndpointUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeEndpointBaseUrlInput(value: string): string {
  return value.replace(/^https?:\/\/(https?:\/\/)/i, '$1');
}

function parseManualModelIds(raw: string): { id: string }[] {
  const seen = new Set<string>();
  const models: { id: string }[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id });
  }
  return models;
}

/** The endpoint fields, shared by adding a new endpoint and editing a stored one. */
function EndpointForm({
  initial,
  kind = 'custom',
  preset,
  onSelectPreset,
  submitLabel,
  busyLabel,
  hint,
  failure,
  onCancel,
  onSubmit,
  allowInitialModels = false,
  disabled = false,
  fieldsLocked = false,
  preparation,
}: {
  allowInitialModels?: boolean;
  disabled?: boolean;
  fieldsLocked?: boolean;
  preparation?: ReactNode;
  kind?: EndpointKind;
  preset?: LocalGatewayPresetOption;
  onSelectPreset?: (preset: LocalGatewayPresetOption) => void;
  initial?: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
    authMode?: EndpointAuthMode;
    kind?: EndpointKind;
    presetId?: string;
  };
  submitLabel: string;
  busyLabel: string;
  hint: string;
  failure: string;
  onCancel: () => void;
  onSubmit: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
    authMode?: EndpointAuthMode;
    kind?: EndpointKind;
    presetId?: string;
    models?: { id: string }[];
  }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const fieldId = useId();
  const { machine } = useHarnessMachine();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const canAuthMode = Boolean(machine && supportsSorbetProviderAuthMode(machine, localMachineId));
  const [name, setName] = useState(initial?.name ?? '');
  const [protocol, setProtocol] = useState<EndpointProtocol>(
    initial?.protocol ?? (kind === 'local' ? 'openai-completions' : 'openai-completions')
  );
  const [baseUrl, setBaseUrl] = useState(
    initial?.baseUrl ?? (kind === 'local' ? 'http://127.0.0.1:' : 'https://')
  );
  const [authMode, setAuthMode] = useState<EndpointAuthMode>(
    initial?.authMode ?? (kind === 'local' ? 'optional' : 'api_key')
  );
  const [showManualModels, setShowManualModels] = useState(false);
  const [modelsText, setModelsText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const authModeLabel = (mode: EndpointAuthMode) =>
    mode === 'none'
      ? t('harness.endpoint.authModeNone', 'No API key')
      : mode === 'optional'
        ? t('harness.endpoint.authModeOptional', 'Optional API key')
        : t('harness.endpoint.authModeApiKey', 'API key required');

  const trimmedUrl = baseUrl.trim();
  const urlValid = isValidHttpEndpointUrl(trimmedUrl);
  const urlInvalid =
    trimmedUrl.length > 0 && trimmedUrl !== 'https://' && trimmedUrl !== 'http://' && !urlValid;
  const valid = Boolean(name.trim()) && urlValid;

  const submit = async () => {
    if (!valid || busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      const manualModels = allowInitialModels ? parseManualModelIds(modelsText) : [];
      const effectiveKind = initial?.kind ?? kind;
      await onSubmit({
        name: name.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        ...(canAuthMode ? { authMode, kind: effectiveKind } : {}),
        ...(canAuthMode && (initial?.presetId ?? preset?.presetId)
          ? { presetId: initial?.presetId ?? preset?.presetId }
          : {}),
        ...(manualModels.length ? { models: manualModels } : {}),
      });
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      {...stylex.props(ps.endpointForm)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {preparation}
      {kind === 'local' && onSelectPreset ? (
        <div {...stylex.props(ps.provModels)} style={{ marginBottom: 4 }}>
          {LOCAL_GATEWAY_UI_PRESETS.map((option) => (
            <button
              key={option.presetId}
              type="button"
              {...stylex.props(parts.link, preset?.presetId === option.presetId && parts.tagOk)}
              disabled={busy || fieldsLocked}
              onClick={() => onSelectPreset(option)}
            >
              {option.name}
            </button>
          ))}
        </div>
      ) : null}
      <div {...stylex.props(ps.endpointFields)}>
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.name')}</span>
          <Input
            size="small"
            disabled={busy || fieldsLocked}
            value={name}
            placeholder={
              kind === 'local'
                ? t('harness.local.example', 'e.g. Ollama, Magpie, CLIProxy, LiteLLM')
                : t('harness.endpoint.example')
            }
            autoFocus
            onValueChange={(value) => setName(value)}
          />
        </label>
        <div {...stylex.props(ps.field)}>
          <span id={`${fieldId}-protocol`} {...stylex.props(ps.fieldLabel)}>
            {t('harness.endpoint.protocol')}
          </span>
          <Select.Root
            disabled={busy || fieldsLocked}
            items={ENDPOINT_PROTOCOLS.map((value) => ({
              value,
              label: formatEndpointProtocol(value, t),
            }))}
            value={protocol}
            onValueChange={(value) => {
              const nextProtocol = String(value) as EndpointProtocol;
              setProtocol(nextProtocol);
              const matchedPresetUrl = preset?.protocolOptions.find(
                (opt) => opt.protocol === nextProtocol
              )?.baseUrl;
              if (matchedPresetUrl) setBaseUrl(matchedPresetUrl);
            }}
          >
            <Select.Trigger size="small" aria-labelledby={`${fieldId}-protocol`}>
              <Select.Value />
            </Select.Trigger>
            <Select.Content align="end">
              {ENDPOINT_PROTOCOLS.map((value) => (
                <Select.Item key={value} value={value}>
                  {formatEndpointProtocol(value, t)}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        </div>
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.url')}</span>
          <Input
            size="small"
            type="url"
            disabled={busy || fieldsLocked}
            aria-invalid={urlInvalid || undefined}
            aria-describedby={urlInvalid ? `${fieldId}-url-error` : undefined}
            value={baseUrl}
            onValueChange={(value) => setBaseUrl(normalizeEndpointBaseUrlInput(value))}
          />
          {urlInvalid ? (
            <span id={`${fieldId}-url-error`} {...stylex.props(parts.error)} role="alert">
              {t('lodyAgentConnections.invalidUrl', 'Enter a valid http:// or https:// URL.')}
            </span>
          ) : null}
        </label>
        {canAuthMode ? (
          <label {...stylex.props(ps.field)}>
            <span {...stylex.props(ps.fieldLabel)}>
              {t('harness.endpoint.authModeLabel', 'Authentication')}
            </span>
            <Select.Root
              disabled={busy || fieldsLocked}
              items={ENDPOINT_AUTH_MODES.map((value) => ({ value, label: authModeLabel(value) }))}
              value={authMode}
              onValueChange={(value) => setAuthMode(String(value) as EndpointAuthMode)}
            >
              <Select.Trigger size="small">
                <Select.Value />
              </Select.Trigger>
              <Select.Content align="end">
                {ENDPOINT_AUTH_MODES.map((value) => (
                  <Select.Item key={value} value={value}>
                    {authModeLabel(value)}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </label>
        ) : null}
        {allowInitialModels && showManualModels ? (
          <label {...stylex.props(ps.field)}>
            <span {...stylex.props(ps.fieldLabel)}>
              {t('harness.endpoint.modelsOptional', 'Model IDs (optional)')}
            </span>
            <Input
              size="small"
              disabled={busy || fieldsLocked}
              value={modelsText}
              placeholder={t(
                'harness.endpoint.modelsPlaceholder',
                'Auto-discover, or e.g. gpt-4.1, deepseek-chat'
              )}
              onValueChange={(value) => setModelsText(value)}
            />
          </label>
        ) : null}
      </div>
      {allowInitialModels && !showManualModels ? (
        <div>
          <button
            type="button"
            {...stylex.props(parts.link)}
            disabled={busy || fieldsLocked}
            onClick={() => setShowManualModels(true)}
          >
            <Plus size={11} /> {t('harness.endpoint.addManualModels', 'Specify model IDs manually')}
          </button>
        </div>
      ) : null}

      <div {...stylex.props(ps.endpointFoot)}>
        <span {...stylex.props(parts.provMeta)}>{busy ? t('harness.endpoint.writing') : hint}</span>
        {error ? (
          <span {...stylex.props(parts.error)} role="alert">
            {error}
          </span>
        ) : null}
        <div {...stylex.props(ps.endpointActions)}>
          <Button size="sm" variant="ghost" type="button" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" variant="primary" type="submit" disabled={!valid || busy || disabled}>
            {busy ? (
              <>
                <Spinner size={12} /> {busyLabel}
              </>
            ) : (
              submitLabel
            )}
          </Button>
        </div>
      </div>
    </form>
  );
}

/* ── models ────────────────────────────────────────────────────────────── */

/** Shown on a control Lody Agent has no setting for yet: visible, not editable. */
function Unsupported() {
  const { t } = useTranslation();
  return (
    <span {...stylex.props(parts.tag)}>
      {t('harness.common.unsupportedByAgent', 'Not supported by Lody Agent yet')}
    </span>
  );
}

/** Why the selected device did not take a write, in the words the Agent editor already uses. */
function writeFailureReason(code: SessionDefaultsWriteFailureCode | undefined, t: TFunction) {
  switch (code) {
    case 'conflict':
      return t(
        'harness.defaults.writeConflict',
        'Another device changed this Agent at the same time. Retry to write the setting to it.'
      );
    case 'not-found':
      return t('settings.agent.machineOwned.notFound', 'This Agent no longer exists.');
    case 'invalid':
      return t(
        'settings.agent.machineOwned.invalid',
        'The machine did not accept these settings. Check the values and try again.'
      );
    case 'unavailable':
      return t(
        'settings.agent.machineOwned.unavailable',
        'The machine did not answer. Check that it is online and runs a current version of Lody, then try again.'
      );
    default:
      return t('harness.defaults.writeUnknown', 'The change did not reach it. Try again.');
  }
}

function WriteFailureNotice({
  failure,
  onRetry,
}: {
  failure: SessionDefaultsWriteFailure;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <NoticeBanner
      tone="danger"
      role="alert"
      title={t('harness.defaults.saveFailedOne', 'Could not save this setting on {{device}}.', {
        device: failure.device,
      })}
      action={
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t('common.retry', 'Retry')}
        </Button>
      }
    >
      {writeFailureReason(failure.code, t)}
    </NoticeBanner>
  );
}

/** Where a write stands: transient saves ride the bottom-right harness toast. */
function DefaultsStatus({ defaults, loading }: { defaults: SessionDefaults; loading?: boolean }) {
  const { t } = useTranslation();
  useHarnessSavingToast(defaults.saving, Boolean(defaults.writeFailure));
  if (!defaults.available && loading) return null;
  if (!defaults.available) {
    return (
      <NoticeBanner tone="neutral">
        {t(
          'harness.defaults.notSetup',
          'Lody Agent is not set up on this device yet, so there is nothing to save to.'
        )}
      </NoticeBanner>
    );
  }
  if (defaults.writeFailure) {
    return <WriteFailureNotice failure={defaults.writeFailure} onRetry={defaults.retry} />;
  }
  return null;
}

export function ModelsPanel() {
  const { t } = useTranslation();
  const { status } = useSorbetState();
  const { machine } = useHarnessMachine();
  const capabilities = useDeviceCapabilities();
  const defaults = useSessionDefaults();
  const host = useHostSettings();
  const machineName =
    machine?.name || machine?.id || t('harness.device.thisMachine', 'this machine');
  // The Host's child-agent default, drawn through the pool's own selector:
  // a stored reference resolves by its real providerId/modelId pair, never by
  // splitting the encoded selector, whose segments are percent-encoded.
  const storedChild = host.settings?.defaultChildModel;
  const childPoolEntry = storedChild
    ? capabilities.models.find(
        (model) =>
          model.providerId === storedChild.providerId && model.modelId === storedChild.modelId
      )
    : undefined;
  const childModelId = storedChild
    ? (childPoolEntry?.id ?? `${storedChild.providerId}/${storedChild.modelId}`)
    : '';
  const [hostError, setHostError] = useState<string | null>(null);
  useHarnessSavingToast(host.saving, Boolean(hostError));
  const setChildModel = (id: string | null) => {
    setHostError(null);
    const entry = id === null ? undefined : capabilities.models.find((model) => model.id === id);
    const patch =
      id === null
        ? { defaultChildModel: null }
        : {
            defaultChildModel:
              entry?.providerId && entry.modelId
                ? { providerId: entry.providerId, modelId: entry.modelId }
                : { providerId: id, modelId: id },
          };
    void host.update(patch).catch(() => {
      setHostError(t('harness.defaults.saveFailed', 'Could not save this setting.'));
    });
  };
  const effortOption =
    capabilities.effortOption?.type === 'select' && capabilities.effortOption.options.length
      ? capabilities.effortOption
      : null;
  // A stored rung the agent does not advertise selects nothing rather than
  // pointing at the wrong one.
  const effortValue =
    effortOption && effortOption.options.some((option) => option.value === defaults.values.effort)
      ? (defaults.values.effort ?? null)
      : null;

  if (!capabilities.models.length) {
    if (capabilities.status === 'loading') {
      return (
        <div {...stylex.props(parts.panel)}>
          <SkeletonRows
            count={3}
            label={t('harness.models.loading', 'Reading available models from {{name}}…', {
              name: machineName,
            })}
          />
        </div>
      );
    }
    return (
      <div {...stylex.props(parts.panel)}>
        <div {...stylex.props(parts.emptyInline)}>
          {storeMirrored({ status })
            ? t('harness.models.emptyMirrored', 'This machine has no models to read yet.')
            : storeUnreadable({ status })
              ? t(
                  'harness.models.emptyUnreadable',
                  'Models on this machine cannot be read from this app.'
                )
              : t(
                  'harness.models.emptyConnectFirst',
                  'Connect a provider first — the models it offers will show up here.'
                )}
        </div>
      </div>
    );
  }

  const mainLabel = t('harness.models.mainTitle', 'Main model');
  const subagentLabel = t('harness.models.subagentTitle', 'Subagent model');
  const effortLabel = t('harness.models.effortTitle', 'Reasoning effort');

  return (
    <div {...stylex.props(parts.panel)}>
      <DefaultsStatus defaults={defaults} loading={capabilities.status === 'loading'} />
      {hostError ? (
        <NoticeBanner tone="danger" role="alert">
          {hostError}
        </NoticeBanner>
      ) : null}
      <div {...stylex.props(parts.rows)}>
        <Row
          title={mainLabel}
          hint={t(
            'harness.models.mainHint',
            'New conversations start on this model. You can still switch in the composer.'
          )}
        >
          <ModelSelect
            label={mainLabel}
            value={defaults.values.mainModel ?? ''}
            disabled={!defaults.available}
            onChange={(id) => {
              if (id !== null) void defaults.set('mainModel', id);
            }}
          />
        </Row>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title={subagentLabel}
            hint={t(
              'harness.models.subagentHint',
              'Searches, summarises and runs parallel tasks. Saved on this machine.'
            )}
            badge={!host.supported && host.status !== 'loading' ? <Unsupported /> : undefined}
          >
            <ModelSelect
              label={subagentLabel}
              value={childModelId}
              placeholder={t('harness.models.subagentPlaceholder', 'Same as the main model')}
              clearLabel={t('harness.models.subagentPlaceholder', 'Same as the main model')}
              clearDisabled={!host.clearSupported}
              disabled={!host.supported || !host.settings}
              onChange={setChildModel}
            />
          </Row>
        </div>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title={effortLabel}
            hint={
              effortOption
                ? t(
                    'harness.models.effortHint',
                    'Where new conversations start; higher thinks longer, slower and costlier.'
                  )
                : t('harness.models.effortNotAdvertised', 'Not advertised by this agent.')
            }
          >
            <Segmented
              label={effortLabel}
              value={effortValue}
              onChange={(value) => void defaults.set('effort', value)}
              disabled={!effortOption || !defaults.available}
              options={
                effortOption
                  ? effortOption.options.map((option) => ({
                      id: option.value,
                      label: option.name,
                    }))
                  : [
                      { id: 'low', label: t('harness.models.effortLow', 'Low') },
                      { id: 'medium', label: t('harness.models.effortMedium', 'Medium') },
                      { id: 'high', label: t('harness.models.effortHigh', 'High') },
                    ]
              }
            />
          </Row>
        </div>
      </div>
    </div>
  );
}

/**
 * The model picker, in the shape the harness drew it: a mark and a detail on
 * the closed control, then one group per provider the models name. The pool is
 * the agent's real list — its model select when it advertises one, else the
 * probe's model list — so an option's own group becomes the provider group,
 * and ungrouped ids are read back to the catalogue's providers by prefix.
 */
function ModelSelect({
  label,
  value,
  onChange,
  disabled,
  placeholder,
  clearLabel,
  clearDisabled,
}: {
  label: string;
  value: string;
  onChange: (id: string | null) => void;
  disabled?: boolean;
  placeholder?: string;
  clearLabel?: string;
  clearDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const { models } = useDeviceCapabilities();
  const { authenticationMethods, customs, accounts } = useSorbetState();
  const fallbackGroupLabel = t('harness.nav.models', 'Models');
  const groups = useMemo(
    () =>
      modelGroups(models, fallbackGroupLabel, authenticationMethods, customs, accounts).map(
        (group) => ({
          key: group.key,
          label: group.label,
          options: group.models.map((model) => ({
            value: model.id,
            label: model.name,
            model,
            group,
          })),
        })
      ),
    [accounts, authenticationMethods, customs, fallbackGroupLabel, models]
  );
  const mark = ({ group }: ModelOption, size: number) =>
    group.provider ? <ProviderMark provider={group.provider} size={size} /> : null;
  const meta = ({ model }: ModelOption) =>
    model.meta ? <span {...stylex.props(ps.modelMeta)}>{model.meta}</span> : undefined;

  return (
    <SearchableSelect
      ariaLabel={label}
      size="small"
      align="end"
      value={value || null}
      disabled={disabled}
      placeholder={placeholder ?? t('harness.models.selectPlaceholder', 'Select a model')}
      clearLabel={clearLabel}
      clearDisabled={clearDisabled}
      onChange={onChange}
      groups={groups}
      searchText={modelOptionSearchText}
      searchPlaceholder={t('chat.runConfig.modelSearchPlaceholder', 'Search models')}
      emptyText={t('chat.runConfig.modelSearchEmpty', 'No models match')}
      renderValue={(option) => (
        <span {...stylex.props(ps.modelValue)}>
          {mark(option, 16)}
          <span {...stylex.props(ps.modelName)}>{option.label}</span>
          {meta(option)}
        </span>
      )}
      renderOption={(option) => (
        <>
          {mark(option, 14)}
          {option.label}
        </>
      )}
      optionEndContent={meta}
    />
  );
}

type ModelOption = { value: string; label: string; model: HarnessModel; group: ModelGroup };

const modelOptionSearchText = ({ group }: ModelOption) => [group.label, group.vendor];

/**
 * Which catalogue provider a model belongs to. The control's own rows know
 * their `providerId` — the endpoint's id for a custom gateway, where the
 * selector's first segment is a vendor prefix (`opencode-go/…`) and must not
 * be read as a provider. Legacy ACP-folded entries without one fall back to
 * the selector's prefix. Custom endpoints never join `providerRows`, so they
 * resolve from the harness store with their own name.
 */
const modelProvider = (
  model: HarnessModel,
  authenticationMethods: AuthenticationMethod[],
  customs: CustomProvider[],
  accounts: readonly ProviderAccount[] = []
): Provider | undefined => {
  const owner = model.providerId ?? (model.id.includes('/') ? model.id.split('/')[0] : undefined);
  if (!owner) return undefined;
  const row = providerRows(authenticationMethods, [], [], [], accounts).find(
    (provider) => provider.id === owner
  );
  if (row) return row;
  const account = accounts.find((entry) => entry.id === owner);
  if (account) {
    return {
      ...providerAppearance(owner, account.name),
      kind: 'subscription' as const,
      methods: [],
    };
  }
  const methodMatch = authenticationMethods.find(
    (method) => !method.isCustom && method.providerId === owner
  );
  if (methodMatch) {
    return {
      ...providerAppearance(owner, methodMatch.providerName || owner),
      kind: methodMatch.type === 'oauth' ? ('subscription' as const) : ('token' as const),
      methods: [],
    };
  }
  const custom = customs.find((endpoint) => endpoint.id === owner);
  return custom
    ? { ...providerAppearance(owner, custom.name), kind: 'custom' as const, methods: [] }
    : undefined;
};

/**
 * The vendor a gateway-served model id names (`opencode-go` in
 * `opencode-go/deepseek-v4.1-flash`). Only meaningful as a sub-group when one
 * endpoint serves several vendors; a single-vendor endpoint stays one group
 * under its own name.
 */
const modelVendor = (model: HarnessModel): string | undefined => {
  const id = model.modelId ?? '';
  const slash = id.indexOf('/');
  return slash > 0 ? id.slice(0, slash) : undefined;
};

export interface ModelGroup {
  key: string;
  label: string;
  vendor?: string;
  provider?: Provider;
  models: HarnessModel[];
}

/** The select's groups, in pool order: real group names first, catalogue providers, then the rest. */
export function modelGroups(
  models: HarnessModel[],
  fallbackLabel: string,
  authenticationMethods: AuthenticationMethod[],
  customs: CustomProvider[],
  accounts: readonly ProviderAccount[] = []
): ModelGroup[] {
  // Whether each provider's pool mixes vendors decides if the vendor earns a
  // sub-group of its own; counting first keeps single-vendor endpoints simple.
  const providerVendors = new Map<string, Set<string>>();
  for (const model of models) {
    if (model.group) continue;
    const provider = modelProvider(model, authenticationMethods, customs, accounts);
    const vendor = modelVendor(model);
    if (!provider || !vendor) continue;
    const vendors = providerVendors.get(provider.id) ?? new Set<string>();
    vendors.add(vendor);
    providerVendors.set(provider.id, vendors);
  }
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    const provider = model.group
      ? undefined
      : modelProvider(model, authenticationMethods, customs, accounts);
    const vendor =
      provider && (providerVendors.get(provider.id)?.size ?? 0) > 1
        ? modelVendor(model)
        : undefined;
    const key =
      model.group ?? (provider ? `${provider.id}${vendor ? `:${vendor}` : ''}` : 'models');
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label:
          model.group ??
          (provider ? (vendor ? `${provider.name} · ${vendor}` : provider.name) : fallbackLabel),
        vendor,
        provider: model.group || vendor ? undefined : provider,
        models: [],
      };
      groups.set(key, group);
    }
    group.models.push(model);
  }
  return [...groups.values()];
}

/* ── plugins ───────────────────────────────────────────────────────────── */

function builtinPlugins(t: TFunction) {
  return [
    {
      id: 'plan-mode',
      name: t('harness.plugins.planMode', 'Plan mode'),
      body: t(
        'harness.plugins.planModeBody',
        'Inspects your project read-only and drafts an implementation plan before editing.'
      ),
      perConversation: true,
    },
    {
      id: 'prompt-suggestion',
      name: t('harness.plugins.promptSuggestions', 'Prompt suggestions'),
      body: t(
        'harness.plugins.promptSuggestionsBody',
        'Suggests what to ask next after each turn.'
      ),
      perConversation: true,
    },
    {
      id: 'codemode',
      name: t('harness.plugins.codemode', 'CodeMode'),
      body: t(
        'harness.plugins.codemodeBody',
        'Lets the agent chain tool calls in one script instead of one call per step.'
      ),
      perConversation: false,
    },
    {
      id: 'web-search',
      name: t('harness.plugins.webSearch', 'Web search'),
      body: t(
        'harness.plugins.webSearchBody',
        'Searches documentation and public web pages directly when needed.'
      ),
      perConversation: false,
    },
  ];
}

/**
 * What a new conversation starts with besides the model: the workspace's MCP
 * servers attached by default on the selected device, and the plugins Lody
 * Agent brings itself.
 */
export function PluginsPanel() {
  const { t } = useTranslation();
  const { servers, synced } = useWorkspaceMcpCatalog();
  const { device } = useActiveDevice();
  const deviceMachineId = device ? (device.id as MachineId) : null;
  const defaults = useScopedMcpDefaults(servers, deviceMachineId);
  const [error, setError] = useState('');
  useHarnessSavingToast(defaults.saving, Boolean(error));

  const toggle = async (server: WorkspaceMcpServerMeta, enabledByDefault: boolean) => {
    setError('');
    try {
      await defaults.setServerDefault(server, enabledByDefault);
    } catch {
      setError(
        t('harness.plugins.updateFailed', 'Could not update {{name}}.', { name: server.name })
      );
    }
  };

  const canToggle = !defaults.saving && defaults.canManage && defaults.status === 'ready';

  return (
    <div {...stylex.props(parts.panel)}>
      <section {...stylex.props(ps.plugroup)}>
        <header {...stylex.props(ps.plugroupHead)}>
          <h4 {...stylex.props(ps.plugroupTitle)}>
            {t('harness.plugins.mcpTitle', 'MCP servers')}
          </h4>
          <span {...stylex.props(ps.plugroupHint)}>
            {deviceMachineId
              ? t('harness.plugins.mcpHintDevice', 'Attached to new conversations · {{device}}', {
                  device: defaults.machine?.name || device?.name || deviceMachineId,
                })
              : t(
                  'harness.plugins.mcpHintWorkspace',
                  'Attached to new conversations · whole workspace'
                )}
          </span>
        </header>
        {error ? (
          <NoticeBanner tone="danger" role="alert">
            {error}
          </NoticeBanner>
        ) : null}
        {servers.length ? (
          <div {...stylex.props(ps.plugs)}>
            {servers.map((server) => {
              const on = defaults.isDefaultEnabled(server.id);
              return (
                <div
                  key={server.id}
                  {...stylex.props(ps.plug, !canToggle && ps.plugStatic, on && ps.plugOn)}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest('button, input, a, [role="switch"]'))
                      return;
                    if (canToggle) void toggle(server, !on);
                  }}
                >
                  <div {...stylex.props(ps.plugText)}>
                    <b {...stylex.props(ps.plugName)}>
                      <bdi dir="auto">{server.name}</bdi>
                      <span {...stylex.props(parts.tag)}>
                        {server.transport === 'http'
                          ? 'HTTP'
                          : t('harness.plugins.transportLocal', 'Local')}
                      </span>
                    </b>
                    <span {...stylex.props(ps.plugBody)}>
                      {describeMcpServer(server) ||
                        t('harness.plugins.noDescription', 'No description.')}
                    </span>
                  </div>
                  <div {...stylex.props(ps.plugSide)}>
                    <Switch
                      label={t('harness.plugins.attachDefaultAria', 'Attach {{name}} by default', {
                        name: server.name,
                      })}
                      checked={on}
                      disabled={!canToggle}
                      onChange={(value) => void toggle(server, value)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div {...stylex.props(parts.emptyInline)}>
            {synced
              ? t(
                  'harness.plugins.emptyMcp',
                  'No MCP servers in this workspace yet. Add one in Settings › MCP.'
                )
              : t('harness.plugins.readingMcp', 'Reading this workspace’s MCP servers…')}
          </div>
        )}
      </section>

      <ExternalPluginsSection />

      <section {...stylex.props(ps.plugroup)}>
        <header {...stylex.props(ps.plugroupHead)}>
          <h4 {...stylex.props(ps.plugroupTitle)}>
            {t('harness.plugins.builtinTitle', 'Built into Lody Agent')}
          </h4>
          <span {...stylex.props(ps.plugroupHint)}>
            {t('harness.plugins.builtinHint', 'On in every conversation')}
          </span>
        </header>
        <div {...stylex.props(ps.plugs)}>
          {builtinPlugins(t).map((plugin) => (
            <div key={plugin.id} {...stylex.props(ps.plug, ps.plugStatic, ps.plugOn)}>
              <div {...stylex.props(ps.plugText)}>
                <b {...stylex.props(ps.plugName)}>
                  {plugin.name}
                  <span {...stylex.props(parts.tag)}>
                    {plugin.perConversation
                      ? t('harness.plugins.setPerConversation', 'Set per conversation')
                      : t('harness.plugins.alwaysAvailable', 'Always available')}
                  </span>
                </b>
                <span {...stylex.props(ps.plugBody)}>{plugin.body}</span>
              </div>
              <div {...stylex.props(ps.plugSide)}>
                <Switch label={plugin.name} checked disabled onChange={() => {}} />
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function pluginSourceLabel(sourceId: string, t: TFunction): string {
  switch (sourceId) {
    case 'pi-user':
      return t('harness.plugins.sourcePiUser', 'Pi user');
    case 'pi-workspace':
      return t('harness.plugins.sourcePiWorkspace', 'Pi workspace');
    case 'primary':
      return t('harness.plugins.sourcePrimary', 'Lody Agent dir');
    default:
      return sourceId;
  }
}

function pluginFormatDescription(format: SorbetScannedPluginEntry['format'], t: TFunction): string {
  switch (format) {
    case 'sorbet-directory':
      return t('harness.plugins.formatSorbetDir', 'Lody Agent directory plugin');
    case 'pi-package':
      return t('harness.plugins.formatPiPackage', 'Pi extension package');
    case 'pi-bare-directory':
      return t('harness.plugins.formatPiBareDir', 'Pi directory extension');
    case 'pi-single-file':
      return t('harness.plugins.formatPiSingleFile', 'Pi single-file extension');
    case 'pi-skills':
      return t('harness.plugins.formatPiSkills', 'Pi skills package');
  }
}

function formatCompatibilityFilePath(filePath: string, pluginPath: string): string {
  const normalizedPlugin = pluginPath.replace(/[\\/]+$/, '');
  if (
    normalizedPlugin &&
    filePath.startsWith(normalizedPlugin) &&
    (filePath[normalizedPlugin.length] === '/' || filePath[normalizedPlugin.length] === '\\')
  ) {
    return filePath.slice(normalizedPlugin.length + 1);
  }
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function PluginCompatibilityBadge({
  entry,
  isDegraded,
  t,
}: {
  entry: SorbetScannedPluginEntry;
  isDegraded: boolean;
  t: TFunction;
}) {
  const compatibility = entry.compatibility;
  const degradedSurfaces = compatibility?.degradedSurfaces ?? [];
  const unverifiedReasons = compatibility?.unverifiedReasons ?? [];
  const badgeLabel = isDegraded
    ? t('harness.plugins.statusDegraded', 'Degraded')
    : t('harness.plugins.statusReady', 'Ready');

  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={150}
        closeDelay={120}
        render={
          <button
            type="button"
            onClick={(event) => event.stopPropagation()}
            {...stylex.props(
              parts.tag,
              isDegraded ? parts.tagWarn : parts.tagOk,
              ps.plugBadgeTrigger,
              !isDegraded && ps.plugBadgeTriggerNeutral
            )}
          />
        }
      >
        {isDegraded ? (
          <AlertTriangle size={11} strokeWidth={2} absoluteStrokeWidth aria-hidden="true" />
        ) : (
          <Info size={11} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
        )}
        {badgeLabel}
      </Popover.Trigger>
      <Popover.Content
        side="bottom"
        align="start"
        maxWidth="min(380px, calc(100vw - 24px))"
        maxHeight={300}
        onClick={(event) => event.stopPropagation()}
      >
        <div {...stylex.props(ps.plugCompatPopover)}>
          <div {...stylex.props(ps.plugCompatHead)}>
            <span {...stylex.props(ps.plugCompatTitle)}>
              {degradedSurfaces.length > 0 ? (
                <AlertTriangle
                  size={12}
                  strokeWidth={2}
                  absoluteStrokeWidth
                  aria-hidden="true"
                  {...stylex.props(ps.plugCompatTitleIcon)}
                />
              ) : (
                <Info
                  size={12}
                  strokeWidth={1.75}
                  absoluteStrokeWidth
                  aria-hidden="true"
                  {...stylex.props(ps.plugCompatTitleIconNeutral)}
                />
              )}
              {degradedSurfaces.length > 0
                ? t('harness.plugins.compatDegradedHeading', '{{count}} degraded Pi surface(s)', {
                    count: degradedSurfaces.length,
                  })
                : t(
                    'harness.plugins.compatUnverifiedHeading',
                    'Static check could not verify all calls'
                  )}
            </span>
            {compatibility ? (
              <span {...stylex.props(ps.plugCompatSource)}>
                {compatibility.source === 'observed'
                  ? t('harness.plugins.compatSourceObserved', 'Observed at runtime')
                  : t('harness.plugins.compatSourceStatic', 'Static preflight')}
              </span>
            ) : null}
          </div>

          {degradedSurfaces.length > 0 ? (
            <ul {...stylex.props(ps.plugCompatList)}>
              {degradedSurfaces.map((surface, index) => (
                <li
                  key={`${entry.entryId}-${surface.code}-${surface.surface}-${index}`}
                  {...stylex.props(ps.plugCompatRow)}
                >
                  <div {...stylex.props(ps.plugCompatRowHead)}>
                    <code {...stylex.props(ps.plugCompatSurface)}>{surface.surface}</code>
                    {surface.filePath ? (
                      <span {...stylex.props(ps.plugCompatFile)} title={surface.filePath}>
                        {formatCompatibilityFilePath(surface.filePath, entry.path)}
                      </span>
                    ) : null}
                  </div>
                  <span {...stylex.props(ps.plugCompatMsg)}>{surface.message}</span>
                </li>
              ))}
            </ul>
          ) : null}

          {unverifiedReasons.length > 0 ? (
            <div
              {...stylex.props(
                ps.plugCompatUnverified,
                degradedSurfaces.length === 0 && ps.plugCompatUnverifiedStandalone
              )}
            >
              {degradedSurfaces.length > 0 ? (
                <span {...stylex.props(ps.plugCompatUnverifiedLabel)}>
                  {t('harness.plugins.compatUnverifiedLabel', 'Also unverified')}
                </span>
              ) : null}
              {unverifiedReasons.map((reason, index) => (
                <span key={`${entry.entryId}-unverified-${index}`}>{reason}</span>
              ))}
            </div>
          ) : null}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

function ExternalPluginsSection() {
  const { t } = useTranslation();
  const { machine } = useHarnessMachine();
  const plugins = useSorbetPlugins();
  const [actionError, setActionError] = useState('');
  const machineName =
    machine?.name || machine?.id || t('harness.device.thisMachine', 'this machine');

  const scan = plugins.scan;
  const piUserEnabled =
    scan?.sources.find((source) => source.kind === 'pi-user')?.enabled ??
    scan?.config.discovery?.piUser ??
    true;
  const piWorkspaceEnabled =
    scan?.sources.find((source) => source.kind === 'pi-workspace')?.enabled ??
    scan?.config.discovery?.piWorkspace ??
    true;

  const entryIds = useMemo(
    () => new Set((scan?.entries ?? []).map((entry) => entry.entryId)),
    [scan?.entries]
  );
  const sourceDiagnostics = useMemo(
    () =>
      (scan?.diagnostics ?? []).filter(
        (diagnostic) => !diagnostic.entryId || !entryIds.has(diagnostic.entryId)
      ),
    [entryIds, scan?.diagnostics]
  );

  const toggleDiscovery = async (key: 'piUser' | 'piWorkspace', next: boolean) => {
    setActionError('');
    try {
      await plugins.updateConfig({
        discovery: {
          piUser: key === 'piUser' ? next : piUserEnabled,
          piWorkspace: key === 'piWorkspace' ? next : piWorkspaceEnabled,
        },
      });
    } catch {
      setActionError(
        t('harness.plugins.discoveryUpdateFailed', 'Could not update plugin discovery settings.')
      );
    }
  };

  const toggleEntry = async (entry: SorbetScannedPluginEntry, next: boolean) => {
    setActionError('');
    try {
      await plugins.configureEntry({ entryId: entry.entryId, enabled: next });
    } catch {
      setActionError(
        t('harness.plugins.updateFailed', 'Could not update {{name}}.', { name: entry.name })
      );
    }
  };

  return (
    <section {...stylex.props(ps.plugroup)}>
      <header {...stylex.props(ps.plugroupHead)}>
        <h4 {...stylex.props(ps.plugroupTitle)}>
          {t('harness.plugins.externalTitle', 'External & Pi plugins')}
        </h4>
        <span {...stylex.props(ps.plugroupHint)}>
          {t('harness.plugins.externalHint', 'Scanned on {{device}}', { device: machineName })}
        </span>
        {plugins.supported ? (
          <div {...stylex.props(ps.plugroupActions)}>
            <Button
              size="sm"
              variant="secondary"
              disabled={plugins.rescanning || plugins.status === 'loading'}
              onClick={plugins.rescan}
            >
              {plugins.rescanning ? <Spinner size={12} /> : <RefreshCw size={12} />}{' '}
              {t('harness.plugins.scanAction', 'Scan')}
            </Button>
          </div>
        ) : null}
      </header>

      {actionError ? (
        <NoticeBanner tone="danger" role="alert">
          {actionError}
        </NoticeBanner>
      ) : null}

      {plugins.status === 'loading' ? (
        <SkeletonRows
          count={2}
          label={t(
            'harness.plugins.scanningExternal',
            'Scanning Lody Agent and Pi plugins on {{device}}…',
            {
              device: machineName,
            }
          )}
        />
      ) : !plugins.supported ? (
        <NoticeBanner tone="neutral">
          {machine?.name
            ? t(
                'harness.plugins.externalUpdateRequired',
                'Update Lody on {{name}} to scan and configure external Lody Agent and Pi plugins.',
                { name: machine.name }
              )
            : t(
                'harness.plugins.externalUnavailable',
                'External plugin scanning is unavailable on this device.'
              )}
        </NoticeBanner>
      ) : plugins.status === 'error' && !scan ? (
        <NoticeBanner
          tone="danger"
          action={
            <Button size="sm" variant="secondary" onClick={plugins.rescan}>
              <RefreshCw size={12} /> {t('common.retry', 'Retry')}
            </Button>
          }
        >
          {t('harness.plugins.scanFailed', 'Could not scan external plugins on this device.')}
        </NoticeBanner>
      ) : scan ? (
        <>
          <div {...stylex.props(parts.rows)}>
            <Row
              title={t('harness.plugins.discoverPiUser', 'Discover Pi user extensions')}
              hint={t(
                'harness.plugins.discoverPiUserHint',
                'Scan ~/.pi/agent/extensions for opt-in Pi plugins.'
              )}
            >
              <Switch
                label={t('harness.plugins.discoverPiUser', 'Discover Pi user extensions')}
                checked={piUserEnabled}
                onChange={(next) => void toggleDiscovery('piUser', next)}
              />
            </Row>
            <div {...stylex.props(parts.listRuled)}>
              <Row
                title={t('harness.plugins.discoverPiWorkspace', 'Discover Pi workspace extensions')}
                hint={t(
                  'harness.plugins.discoverPiWorkspaceHint',
                  'Allow sessions to scan .pi/extensions inside their workspace.'
                )}
              >
                <Switch
                  label={t(
                    'harness.plugins.discoverPiWorkspace',
                    'Discover Pi workspace extensions'
                  )}
                  checked={piWorkspaceEnabled}
                  onChange={(next) => void toggleDiscovery('piWorkspace', next)}
                />
              </Row>
            </div>
          </div>

          {sourceDiagnostics.length > 0 ? (
            <NoticeBanner
              tone={sourceDiagnostics.some((d) => d.severity === 'error') ? 'danger' : 'warning'}
              title={t('harness.plugins.sourceDiagnosticsTitle', 'Plugin directory diagnostics')}
            >
              <div {...stylex.props(ps.plugList)}>
                {sourceDiagnostics.map((diagnostic, index) => (
                  <div
                    key={`${diagnostic.code}-${diagnostic.path ?? index}`}
                    {...stylex.props(
                      ps.plugDiagRow,
                      diagnostic.severity === 'error' ? ps.plugDiagError : ps.plugDiagWarn
                    )}
                  >
                    <span {...stylex.props(ps.plugDiagCode)}>{diagnostic.code}</span>
                    <span>{diagnostic.message}</span>
                  </div>
                ))}
              </div>
            </NoticeBanner>
          ) : null}

          {scan.entries.length > 0 ? (
            <div {...stylex.props(ps.plugList)}>
              {scan.entries.map((entry) => {
                const errors = entry.diagnostics.filter((d) => d.severity === 'error');
                const warnings = entry.diagnostics.filter((d) => d.severity === 'warning');
                const compatibility = entry.compatibility;
                const degradedSurfaces = compatibility?.degradedSurfaces ?? [];
                const unverifiedReasons = compatibility?.unverifiedReasons ?? [];
                const hasCompatibilityDetails =
                  degradedSurfaces.length > 0 || unverifiedReasons.length > 0;
                const isInvalid = entry.status === 'invalid' || errors.length > 0;
                const isDegraded =
                  !isInvalid && (entry.status === 'degraded' || degradedSurfaces.length > 0);
                // Avoid repeating warning diagnostics that are already represented
                // in the structured compatibility degraded-surfaces list.
                const surfaceDiagnosticKeys = new Set(
                  degradedSurfaces.map((surface) => `${surface.code}\u0000${surface.message}`)
                );
                const extraDiagnostics = entry.diagnostics.filter(
                  (diagnostic) =>
                    diagnostic.severity === 'error' ||
                    !surfaceDiagnosticKeys.has(`${diagnostic.code}\u0000${diagnostic.message}`)
                );
                const checked = entry.configuredEnabled ?? entry.effectiveEnabled;
                const canToggleEntry = !isInvalid || checked;
                return (
                  <div
                    key={entry.entryId}
                    {...stylex.props(
                      ps.plug,
                      !canToggleEntry && ps.plugStatic,
                      entry.effectiveEnabled && !isDegraded && ps.plugOn,
                      isDegraded && ps.plugDegraded,
                      isInvalid && ps.plugInvalid
                    )}
                    onClick={(event) => {
                      if (
                        (event.target as HTMLElement).closest('button, input, a, [role="switch"]')
                      )
                        return;
                      if (canToggleEntry) void toggleEntry(entry, !checked);
                    }}
                  >
                    <div {...stylex.props(ps.plugText)}>
                      <b {...stylex.props(ps.plugName)}>
                        <span>
                          <bdi dir="auto">{entry.name}</bdi>
                        </span>
                        {entry.version && entry.version !== '0.0.0' ? (
                          <span {...stylex.props(parts.tag)}>v{entry.version}</span>
                        ) : null}
                        <span {...stylex.props(parts.tag)}>
                          {entry.ecosystem === 'pi'
                            ? 'Pi'
                            : t('harness.plugins.ecosystemNative', 'Lody Agent')}
                        </span>
                        <span {...stylex.props(parts.tag)}>
                          {pluginSourceLabel(entry.sourceId, t)}
                        </span>
                        {isInvalid ? (
                          <span {...stylex.props(parts.tag, parts.tagErr)}>
                            {t('harness.plugins.statusBlocked', 'Blocked')}
                          </span>
                        ) : isDegraded ? (
                          hasCompatibilityDetails ? (
                            <PluginCompatibilityBadge entry={entry} isDegraded t={t} />
                          ) : (
                            <span {...stylex.props(parts.tag, parts.tagWarn)}>
                              <AlertTriangle
                                size={11}
                                strokeWidth={2}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              {t('harness.plugins.statusDegraded', 'Degraded')}
                            </span>
                          )
                        ) : warnings.length > 0 ? (
                          <span {...stylex.props(parts.tag, parts.tagWarn)}>
                            {t('harness.plugins.statusWarning', 'Warning')}
                          </span>
                        ) : hasCompatibilityDetails ? (
                          <PluginCompatibilityBadge entry={entry} isDegraded={false} t={t} />
                        ) : (
                          <span {...stylex.props(parts.tag, parts.tagOk)}>
                            {t('harness.plugins.statusReady', 'Ready')}
                          </span>
                        )}
                      </b>
                      <span {...stylex.props(ps.plugBody)}>
                        {entry.description || pluginFormatDescription(entry.format, t)}
                      </span>
                      <div {...stylex.props(ps.plugMeta)}>
                        <span {...stylex.props(ps.plugPath)} title={entry.path}>
                          {entry.path}
                        </span>
                      </div>
                    </div>
                    <div
                      {...stylex.props(ps.plugSide)}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Switch
                        label={t('harness.plugins.toggleExternalAria', 'Enable {{name}}', {
                          name: entry.name,
                        })}
                        checked={checked}
                        disabled={!canToggleEntry}
                        onChange={(next) => void toggleEntry(entry, next)}
                      />
                    </div>
                    {extraDiagnostics.length > 0 ? (
                      <div
                        {...stylex.props(ps.plugDiags)}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {extraDiagnostics.map((diagnostic, index) => (
                          <div
                            key={`${entry.entryId}-${diagnostic.code}-${index}`}
                            {...stylex.props(
                              ps.plugDiagRow,
                              diagnostic.severity === 'error' ? ps.plugDiagError : ps.plugDiagWarn
                            )}
                          >
                            <span {...stylex.props(ps.plugDiagCode)}>
                              {diagnostic.severity === 'error'
                                ? t('harness.plugins.diagBlocking', 'Blocking')
                                : t('harness.plugins.diagWarning', 'Warning')}{' '}
                              ({diagnostic.code})
                            </span>
                            <span>{diagnostic.message}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div {...stylex.props(parts.emptyInline)}>
              {t(
                'harness.plugins.emptyExternal',
                'No external Lody Agent or Pi plugins found on this device.'
              )}
            </div>
          )}

          <p {...stylex.props(parts.footnote)}>
            {t(
              'harness.plugins.externalReloadNote',
              'Plugin changes take effect when starting or reloading a conversation.'
            )}
          </p>
        </>
      ) : null}
    </section>
  );
}

/* ── permissions ───────────────────────────────────────────────────────── */

export function localizeAutonomy(
  id: Autonomy,
  t: TFunction
): { title: string; body: string; example: string } {
  if (id === 'ask') {
    return {
      title: t('harness.permissions.askTitle', 'Ask first'),
      body: t('harness.permissions.askBody', 'Every edit and command waits for you.'),
      example: t('harness.permissions.askExample', 'Best for a new repo or a production box.'),
    };
  }
  if (id === 'smart') {
    return {
      title: t('harness.permissions.smartTitle', 'Automatic review'),
      body: t(
        'harness.permissions.smartBody',
        'Runs inside the workspace sandbox; a reviewer model approves each action instead of you.'
      ),
      example: t('harness.permissions.smartExample', 'Hands-off without leaving the workspace.'),
    };
  }
  return {
    title: t('harness.permissions.autoTitle', 'Full access'),
    body: t(
      'harness.permissions.autoBody',
      'No approvals and no sandbox: the agent can do whatever you can on this machine.'
    ),
    example: t(
      'harness.permissions.autoExample',
      'For throwaway machines and long background jobs.'
    ),
  };
}

/*
function localizeGuardedAction(id: string, fallback: string, t: TFunction): string {
  switch (id) {
    case 'push':
      return 'git push';
    case 'delete':
      return t('harness.permissions.guardDelete', 'Delete files');
    case 'install':
      return t('harness.permissions.guardInstall', 'Install packages');
    case 'send':
      return t('harness.permissions.guardSend', 'Send messages');
    case 'spend':
      return t('harness.permissions.guardSpend', 'Spend money');
    case 'deploy':
      return t('harness.permissions.guardDeploy', 'Deploy');
    default:
      return fallback;
  }
}
*/

/** Three gates, filled by how much runs without asking. */
function AutonomyGlyph({ level, active }: { level: Autonomy; active: boolean }) {
  const open = level === 'ask' ? 0 : level === 'smart' ? 2 : 3;
  return (
    <span {...stylex.props(ps.autoGlyph)} aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <i
          key={i}
          {...stylex.props(
            ps.autoGate,
            i < open ? ps.autoGateOpen : active && ps.autoGateClosedActive
          )}
        />
      ))}
    </span>
  );
}

export function PermissionsPanel() {
  const { t } = useTranslation();
  const { status } = useSorbetState();
  const { machine } = useHarnessMachine();
  const capabilities = useDeviceCapabilities();
  const defaults = useSessionDefaults();
  const host = useHostSettings();
  const [hostError, setHostError] = useState<string | null>(null);
  useHarnessSavingToast(host.saving, Boolean(hostError));
  const [addingDomain, setAddingDomain] = useState(false);
  const [domainInput, setDomainInput] = useState('');
  const machineName =
    machine?.name || machine?.id || t('harness.device.thisMachine', 'this machine');
  const sandboxUnavailable =
    defaults.autonomyOffered !== null &&
    defaults.autonomyOffered.has('auto') &&
    !defaults.autonomyOffered.has('smart');

  const runHostUpdate = (patch: Parameters<typeof host.update>[0]) => {
    setHostError(null);
    void host.update(patch).catch(() => {
      setHostError(t('harness.defaults.saveFailed', 'Could not save this setting.'));
    });
  };

  const current = defaults.values.autonomy;
  const autonomyRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const autonomyLabel = t('harness.permissions.autonomy', 'Autonomy');
  const reviewerLabel = t('harness.permissions.reviewerTitle', 'Reviewer model');
  const networkLabel = t('harness.permissions.network', 'Network');
  const allowedDomainsLabel = t('harness.permissions.allowedDomains', 'Allowed domains');

  const storedReviewer = host.settings?.approvalReviewer;
  const showReviewerRow =
    (current === 'smart' || Boolean(storedReviewer)) && capabilities.models.length > 0;
  const showNetworkRows = current !== 'auto';
  const reviewerPoolEntry = storedReviewer
    ? capabilities.models.find(
        (model) =>
          model.providerId === storedReviewer.providerId && model.modelId === storedReviewer.modelId
      )
    : undefined;
  const reviewerModelId = storedReviewer
    ? (reviewerPoolEntry?.id ?? `${storedReviewer.providerId}/${storedReviewer.modelId}`)
    : '';
  const setReviewerModel = (id: string | null) => {
    if (id === null) {
      runHostUpdate({ approvalReviewer: null });
      return;
    }
    const entry = capabilities.models.find((model) => model.id === id);
    runHostUpdate({
      approvalReviewer:
        entry?.providerId && entry.modelId
          ? { providerId: entry.providerId, modelId: entry.modelId }
          : { providerId: id, modelId: id },
    });
  };

  const networkMode = host.settings?.network?.mode ?? 'open';
  const allowedDomains = host.settings?.network?.allowedDomains ?? [];
  const commitDomain = () => {
    const trimmed = domainInput
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
    setDomainInput('');
    setAddingDomain(false);
    if (!trimmed || allowedDomains.includes(trimmed)) return;
    runHostUpdate({
      network: {
        mode: 'allowlist',
        allowedDomains: [...allowedDomains, trimmed],
        allowLocalBinding: host.settings?.network?.allowLocalBinding ?? true,
      },
    });
  };
  const removeDomain = (domain: string) => {
    const nextDomains = allowedDomains.filter((item) => item !== domain);
    runHostUpdate({
      network: {
        mode: 'allowlist',
        allowedDomains: nextDomains,
        allowLocalBinding: host.settings?.network?.allowLocalBinding ?? true,
      },
    });
  };

  return (
    <div {...stylex.props(parts.panel)}>
      <DefaultsStatus defaults={defaults} loading={status === 'loading'} />
      {hostError ? (
        <NoticeBanner tone="danger" role="alert">
          {hostError}
        </NoticeBanner>
      ) : null}
      {sandboxUnavailable ? (
        <NoticeBanner
          tone="warning"
          title={t(
            'harness.permissions.sandboxUnavailableTitle',
            'Sandbox unavailable on {{name}}',
            {
              name: machineName,
            }
          )}
        >
          {t(
            'harness.permissions.sandboxUnavailableBody',
            'OS sandboxing is unavailable on {{name}}, so sessions run without sandboxing and Automatic review is disabled. Install the missing system prerequisites on that machine to re-enable it.',
            { name: machineName }
          )}
        </NoticeBanner>
      ) : null}
      <div {...stylex.props(ps.sub)}>
        <span>{autonomyLabel}</span>
      </div>
      <div {...stylex.props(ps.auto)} role="radiogroup" aria-label={autonomyLabel}>
        {(() => {
          const enabledIndices = AUTONOMY.map((level, index) => ({
            level,
            index,
            enabled:
              defaults.available &&
              (!defaults.autonomyOffered || defaults.autonomyOffered.has(level.id)),
          })).filter((entry) => entry.enabled);
          const activeEnabled = enabledIndices.find((entry) => entry.level.id === current);
          const tabbableIndex = activeEnabled?.index ?? enabledIndices[0]?.index ?? -1;

          const handleAutonomyKeyDown = (
            currentIdx: number,
            event: ReactKeyboardEvent<HTMLButtonElement>
          ) => {
            if (enabledIndices.length === 0) return;
            const pos = enabledIndices.findIndex((entry) => entry.index === currentIdx);
            const basePos = pos >= 0 ? pos : 0;
            let nextEntry: (typeof enabledIndices)[number] | undefined;
            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
              event.preventDefault();
              nextEntry = enabledIndices[(basePos + 1) % enabledIndices.length];
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
              event.preventDefault();
              nextEntry =
                enabledIndices[(basePos - 1 + enabledIndices.length) % enabledIndices.length];
            } else if (event.key === 'Home') {
              event.preventDefault();
              nextEntry = enabledIndices[0];
            } else if (event.key === 'End') {
              event.preventDefault();
              nextEntry = enabledIndices[enabledIndices.length - 1];
            }
            if (nextEntry) {
              void defaults.set('autonomy', nextEntry.level.id);
              autonomyRefs.current[nextEntry.index]?.focus();
            }
          };

          return AUTONOMY.map((level, index) => {
            const active = current === level.id;
            const offered = !defaults.autonomyOffered || defaults.autonomyOffered.has(level.id);
            const enabled = offered && defaults.available;
            const copy = localizeAutonomy(level.id, t);
            return (
              <button
                key={level.id}
                ref={(node) => {
                  autonomyRefs.current[index] = node;
                }}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={enabled && index === tabbableIndex ? 0 : -1}
                disabled={!enabled}
                {...stylex.props(ps.autoCard, active && ps.autoCardActive)}
                onKeyDown={(event) => handleAutonomyKeyDown(index, event)}
                onClick={() => void defaults.set('autonomy', level.id)}
              >
                {active ? <span {...stylex.props(ps.autoRing)} aria-hidden="true" /> : null}
                <AutonomyGlyph level={level.id} active={active} />
                <b {...stylex.props(ps.autoName)}>{copy.title}</b>
                <span {...stylex.props(ps.autoBody)}>{copy.body}</span>
                <small {...stylex.props(ps.autoExample)}>
                  {offered
                    ? copy.example
                    : level.id === 'smart' && sandboxUnavailable
                      ? t(
                          'harness.permissions.requiresSandbox',
                          'Requires OS sandboxing on this device.'
                        )
                      : t('harness.permissions.notOffered', 'Not offered by this device’s agent.')}
                </small>
              </button>
            );
          });
        })()}
      </div>

      {showReviewerRow || showNetworkRows ? (
        <div {...stylex.props(parts.rows)}>
          {showReviewerRow ? (
            <div>
              <Row
                title={
                  <>
                    <ShieldCheck size={13} {...stylex.props(parts.rowTitleGlyph)} /> {reviewerLabel}
                  </>
                }
                hint={t(
                  'harness.permissions.reviewerHint',
                  'Approves or escalates tool actions during Automatic review. Uses the current session model unless you pick a separate reviewer. Saved on this machine.'
                )}
                badge={!host.supported && host.status !== 'loading' ? <Unsupported /> : undefined}
              >
                <ModelSelect
                  label={reviewerLabel}
                  value={reviewerModelId}
                  placeholder={t('harness.models.subagentPlaceholder', 'Same as the main model')}
                  clearLabel={t('harness.models.subagentPlaceholder', 'Same as the main model')}
                  clearDisabled={!host.clearSupported}
                  disabled={!host.supported || !host.settings}
                  onChange={setReviewerModel}
                />
              </Row>
            </div>
          ) : null}
          {showNetworkRows ? (
            <>
              <div {...stylex.props(showReviewerRow && parts.listRuled)}>
                <Row
                  title={
                    <>
                      <Globe size={13} {...stylex.props(parts.rowTitleGlyph)} /> {networkLabel}
                    </>
                  }
                  hint={t(
                    'harness.permissions.networkHint',
                    'Outbound requests from tools and shell. Saved on this machine.'
                  )}
                  badge={!host.supported && host.status !== 'loading' ? <Unsupported /> : undefined}
                >
                  <Segmented
                    label={networkLabel}
                    value={networkMode}
                    disabled={!host.supported || !host.settings}
                    onChange={(value) =>
                      runHostUpdate({
                        network: {
                          mode: value as 'allowlist' | 'open',
                          ...(host.settings?.network?.allowedDomains?.length
                            ? { allowedDomains: host.settings.network.allowedDomains }
                            : {}),
                          allowLocalBinding: host.settings?.network?.allowLocalBinding ?? true,
                        },
                      })
                    }
                    options={[
                      {
                        id: 'allowlist',
                        label: t('harness.permissions.networkAllowlist', 'Allowlist'),
                      },
                      { id: 'open', label: t('harness.permissions.networkOpen', 'Open') },
                    ]}
                  />
                </Row>
              </div>
              {networkMode === 'allowlist' && host.supported && host.settings ? (
                <div {...stylex.props(parts.listRuled)}>
                  <Row
                    title={allowedDomainsLabel}
                    hint={t(
                      'harness.permissions.allowedDomainsHint',
                      'Domains tools and shell commands may reach when Network is set to Allowlist.'
                    )}
                  >
                    <div {...stylex.props(ps.provModels)}>
                      {allowedDomains.map((domain) => (
                        <span key={domain} {...stylex.props(ps.modelChip)}>
                          <bdi dir="auto">{domain}</bdi>
                          <button
                            type="button"
                            {...stylex.props(ps.modelChipRemove)}
                            aria-label={t(
                              'harness.permissions.removeDomainAria',
                              'Remove {{domain}}',
                              {
                                domain,
                              }
                            )}
                            onClick={() => removeDomain(domain)}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                      {addingDomain ? (
                        <input
                          {...stylex.props(ps.modelInput)}
                          autoFocus
                          value={domainInput}
                          placeholder="api.example.com"
                          aria-label={allowedDomainsLabel}
                          onChange={(event) => setDomainInput(event.target.value)}
                          onBlur={commitDomain}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              commitDomain();
                            } else if (event.key === 'Escape') {
                              setDomainInput('');
                              setAddingDomain(false);
                            }
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          {...stylex.props(ps.modelAdd)}
                          onClick={() => setAddingDomain(true)}
                        >
                          <Plus size={11} /> {t('harness.permissions.addDomain', 'Add domain')}
                        </button>
                      )}
                    </div>
                  </Row>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {/* Hidden until Lody Agent supports per-action guard rules:
      <div {...stylex.props(ps.sub)}>
        <span>{t('harness.permissions.alwaysAskBefore', 'Always ask before')}</span>
        <Unsupported />
      </div>
      <div {...stylex.props(ps.chips)}>
        {GUARDED_ACTIONS.map((action) => (
          <button
            key={action.id}
            type="button"
            aria-pressed={false}
            disabled
            {...stylex.props(ps.chip)}
          >
            <span {...stylex.props(ps.chipBox)} />
            {localizeGuardedAction(action.id, action.label, t)}
          </button>
        ))}
      </div>
      */}
    </div>
  );
}

import { Button as AuthButton } from '@lody/ui/button';
/*
 * The four configuration panels. Setup walks through them one at a time;
 * settings shows them as pages. Same components, so what you chose during
 * setup is exactly what you find later.
 *
 * Every panel takes a `scope`: the shared profile, or one device. In device
 * scope a value that differs from the profile is marked and can be reset.
 */
import { ProviderBootstrap, useProviderBootstrap } from './bootstrap';
import { useLayoutEffect, useRef, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion } from 'framer-motion';
import { useAtomValue } from 'jotai';
import {
  Globe,
  HardDrive,
  Lock,
  LogIn,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { Input, Select } from '@lody/ui';

import { describeMcpServer, getServerNow, type WorkspaceMcpServerMeta } from '@lody/shared';

import { localMachineIdAtom } from '@/atoms/local-probe';
import { SearchableSelect } from '@/components/shared/searchable-select';
import {
  useWorkspaceMcpCatalog,
  useWorkspaceMcpCatalogActions,
} from '@/hooks/use-workspace-mcp-catalog';
import { AcpAuthenticationPanel } from '@/components/settings/acp-authentication-panel';

import {
  AUTONOMY,
  GUARDED_ACTIONS,
  providerRows,
  type AuthenticationMethod,
  type Autonomy,
  type Provider,
  type ProviderKind,
} from './catalog';
import {
  Button,
  DrawnCheck,
  ProviderMark,
  Row,
  Segmented,
  Spinner,
  Switch,
  spring,
} from './primitives';
import { useDeviceCapabilities, type HarnessModel } from './device-capabilities';
import { useHostSettings } from './host-settings';
import {
  useSessionDefaults,
  type SessionDefaultKey,
  type SessionDefaults,
} from './session-defaults';
import { parts } from './parts';
import { panelStyles as ps } from './panels.styles';
import { settingsStyles as page } from './settings.styles';
import {
  formatMirrorAge,
  sorbet,
  captureSorbetActions,
  supportsSorbetEndpointEdit,
  useHarnessMachine,
  useSorbetTarget,
  useSorbetManagementTarget,
} from './sorbet';
import {
  storeLocked,
  storeMirrored,
  storeUnreadable,
  useHarness,
  getHarness,
  type HarnessState,
  type Scope,
  type CustomProvider,
  type EndpointProtocol,
} from './store';
import { ENDPOINT_PROTOCOLS, PROTOCOL_LABEL } from './endpoint-models';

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

/**
 * Providers are grouped by how you reach them — subscription, token, local
 * runtime, or an endpoint you added — because that is what changes the row:
 * a sign-in, a key, a scan, or a base URL plus a key.
 */
const PROVIDER_GROUPS: { kind: ProviderKind; label: string; hint: string }[] = [
  {
    kind: 'subscription',
    label: 'Subscriptions',
    hint: 'Sign in once; the runtime keeps the session per device.',
  },
  {
    kind: 'token',
    label: 'API keys',
    hint: 'Brand tokens. Pick the endpoint your key belongs to.',
  },
  { kind: 'local', label: 'Local runtimes', hint: 'Models on the paired device.' },
  {
    kind: 'custom',
    label: 'Custom endpoints',
    hint: 'Any OpenAI- or Anthropic-compatible base URL.',
  },
];

/**
 * Why a store's write controls cannot be used from here, in the page's own
 * words. Two situations look alike and must not be told alike: a store nothing
 * was published from, and a machine's own read that this client can see but not
 * write back to.
 */
function lockedReason(state: HarnessState): string {
  return storeMirrored(state)
    ? 'This is the machine’s last synced list; change it on the machine that owns the store.'
    : 'This machine’s connections cannot be read from this app.';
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
  const state = useHarness();
  const [adding, setAdding] = useState(false);
  const bootstrap = useProviderBootstrap();
  const managementTarget = useSorbetManagementTarget();
  const unreadable = storeUnreadable(state);
  const mirrored = storeMirrored(state);
  const locked = storeLocked(state);
  const { machine } = useHarnessMachine();
  const machineName = machine?.name || machine?.id || 'this machine';

  return (
    <div {...stylex.props(parts.panel)}>
      {mirrored && state.mirroredAt !== null ? (
        <p {...stylex.props(parts.provMeta)}>
          Read-only · synced from {machineName} {formatMirrorAge(state.mirroredAt)}. Sign in, add or
          edit a connection on that machine.
        </p>
      ) : null}
      {state.authenticationStatus !== 'ready' ? (
        <p role="status" {...stylex.props(parts.footnote)}>
          {state.authenticationStatus === 'loading'
            ? t('common.loading', 'Loading…')
            : state.authenticationStatus === 'error'
              ? t('agents.acpCapabilities.refreshError', 'Refresh failed')
              : t(
                  'settings.agent.setup.unsupportedTarget',
                  'Update Lody on the target machine to finish this provider setup.'
                )}
          {state.authenticationStatus === 'error' ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                // refresh always re-reads the catalog; that read owns the visible outcome.
                void sorbet.refresh().catch(() => undefined);
              }}
            >
              <RefreshCw size={13} /> {t('common.retry', 'Retry')}
            </Button>
          ) : null}
        </p>
      ) : null}
      {PROVIDER_GROUPS.map((group) => {
        const providers = providerRows(
          state.authenticationMethods,
          Object.keys(state.credentials),
          state.customs.map((custom) => custom.id)
        ).filter((provider) => provider.kind === group.kind);
        const customs = group.kind === 'custom' ? state.customs : [];
        if (!providers.length && !customs.length && group.kind !== 'custom') return null;
        return (
          <section key={group.kind} {...stylex.props(ps.plugroup)}>
            <header {...stylex.props(ps.plugroupHead)}>
              <h4 {...stylex.props(ps.plugroupTitle)}>{group.label}</h4>
              <span {...stylex.props(ps.plugroupHint)}>{group.hint}</span>
              {group.kind === 'custom' ? (
                <span style={{ marginInlineStart: 'auto' }}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={locked && !(state.status === 'no-agent' && bootstrap?.supported)}
                    title={locked && !bootstrap?.supported ? lockedReason(state) : undefined}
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
            {group.kind === 'custom' &&
            managementTarget &&
            bootstrap?.setup?.status === 'failed' ? (
              <p role="alert" {...stylex.props(parts.footnote)}>
                {t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={bootstrap.busy}
                  onClick={() => void bootstrap.prepare(null, null)}
                >
                  {t('common.retry', 'Retry')}
                </Button>
              </p>
            ) : null}
            <div {...stylex.props(parts.list)}>
              {providers.map((provider, index) => (
                <ProviderRow
                  key={provider.id}
                  provider={provider}
                  ruled={index > 0}
                  showSetupFailure={!adding}
                />
              ))}
              {customs.map((custom, index) => (
                <CustomRow
                  key={custom.id}
                  custom={custom}
                  ruled={index > 0 || providers.length > 0}
                />
              ))}
              {group.kind === 'custom' && adding ? (
                <AddEndpointForm onDone={() => setAdding(false)} />
              ) : null}
              {group.kind === 'custom' && !customs.length && !adding ? (
                <div {...stylex.props(parts.emptyInline)}>
                  {mirrored
                    ? 'No endpoints on this machine.'
                    : unreadable
                      ? 'Endpoints on this machine cannot be read from this app.'
                      : 'No endpoints yet. Add one when your gateway speaks the OpenAI or Anthropic API.'}
                </div>
              ) : null}
            </div>
          </section>
        );
      })}
      <p {...stylex.props(parts.footnote)}>
        <Lock size={12} {...stylex.props(parts.footnoteGlyph)} />
        Credentials stay in Sorbet’s store on the selected machine; Lody never stores the secret.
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
}: {
  provider: Pick<Provider, 'id' | 'name'>;
  method: AuthenticationMethod;
}) {
  const { t } = useTranslation();
  const target = useSorbetTarget();
  const bootstrap = useProviderBootstrap();
  const setup = bootstrap?.setup;
  const authTarget =
    target ??
    (setup?.status === 'awaiting-auth'
      ? { machineId: setup.machineId, configId: setup.config.id, config: setup.config }
      : null);
  if (!authTarget)
    return (
      <AuthButton
        type="button"
        size="small"
        variant="secondary"
        disabled={!bootstrap?.supported || bootstrap.busy || (!!setup && setup.status !== 'failed')}
        onClick={() => void bootstrap?.prepare(provider.id, method.id)}
        title={
          bootstrap?.failed || setup?.status === 'failed'
            ? t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')
            : undefined
        }
      >
        {bootstrap?.busy || (setup && setup.status !== 'failed') ? <Spinner size={13} /> : null}
        {method.type === 'api_key'
          ? t('lodyAgentConnections.addKey', 'Add API key')
          : t('agents.authentication.signInShort', 'Sign in')}
      </AuthButton>
    );
  return (
    <AcpAuthenticationPanel
      key={`${authTarget.machineId}:${authTarget.configId}`}
      machineId={authTarget.machineId}
      configId={authTarget.configId}
      cliType={authTarget.config.cliType}
      agentType={authTarget.config.agentType}
      providerName={provider.name}
      runtimeOverrides={authTarget.config.runtimeOverrides}
      env={authTarget.config.env}
      compact
      layout="action"
      onlyMethodId={method.id}
      onlyMethodType={method.type}
      autoStart={
        bootstrap?.selectedProvider === provider.id && bootstrap.selectedMethod === method.id
      }
      onAutoStart={bootstrap?.consumeAuthentication}
      onAuthenticated={sorbet.refresh}
      onAuthenticatedWithoutCapabilities={sorbet.refresh}
    />
  );
}

function ProviderRow({
  provider,
  ruled,
  showSetupFailure,
}: {
  provider: Provider;
  ruled: boolean;
  showSetupFailure: boolean;
}) {
  const state = useHarness();
  const { t } = useTranslation();
  const credential = state.credentials[provider.id];
  const [pending, setPending] = useState(false);
  const bootstrap = useProviderBootstrap();
  const target = useSorbetTarget();
  const locked = storeLocked(state) && (!!target || !bootstrap?.supported);

  const providerModels = state.models.filter((model) => model.providerId === provider.id).length;

  return (
    <div {...stylex.props(parts.prov, ruled && parts.listRuled, credential && parts.provConnected)}>
      <ProviderMark provider={provider} />
      <div {...stylex.props(parts.provText)}>
        <div {...stylex.props(parts.provName)}>
          {provider.name}
          <AnimatePresence initial={false}>
            {credential ? (
              <motion.span
                {...stylex.props(parts.tag, parts.tagOk)}
                initial={{ opacity: 0, x: -4 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0 }}
                transition={spring}
              >
                <DrawnCheck size={10} />
                {credential.method === 'oauth'
                  ? 'Signed in'
                  : credential.method === 'key'
                    ? 'API key'
                    : 'Local'}
              </motion.span>
            ) : null}
          </AnimatePresence>
        </div>
        <div {...stylex.props(parts.provSub)}>
          {credential
            ? [credential.account, providerModels ? `${providerModels} models` : null]
                .filter(Boolean)
                .join(' · ')
            : provider.methods.map((method) => method.name).join(' · ')}
        </div>
        {showSetupFailure &&
        (bootstrap?.selectedProvider ??
          providerRows(
            state.authenticationMethods,
            Object.keys(state.credentials),
            state.customs.map((custom) => custom.id)
          )[0]?.id) === provider.id &&
        (bootstrap?.failed || bootstrap?.setup?.status === 'failed') ? (
          <p role="alert" {...stylex.props(parts.error)}>
            {t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')}
          </p>
        ) : bootstrap?.selectedProvider === provider.id &&
          (bootstrap.busy ||
            bootstrap.setup?.status === 'queued' ||
            bootstrap.setup?.status === 'preparing-runtime' ||
            bootstrap.setup?.status === 'verifying') ? (
          <p role="status" {...stylex.props(parts.rowHint)}>
            {t('settings.agent.setup.verifying', 'Verifying provider…')}
          </p>
        ) : null}
      </div>

      <div {...stylex.props(parts.provActions)}>
        {credential ? (
          <button
            type="button"
            {...stylex.props(parts.iconBtn)}
            aria-label={`Disconnect ${provider.name}`}
            title={locked ? lockedReason(state) : 'Disconnect'}
            disabled={pending || locked}
            onClick={() => {
              setPending(true);
              sorbet.disconnect(provider.id).finally(() => setPending(false));
            }}
          >
            <LogOut size={13} />
          </button>
        ) : locked && state.status !== 'error' ? (
          <Button size="sm" variant="secondary" disabled title={lockedReason(state)}>
            <LogIn size={13} /> Sign in
          </Button>
        ) : (
          <>
            {provider.methods.map((method) => (
              <SignInAction key={method.id} provider={provider} method={method} />
            ))}
          </>
        )}
      </div>
    </div>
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
  const state = useHarness();
  const { t } = useTranslation();
  const credential = state.credentials[custom.id];
  const { machine } = useHarnessMachine();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const locked = storeLocked(state);
  const canEdit = !locked && !!machine && supportsSorbetEndpointEdit(machine, localMachineId);
  const [editing, setEditing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState('');

  // The machine's model catalog is what the agent can actually select; the
  // stored definition's own list is only a fallback for older reads.
  const discovered = state.models
    .filter((model) => model.providerId === custom.id)
    .map((model) => ({ id: model.modelId, name: model.displayName }));
  const models = discovered.length ? discovered : custom.models;
  const shown = showAll ? models : models.slice(0, ENDPOINT_MODEL_PREVIEW);

  const refresh = async (actions = captureSorbetActions()) => {
    setRefreshing(true);
    setError('');
    try {
      await actions.refresh(custom.id);
      if (bootstrap?.setup?.status === 'failed' && captureSorbetActions() === actions) {
        await bootstrap.prepare(null, null);
      }
    } catch {
      setError('Could not refresh models on this machine.');
    } finally {
      setRefreshing(false);
    }
  };

  if (editing) {
    return (
      <div {...stylex.props(ruled && parts.listRuled)}>
        <EndpointForm
          initial={custom}
          submitLabel={t('common.save')}
          busyLabel={t('harness.endpoint.saving')}
          hint={t('harness.endpoint.editHint')}
          onCancel={() => setEditing(false)}
          onSubmit={async (endpoint) => {
            const actions = captureSorbetActions();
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
    <div {...stylex.props(parts.prov, ruled && parts.listRuled, credential && parts.provConnected)}>
      <ProviderMark
        provider={{
          id: custom.id,
          name: custom.name,
          mark: custom.name[0] ?? 'E',
          tint: '#64748b',
        }}
      />
      <div {...stylex.props(parts.provText)}>
        <div {...stylex.props(parts.provName)}>
          {custom.name}
          <span {...stylex.props(parts.tag)}>{PROTOCOL_LABEL[custom.protocol]}</span>
          {credential ? <span {...stylex.props(parts.tag, parts.tagOk)}>Connected</span> : null}
        </div>
        <div {...stylex.props(parts.provSub)} style={{ fontFamily: 'var(--font-mono)' }}>
          {custom.baseUrl}
        </div>
        <div {...stylex.props(ps.provModels)}>
          {models.length ? (
            <>
              {shown.map((model) => (
                <span key={model.id} {...stylex.props(ps.modelChip)} title={model.id}>
                  {model.name ?? model.id}
                </span>
              ))}
              {models.length > ENDPOINT_MODEL_PREVIEW ? (
                <button
                  type="button"
                  {...stylex.props(parts.link)}
                  onClick={() => setShowAll((value) => !value)}
                >
                  {showAll ? 'Show fewer' : `+${models.length - ENDPOINT_MODEL_PREVIEW} more`}
                </button>
              ) : null}
            </>
          ) : (
            <span {...stylex.props(parts.provMeta)}>
              {locked
                ? 'Models on this endpoint are read on the machine that owns it.'
                : refreshing
                  ? 'Discovering models…'
                  : credential
                    ? 'No models discovered yet — refresh to ask the endpoint again.'
                    : 'Add a key, then refresh to discover models.'}
            </span>
          )}
        </div>
        {error ? (
          <span {...stylex.props(parts.error)} role="alert">
            {error}
          </span>
        ) : null}
      </div>
      <div {...stylex.props(parts.provActions)}>
        {credential ? null : locked ? (
          <Button size="sm" variant="secondary" disabled title={lockedReason(state)}>
            <LogIn size={13} /> Add key
          </Button>
        ) : (
          <>
            {state.authenticationMethods
              .filter((method) => method.providerId === custom.id)
              .map((method) => (
                <SignInAction key={method.id} provider={custom} method={method} />
              ))}
          </>
        )}
        <button
          type="button"
          {...stylex.props(parts.iconBtn)}
          aria-label={`Refresh models for ${custom.name}`}
          title={locked ? lockedReason(state) : 'Refresh models'}
          disabled={refreshing || locked}
          onClick={() => void refresh()}
        >
          {refreshing ? <Spinner size={12} /> : <RefreshCw size={13} />}
        </button>
        {canEdit ? (
          <button
            type="button"
            {...stylex.props(parts.iconBtn)}
            aria-label={t('harness.endpoint.edit', { name: custom.name })}
            title={t('harness.endpoint.edit', { name: custom.name })}
            onClick={() => setEditing(true)}
          >
            <Pencil size={13} />
          </button>
        ) : null}
        <button
          type="button"
          {...stylex.props(parts.iconBtn)}
          aria-label={`Remove ${custom.name}`}
          title={locked ? lockedReason(state) : 'Remove'}
          disabled={locked}
          onClick={() => {
            void sorbet.deleteEndpoint(custom.id);
          }}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

/**
 * Adding an endpoint grows the group instead of opening a second dialog: the
 * settings dialog already is one. Nothing here asks for a model — the endpoint
 * is discovered once it answers, and edited afterwards on its row.
 */
function AddEndpointForm({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const bootstrap = useProviderBootstrap();
  const target = useSorbetManagementTarget();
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
  const operation = useRef<{
    actions: ReturnType<typeof captureSorbetActions>;
    providerId?: string;
    endpoint: { name: string; protocol: EndpointProtocol; baseUrl: string };
  } | null>(null);
  async function reload() {
    if (!operation.current?.providerId || !mounted.current) return;
    setPhase('loading');
    try {
      await operation.current.actions.reloadMethods(operation.current.providerId);
      if (mounted.current) onDone();
    } catch {
      if (mounted.current) setPhase('saved');
    }
  }
  async function check() {
    if (!operation.current) return;
    setPhase('checking');
    try {
      const found = await operation.current.actions.checkEndpoint(operation.current.endpoint);
      if (!mounted.current) return;
      if (found) {
        operation.current.providerId = found;
        await reload();
      } else setPhase('absent');
    } catch {
      if (mounted.current) setPhase('checkFailed');
    }
  }
  if (phase === 'saved' || phase === 'loading')
    return (
      <div role="status">
        <p>{t(`harness.endpoint.${phase}`)}</p>
        {phase !== 'loading' && (
          <Button onClick={() => void reload()}>{t('harness.endpoint.reload')}</Button>
        )}
        <Button onClick={onDone}>{t('common.close')}</Button>
      </div>
    );
  return (
    <EndpointForm
      fieldsLocked={phase !== 'edit' && phase !== 'absent'}
      submitLabel={t('harness.endpoint.add')}
      disabled={!target || (phase !== 'edit' && phase !== 'absent')}
      preparation={
        phase !== 'edit' ? (
          <div role="status">
            <p>{t(`harness.endpoint.${phase}`)}</p>
            {(phase === 'unknown' || phase === 'checkFailed') && (
              <Button type="button" onClick={() => void check()}>
                {t('harness.endpoint.check')}
              </Button>
            )}
          </div>
        ) : !target ? (
          <p role="status" {...stylex.props(parts.footnote)}>
            {bootstrap?.failed || bootstrap?.setup?.status === 'failed' ? (
              <>
                {t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void bootstrap?.prepare(null, null)}
                >
                  {t('common.retry', 'Retry')}
                </Button>
              </>
            ) : (
              t('settings.agent.setup.verifying', 'Verifying provider…')
            )}
          </p>
        ) : null
      }
      busyLabel={t('harness.endpoint.adding')}
      hint={t('harness.endpoint.addHint')}
      failure={t('harness.endpoint.unknown')}
      onCancel={onDone}
      onSubmit={async (endpoint) => {
        // Sorbet assigns the endpoint's id and can discover its models; the key
        // is the sign-in the row then offers on its own.
        const actions = captureSorbetActions();
        operation.current = { actions, endpoint };
        try {
          operation.current.providerId = await actions.createEndpoint(endpoint);
        } catch {
          if (mounted.current) setPhase('unknown');
          return;
        }
        await reload();
      }}
    />
  );
}

/** The endpoint fields, shared by adding a new endpoint and editing a stored one. */
function EndpointForm({
  initial,
  submitLabel,
  busyLabel,
  hint,
  failure,
  onCancel,
  onSubmit,
  disabled = false,
  fieldsLocked = false,
  preparation,
}: {
  disabled?: boolean;
  fieldsLocked?: boolean;
  preparation?: ReactNode;
  initial?: { name: string; protocol: EndpointProtocol; baseUrl: string };
  submitLabel: string;
  busyLabel: string;
  hint: string;
  failure: string;
  onCancel: () => void;
  onSubmit: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
  }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initial?.name ?? '');
  const [protocol, setProtocol] = useState<EndpointProtocol>(
    initial?.protocol ?? 'openai-completions'
  );
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? 'https://');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const valid = name.trim() && /^https?:\/\/\S+$/.test(baseUrl.trim());

  const submit = async () => {
    if (!valid || busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit({ name: name.trim(), protocol, baseUrl: baseUrl.trim() });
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
      <div {...stylex.props(ps.endpointFields)}>
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.name')}</span>
          <Input
            size="small"
            disabled={busy || fieldsLocked}
            value={name}
            placeholder={t('harness.endpoint.example')}
            autoFocus
            onValueChange={(value) => setName(value)}
          />
        </label>
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.protocol')}</span>
          <Select.Root
            disabled={busy || fieldsLocked}
            items={ENDPOINT_PROTOCOLS.map((value) => ({ value, label: PROTOCOL_LABEL[value] }))}
            value={protocol}
            onValueChange={(value) => setProtocol(String(value) as EndpointProtocol)}
          >
            <Select.Trigger size="small">
              <Select.Value />
            </Select.Trigger>
            <Select.Content align="end">
              {ENDPOINT_PROTOCOLS.map((value) => (
                <Select.Item key={value} value={value}>
                  {PROTOCOL_LABEL[value]}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        </label>
        <label {...stylex.props(ps.field)}>
          <span {...stylex.props(ps.fieldLabel)}>{t('harness.endpoint.url')}</span>
          <Input
            size="small"
            disabled={busy || fieldsLocked}
            value={baseUrl}
            onValueChange={(value) => setBaseUrl(value)}
          />
        </label>
      </div>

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
const UNSUPPORTED = 'Not supported by Lody Agent yet';

function Unsupported() {
  return <span {...stylex.props(parts.tag)}>{UNSUPPORTED}</span>;
}

/** Marks a real setting this device runs differently from the profile. */
function DefaultsOverride({
  defaults,
  keys,
}: {
  defaults: SessionDefaults;
  keys: SessionDefaultKey[];
}) {
  const hit = keys.filter((key) => defaults.overridden.has(key));
  return (
    <AnimatePresence initial={false}>
      {hit.length > 0 ? (
        <motion.span
          {...stylex.props(parts.override)}
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          transition={spring}
        >
          This device
          <button
            type="button"
            {...stylex.props(parts.overrideReset)}
            onClick={() => void defaults.reset(hit)}
            aria-label="Reset to profile"
          >
            Reset
          </button>
        </motion.span>
      ) : null}
    </AnimatePresence>
  );
}

/** Where a write stands: nothing to say once it landed. */
function DefaultsStatus({ defaults }: { defaults: SessionDefaults }) {
  const text = !defaults.available
    ? 'Lody Agent is not set up on this device yet, so there is nothing to save to.'
    : defaults.error
      ? defaults.error
      : defaults.saving
        ? 'Saving…'
        : null;
  if (!text) return null;
  return (
    <p {...stylex.props(defaults.error ? parts.error : parts.provMeta)} role="status">
      {text}
    </p>
  );
}

export function ModelsPanel({ scope }: { scope: Scope }) {
  const { status } = useHarness();
  const capabilities = useDeviceCapabilities();
  const defaults = useSessionDefaults(scope);
  const host = useHostSettings();
  // The Host's child-agent default, drawn as the pool's `provider/model` id.
  const childModelId = host.settings?.defaultChildModel
    ? `${host.settings.defaultChildModel.providerId}/${host.settings.defaultChildModel.modelId}`
    : '';
  const setChildModel = (id: string) => {
    const slash = id.indexOf('/');
    void host.update({
      defaultChildModel:
        slash > 0
          ? { providerId: id.slice(0, slash), modelId: id.slice(slash + 1) }
          : { providerId: id, modelId: id },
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
    return (
      <div {...stylex.props(parts.panel)}>
        <div {...stylex.props(parts.emptyInline)}>
          {storeMirrored({ status })
            ? 'This machine has no models to read yet.'
            : storeUnreadable({ status })
              ? 'Models on this machine cannot be read from this app.'
              : 'Connect a provider first — the models it offers will show up here.'}
        </div>
      </div>
    );
  }

  return (
    <div {...stylex.props(parts.panel)}>
      <DefaultsStatus defaults={defaults} />
      <div {...stylex.props(parts.rows)}>
        <Row
          title="Main model"
          hint="New conversations start on this model. You can still switch in the composer."
          badge={<DefaultsOverride defaults={defaults} keys={['mainModel']} />}
        >
          <ModelSelect
            label="Main model"
            value={defaults.values.mainModel ?? ''}
            disabled={!defaults.available}
            onChange={(id) => void defaults.set('mainModel', id)}
          />
        </Row>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title="Subagent model"
            hint="Searches, summarises and runs parallel tasks. Saved on this machine."
            badge={!host.supported ? <Unsupported /> : undefined}
          >
            <ModelSelect
              label="Subagent model"
              value={childModelId}
              placeholder="Same as the main model"
              disabled={!host.supported || !host.settings}
              onChange={setChildModel}
            />
          </Row>
        </div>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title="Reasoning effort"
            hint={
              effortOption
                ? 'Where new conversations start; higher thinks longer, slower and costlier.'
                : 'Not advertised by this agent.'
            }
            badge={<DefaultsOverride defaults={defaults} keys={['effort']} />}
          >
            <Segmented
              label="Reasoning effort"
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
                      { id: 'low', label: 'Low' },
                      { id: 'medium', label: 'Medium' },
                      { id: 'high', label: 'High' },
                    ]
              }
            />
          </Row>
        </div>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title="Fallback"
            hint="On rate limits or outages, retry on the next connected provider."
            badge={<Unsupported />}
          >
            <Switch label="Fallback" checked={false} disabled onChange={() => {}} />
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
  placeholder = 'Connect a provider first',
}: {
  label: string;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const { t } = useTranslation();
  const { models } = useDeviceCapabilities();
  const groups = useMemo(
    () =>
      modelGroups(models).map((group) => ({
        key: group.key,
        label: group.label,
        options: group.models.map((model) => ({
          value: model.id,
          label: model.name,
          model,
          group,
        })),
      })),
    [models]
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
      placeholder={placeholder}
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

const modelOptionSearchText = ({ group }: ModelOption) => [group.label];

/**
 * Which catalogue provider a model id belongs to. Sorbet's ids are
 * `provider/model` (`anthropic/claude-opus-4-5`); a bare id still matches the
 * catalogue's own models. Ungrouped entries get one shared group — ACP does
 * not name the provider, so inventing one would be a guess.
 */
const modelProvider = (id: string): Provider | undefined => {
  const owner = id.includes('/') ? id.split('/')[0] : undefined;
  return providerRows(getHarness().authenticationMethods).find((provider) => provider.id === owner);
};

const modelGroupKey = (model: HarnessModel): string =>
  model.group ?? modelProvider(model.id)?.id ?? 'models';

interface ModelGroup {
  key: string;
  label: string;
  provider?: Provider;
  models: HarnessModel[];
}

/** The select's groups, in pool order: real group names first, catalogue providers, then the rest. */
function modelGroups(models: HarnessModel[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    const key = modelGroupKey(model);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label: model.group ?? modelProvider(model.id)?.name ?? 'Models',
        provider: model.group ? undefined : modelProvider(model.id),
        models: [],
      };
      groups.set(key, group);
    }
    group.models.push(model);
  }
  return [...groups.values()];
}

/* ── plugins ───────────────────────────────────────────────────────────── */

/**
 * Plugins Lody Agent installs in every conversation. Sorbet keeps each one's
 * on/off state per conversation (its Plugin controls), so there is no default
 * for this page to change: they are listed as they run.
 */
const SORBET_BUILTIN_PLUGINS = [
  {
    id: 'prompt-suggestion',
    name: 'Prompt suggestions',
    body: 'Suggests what to ask next after each turn.',
  },
  {
    id: 'codemode',
    name: 'CodeMode',
    body: 'Lets the agent chain tool calls in one script instead of one call per step.',
  },
];

/**
 * What a new conversation starts with besides the model: the workspace's MCP
 * servers it attaches by default, and the plugins Lody Agent brings itself.
 * MCP defaults are workspace-wide — the same switches as Settings › MCP.
 */
export function PluginsPanel() {
  const { servers, synced } = useWorkspaceMcpCatalog();
  const { upsert } = useWorkspaceMcpCatalogActions();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');

  const toggle = async (server: WorkspaceMcpServerMeta, enabledByDefault: boolean) => {
    setPending(server.id);
    setError('');
    try {
      await upsert({ ...server, enabledByDefault, updatedAt: getServerNow() });
    } catch {
      setError(`Could not update ${server.name}.`);
    } finally {
      setPending(null);
    }
  };

  return (
    <div {...stylex.props(parts.panel)}>
      <section {...stylex.props(ps.plugroup)}>
        <header {...stylex.props(ps.plugroupHead)}>
          <h4 {...stylex.props(ps.plugroupTitle)}>MCP servers</h4>
          <span {...stylex.props(ps.plugroupHint)}>
            Attached to new conversations · whole workspace
          </span>
        </header>
        {error ? (
          <span {...stylex.props(parts.error)} role="alert">
            {error}
          </span>
        ) : null}
        {servers.length ? (
          <div {...stylex.props(ps.plugs)}>
            {servers.map((server) => {
              const on = server.enabledByDefault === true;
              return (
                <div key={server.id} {...stylex.props(ps.plug, on && ps.plugOn)}>
                  <div {...stylex.props(ps.plugText)}>
                    <b {...stylex.props(ps.plugName)}>
                      {server.name}
                      <span {...stylex.props(parts.tag)}>
                        {server.transport === 'http' ? 'HTTP' : 'Local'}
                      </span>
                    </b>
                    <span {...stylex.props(ps.plugBody)}>
                      {describeMcpServer(server) || 'No description.'}
                    </span>
                  </div>
                  <div {...stylex.props(ps.plugSide)}>
                    <Switch
                      label={`Attach ${server.name} by default`}
                      checked={on}
                      disabled={pending === server.id}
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
              ? 'No MCP servers in this workspace yet. Add one in Settings › MCP.'
              : 'Reading this workspace’s MCP servers…'}
          </div>
        )}
      </section>

      <section {...stylex.props(ps.plugroup)}>
        <header {...stylex.props(ps.plugroupHead)}>
          <h4 {...stylex.props(ps.plugroupTitle)}>Built into Lody Agent</h4>
          <span {...stylex.props(ps.plugroupHint)}>On in every conversation</span>
        </header>
        <div {...stylex.props(ps.plugs)}>
          {SORBET_BUILTIN_PLUGINS.map((plugin) => (
            <div key={plugin.id} {...stylex.props(ps.plug, ps.plugOn)}>
              <div {...stylex.props(ps.plugText)}>
                <b {...stylex.props(ps.plugName)}>
                  {plugin.name}
                  <span {...stylex.props(parts.tag)}>Set per conversation</span>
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

/* ── permissions ───────────────────────────────────────────────────────── */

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

export function PermissionsPanel({ scope }: { scope: Scope }) {
  const defaults = useSessionDefaults(scope);
  const host = useHostSettings();
  const current = defaults.values.autonomy;
  return (
    <div {...stylex.props(parts.panel)}>
      <DefaultsStatus defaults={defaults} />
      <div {...stylex.props(ps.sub)}>
        <span>Autonomy</span>
        <DefaultsOverride defaults={defaults} keys={['autonomy']} />
      </div>
      <div {...stylex.props(ps.auto)} role="radiogroup" aria-label="Autonomy">
        {AUTONOMY.map((level) => {
          const active = current === level.id;
          const offered = !defaults.autonomyOffered || defaults.autonomyOffered.has(level.id);
          return (
            <button
              key={level.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={!offered || !defaults.available}
              {...stylex.props(ps.autoCard)}
              onClick={() => void defaults.set('autonomy', level.id)}
            >
              {active ? <span {...stylex.props(ps.autoRing)} aria-hidden="true" /> : null}
              <AutonomyGlyph level={level.id} active={active} />
              <b {...stylex.props(ps.autoName)}>{level.title}</b>
              <span {...stylex.props(ps.autoBody)}>{level.body}</span>
              <small {...stylex.props(ps.autoExample)}>
                {offered ? level.example : 'Not offered by this device’s agent.'}
              </small>
            </button>
          );
        })}
      </div>

      <div {...stylex.props(parts.rows)}>
        <Row
          title={
            <>
              <HardDrive size={13} {...stylex.props(parts.rowTitleGlyph)} /> File access
            </>
          }
          hint="Where the agent can read and write. Saved on this machine."
          badge={!host.supported ? <Unsupported /> : undefined}
        >
          <Segmented
            label="File access"
            value={host.settings?.sandboxMode ?? 'workspace-read'}
            disabled={!host.supported || !host.settings}
            onChange={(value) =>
              void host.update({
                sandboxMode: value as 'workspace-read' | 'workspace-write' | 'disabled',
              })
            }
            options={[
              { id: 'workspace-read', label: 'Read only' },
              { id: 'workspace-write', label: 'Read & write' },
              { id: 'disabled', label: 'Off' },
            ]}
          />
        </Row>
        <div {...stylex.props(parts.listRuled)}>
          <Row
            title={
              <>
                <Globe size={13} {...stylex.props(parts.rowTitleGlyph)} /> Network
              </>
            }
            hint="Outbound requests from tools and shell. Saved on this machine."
            badge={!host.supported ? <Unsupported /> : undefined}
          >
            <Segmented
              label="Network"
              value={host.settings?.network?.mode ?? 'allowlist'}
              disabled={!host.supported || !host.settings}
              onChange={(value) =>
                void host.update({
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
                { id: 'allowlist', label: 'Allowlist' },
                { id: 'open', label: 'Open' },
              ]}
            />
          </Row>
        </div>
      </div>

      <div {...stylex.props(ps.sub)}>
        <span>Always ask before</span>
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
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

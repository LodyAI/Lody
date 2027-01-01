import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, LogIn, Square } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  machineSupportsAcpAuthenticationInteractionsProtocol,
  machineSupportsAcpAuthenticationMethodSelectionProtocol,
  getAcpCapabilityCacheKey,
  getManagedBuiltinRuntimeByRuntimeName,
  getReadableAcpCapabilityCacheEntry,
  usesAcpProtocolAuthentication,
  type AgentConfigCliType,
  type AgentConfigId,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
  type MachineAcpAuthenticationForm,
  type MachineAcpAuthenticationProgressMessage,
  type MachineAcpAuthMethodSummary,
  type AcpAuthMethodSummary,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';

import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { localMachineIdAtom, localProbeAttemptedAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useAtomValue } from 'jotai';
import {
  AcpInputOutcomeUnknownError,
  useMachineAcpAuthentication,
  type MachineAcpAuthenticationArgs,
} from '@/hooks/use-machine-acp-authentication';
import {
  hasActiveJoinedMachineFlockRoom,
  resyncMachineFlockRows,
} from '@/hooks/use-machine-flock-rows';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Select } from '@lody/ui/select';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import { isElectronRenderer } from '@/lib/electron';
import { openExternalUrl } from '@/lib/native-browser';
import { isNativeAppShell } from '@/lib/native-platform';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';
import { SorbetProviderIcon, sorbetAuthProviderId } from './sorbet-provider-icon';
import { copyTextToClipboard } from '@/lib/clipboard';
import { localizeAuthPromptText } from '@/lib/auth-prompt-i18n';

const SM = '@media (min-width: 640px)';

/** The advertised-method rows carry no form values; they start a flow instead. */
const EMPTY_FORM_VALUES: Record<string, string> = {};

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  /** A step of the sign-in: the region rung, set apart from the form by its fill. */
  block: { display: 'flex', flexDirection: 'column', gap: space[3], minWidth: 0 },
  blockHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
  },
  text: { minWidth: 0 },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  hint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  titleHint: { marginTop: '2px' },
  success: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.success,
  },
  /** The managed-runtime note under the sign-in actions, in the theme's own ink. */
  runtimeNote: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  error: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  fallbackLink: {
    color: colors.accent,
    textDecorationLine: 'underline',
    textUnderlineOffset: '2px',
    opacity: { default: 1, ':hover': 0.8 },
  },
  url: {
    display: 'block',
    margin: 0,
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
  },
  codeRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  codeLabel: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  code: {
    display: 'block',
    marginTop: space[1],
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    letterSpacing: '0.14em',
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'all',
    color: colors.label,
  },
  stack: { display: 'flex', flexDirection: 'column', gap: space[1.5], minWidth: 0 },
  submitRow: {
    display: 'flex',
    flexDirection: { default: 'column', [SM]: 'row' },
    gap: space[2],
  },
  submitInput: { flexGrow: 1, minWidth: 0 },
  /** An answer at the end of a column keeps its own width rather than the column's. */
  answer: { alignSelf: 'flex-start' },
  methods: { display: 'flex', flexDirection: 'column', gap: '2px' },
  /** A method is a row a person picks, its name above what it does. */
  method: {
    alignItems: 'flex-start',
    minHeight: control.large,
    paddingBlock: space[1.5],
  },
  methodDisabled: { opacity: control.disabledOpacity, cursor: 'not-allowed' },
  methodBody: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
  methodName: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  methodDescription: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** What the sign-in is waiting on, beside how long it has waited: never a button. */
  waiting: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    minWidth: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  elapsed: { fontVariantNumeric: 'tabular-nums', color: colors.tertiaryLabel },
  codeReceipt: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  methodRows: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  /** Before the agent has listed its methods, the single sign-in sits at the rows' inset. */
  rowsFallback: { paddingInline: space[4], paddingBlock: space[3] },
  /** Everything that is not a method row keeps the panel's own column. */
  detail: { display: 'contents' },
  /** Inside a card the steps below the rows take the rows' inset, and vanish when empty. */
  rowsDetail: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
    paddingInline: space[4],
    paddingBottom: { default: space[3], ':empty': 0 },
  },
  methodRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    minWidth: 0,
    paddingInlineStart: space[4],
    paddingBlock: space[2],
  },
});

/**
 * Seconds since `since`, ticking once a second while it is set. A sign-in cannot
 * report progress, so the honest thing to show is the time already spent.
 */
function useElapsedSeconds(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
}

const formatElapsed = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

type AuthenticationPhase =
  | 'idle'
  | 'running'
  | 'verifying'
  | 'authenticated'
  | 'cancelled'
  | 'error';
export type AcpAuthorizationDetails = Pick<
  MachineAcpAuthenticationProgressMessage,
  | 'authorizationUrl'
  | 'userCode'
  | 'acceptsAuthorizationCode'
  | 'expiresInSeconds'
  | 'interactionId'
  | 'message'
  | 'requiresAuthorizationConsent'
> & { authorizationUrl: string };

export type AuthenticationInteraction =
  | { type: 'methods'; interactionId: string; methods: MachineAcpAuthMethodSummary[] }
  | {
      type: 'form';
      interactionId: string;
      message: string;
      form: MachineAcpAuthenticationForm;
    };

export function isAllowedAcpAuthorizationUrl(value: string): boolean {
  if (value.length > 8192) return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

type ActivePanelAuthentication = {
  requestId: string;
  args: MachineAcpAuthenticationArgs;
  runtime: WorkspaceRuntime | null;
  workspaceId: WorkspaceId | null;
  cancel: () => void;
  authorizationCodeLocked?: boolean;
  submitCode: (authorizationCode: string) => Promise<void>;
  submitInput: (
    interactionId: string,
    input: {
      action: 'accept' | 'decline' | 'cancel';
      methodId?: string;
      content?: Record<string, unknown>;
    }
  ) => Promise<void>;
};

type RuntimeDownloadProgress = {
  runtimeName: string;
  phase: NonNullable<MachineAcpAuthenticationProgressMessage['runtimePhase']>;
  percent?: number;
};

export function areAcpAuthenticationTargetsEqual(
  left: MachineAcpAuthenticationArgs,
  right: MachineAcpAuthenticationArgs
): boolean {
  return left.machineId === right.machineId && left.configId === right.configId;
}

export function AcpAuthenticationPanel({
  machineId,
  configId,
  cliType,
  agentType,
  codexAuthMode,
  customAcp,
  compact = false,
  layout = 'default',
  actionVariant = 'secondary',
  onlyMethodId,
  onlyMethodType,
  autoStart = false,
  onAutoStart,
  excludedMethodIds,
  reauthentication = false,
  providerName,
  disableAutoOpenBrowser = false,
  onBeforeStart,
  onAuthenticated,
  onAuthenticatedWithoutCapabilities,
}: {
  machineId: MachineId | null;
  configId?: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  codexAuthMode?: 'chatgpt' | 'api-key';
  disableAutoOpenBrowser?: boolean;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  env?: Record<string, string>;
  compact?: boolean;
  actionVariant?: 'secondary' | 'ghost';
  /**
   * `rows` draws each advertised method as a record row whose own action becomes the
   * wait, for a surface that lists sign-ins beside what is already connected.
   */
  layout?: 'default' | 'rows' | 'action';
  onlyMethodId?: string;
  /** The selected catalog method's type; its id remains opaque. */
  onlyMethodType?: 'oauth' | 'api_key';
  /**
   * Resume the original method click after provider preparation opens this panel.
   * External authorization still uses the existing Open authorization action so
   * the browser receives a user gesture instead of a background popup request.
   */
  autoStart?: boolean;
  /** Consumes the originating action once its deferred authentication begins. */
  onAutoStart?: () => void;
  excludedMethodIds?: readonly string[];
  reauthentication?: boolean;
  /**
   * Fallback label for agents Lody has no pinned account name for. A pinned
   * provider always wins: the user signs into "ChatGPT", whatever they named
   * the config.
   */
  providerName?: string;
  /** Persist the exact Provider config that the daemon will resolve before launch. */
  onBeforeStart?: () => void | Promise<void>;
  onAuthenticated?: () => void | Promise<void>;
  /** Credentials were accepted but capability verification failed; onAuthenticated is not called. */
  onAuthenticatedWithoutCapabilities?: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(machineId ?? undefined));
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const remoteSorbet =
    cliType === 'builtin' &&
    agentType === 'sorbet' &&
    !!machineId &&
    (!isElectronRenderer() || (localProbeAttempted && machineId !== localMachineId));
  const interactiveProtocolSupported =
    machineSupportsAcpAuthenticationInteractionsProtocol(machine);
  /** The agent's `initialize` response owns the list; a pick is only a hint. */
  const canSelectAuthMethod = machineSupportsAcpAuthenticationMethodSelectionProtocol(machine);
  const protocolAuthProvider = usesAcpProtocolAuthentication(cliType, agentType);
  const {
    startAuthentication,
    cancelAuthentication,
    submitAuthorizationCode,
    submitAuthenticationInput,
  } = useMachineAcpAuthentication(runtime, workspaceId);
  const [phase, setPhase] = useState<AuthenticationPhase>('idle');
  const [actionOpen, setActionOpen] = useState(false);
  const [runningSince, setRunningSince] = useState<number | null>(null);
  const [runningMethodId, setRunningMethodId] = useState<string | null>(null);
  const waiting = phase === 'running' || phase === 'verifying';
  const elapsedSeconds = useElapsedSeconds(waiting ? runningSince : null);
  const [rawError, setError] = useState<string | null>(null);
  // The CLI composes these two failures from plain English text (there is no
  // structured error channel yet); map the deterministic suffixes onto the
  // localized copy and keep everything else verbatim.
  const error = useMemo(() => {
    if (!rawError) return null;
    if (/authentication timed out\. Please try again\.?$/.test(rawError)) {
      return t('agents.authentication.timeout', 'Authentication timed out. Please try again.');
    }
    if (/authentication is already running$/.test(rawError)) {
      return t(
        'agents.authentication.alreadyRunning',
        'Sign-in is already in progress for this agent.'
      );
    }
    return rawError;
  }, [rawError, t]);
  const [authorization, setAuthorization] = useState<AcpAuthorizationDetails | null>(null);
  const [browserOpenFallback, setBrowserOpenFallback] = useState(false);
  const [interaction, setInteraction] = useState<AuthenticationInteraction | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [submittingInteraction, setSubmittingInteraction] = useState(false);
  const [authorizationCode, setAuthorizationCode] = useState('');
  const [authorizationCodeSubmitted, setAuthorizationCodeSubmitted] = useState(false);
  const [authorizationCodeUnknown, setAuthorizationCodeUnknown] = useState(false);
  const [submittingAuthorizationCode, setSubmittingAuthorizationCode] = useState(false);
  const [authorizationUrlCopied, setAuthorizationUrlCopied] = useState(false);
  const [userCodeCopied, setUserCodeCopied] = useState(false);
  const [runtimeDownload, setRuntimeDownload] = useState<RuntimeDownloadProgress | null>(null);
  /**
   * Methods returned by this panel's own discovery probe. `undefined` means the
   * probe has not answered yet, so the cached capability entry is used instead;
   * an empty array records that the agent advertises no agent-driven method.
   */
  const [discoveredAuthMethods, setDiscoveredAuthMethods] = useState<
    MachineAcpAuthMethodSummary[] | undefined
  >(undefined);
  const discoveryTargetRef = useRef<string | null>(null);
  const pendingAuthorizationWindowRef = useRef<Window | null>(null);
  const openedAuthorizationUrlRef = useRef<string | null>(null);
  const interactionIdRef = useRef<string | null>(null);
  const activeAuthenticationRef = useRef<ActivePanelAuthentication | null>(null);
  const provider =
    getAcpAuthenticationAccountName(agentType) ?? (providerName?.trim() || agentType);

  const authArgs: MachineAcpAuthenticationArgs | null = useMemo(
    () =>
      machineId && configId && (cliType !== 'custom' || customAcp) ? { machineId, configId } : null,
    [cliType, configId, customAcp, machineId]
  );

  /**
   * What the last probe recorded for this Provider. The capability cache is the
   * durable home of the agent's advertised sign-in methods, so both the
   * settings dialog and the in-conversation auth notice can render the list
   * without starting an authentication attempt.
   */
  const cachedAuthMethods = useMemo(() => {
    if (!configId) return undefined;
    const entry = getReadableAcpCapabilityCacheEntry(
      machine?.acpCapabilities?.[getAcpCapabilityCacheKey(configId)]
    );
    return entry?.authMethods;
  }, [configId, machine]);

  /**
   * A capability row that predates advertised-method recording. Its freshness
   * would otherwise answer the discovery probe without any method list, so the
   * probe is forced past that cache once.
   */
  const cachedCapabilityPredatesAuthMethods = useMemo(() => {
    if (!configId) return false;
    const entry = getReadableAcpCapabilityCacheEntry(
      machine?.acpCapabilities?.[getAcpCapabilityCacheKey(configId)]
    );
    return entry !== undefined && entry.authMethods === undefined;
  }, [configId, machine]);

  // Terminal methods need a real interactive terminal, and `env_var` is
  // deprecated: only agent-driven methods can run over Machine RPC.
  const advertisedMethods = useMemo(() => {
    // The capability row is written by every probe, including one that stops at
    // authentication, so it is never older than a discovery held in this component.
    const methods: AcpAuthMethodSummary[] = cachedAuthMethods ?? discoveredAuthMethods ?? [];
    return methods.filter(
      (method): method is AcpAuthMethodSummary & { id: string } =>
        method.type === 'agent' &&
        !!method.id &&
        (!onlyMethodId || method.id === onlyMethodId) &&
        !excludedMethodIds?.includes(method.id)
    );
  }, [cachedAuthMethods, discoveredAuthMethods, onlyMethodId, excludedMethodIds]);

  const closePendingAuthorizationWindow = (): void => {
    const pendingWindow = pendingAuthorizationWindowRef.current;
    pendingAuthorizationWindowRef.current = null;
    if (pendingWindow && !pendingWindow.closed) {
      pendingWindow.close();
    }
  };

  useEffect(
    () => () => {
      const pendingWindow = pendingAuthorizationWindowRef.current;
      pendingAuthorizationWindowRef.current = null;
      if (pendingWindow && !pendingWindow.closed) {
        pendingWindow.close();
      }
    },
    []
  );

  useEffect(() => {
    const active = activeAuthenticationRef.current;
    if (
      !active ||
      (active.runtime === runtime &&
        active.workspaceId === workspaceId &&
        authArgs &&
        areAcpAuthenticationTargetsEqual(active.args, authArgs))
    ) {
      return;
    }
    activeAuthenticationRef.current = null;
    try {
      active.cancel();
    } catch {
      // The previous runtime may already be disposed during a workspace switch.
    }
    const pendingWindow = pendingAuthorizationWindowRef.current;
    pendingAuthorizationWindowRef.current = null;
    if (pendingWindow && !pendingWindow.closed) pendingWindow.close();
    interactionIdRef.current = null;
    setAuthorization(null);
    setBrowserOpenFallback(false);
    setInteraction(null);
    setFormValues({});
    setSubmittingInteraction(false);
    setAuthorizationCode('');
    setAuthorizationCodeSubmitted(false);
    setAuthorizationCodeUnknown(false);
    setSubmittingAuthorizationCode(false);
    discoveryTargetRef.current = null;
    setDiscoveredAuthMethods(undefined);
    setPhase('idle');
  }, [authArgs, runtime, workspaceId]);

  // Discovery is what makes the advertised methods visible before anyone
  // starts signing in: the agent publishes them in its `initialize` response,
  // which only a probe can read. A cached capability entry already answers for
  // this Provider, so the probe runs at most once per target per mount.
  useEffect(() => {
    if (layout === 'action') return undefined;
    if (!runtime || workspaceId == null || !machineId || !configId) return undefined;
    if (!protocolAuthProvider || !interactiveProtocolSupported) return undefined;
    if (discoveredAuthMethods !== undefined || cachedAuthMethods !== undefined) return undefined;
    const target = `${machineId}:${configId}`;
    if (discoveryTargetRef.current === target) return undefined;
    discoveryTargetRef.current = target;
    let cancelled = false;
    void (async () => {
      try {
        const response = await runtime.requestMachineAcpCapabilitiesRefresh({
          type: 'machine/acp-capabilities-refresh',
          machineId,
          workspaceId,
          configId,
          ...(cachedCapabilityPredatesAuthMethods ? { force: true } : {}),
        });
        if (cancelled || !response?.authMethods) return;
        setDiscoveredAuthMethods(response.authMethods);
      } catch {
        // The list is advisory: when the Machine cannot answer right now, the
        // plain sign-in action below still starts the daemon's own flow.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    cachedAuthMethods,
    cachedCapabilityPredatesAuthMethods,
    configId,
    discoveredAuthMethods,
    interactiveProtocolSupported,
    layout,
    machineId,
    protocolAuthProvider,
    runtime,
    workspaceId,
  ]);

  const unsafeAuthorizationError = t(
    'agents.authentication.unsafeAuthorizationUrl',
    'The Provider returned an unsafe authorization URL. Only HTTP and HTTPS pages can be opened.'
  );
  const openProviderAuthorization = async (
    authorizationUrl: string,
    reopen = false
  ): Promise<boolean> => {
    if (!isAllowedAcpAuthorizationUrl(authorizationUrl)) {
      closePendingAuthorizationWindow();
      return false;
    }
    if (!reopen && openedAuthorizationUrlRef.current === authorizationUrl) return true;
    openedAuthorizationUrlRef.current = authorizationUrl;
    const pendingWindow = pendingAuthorizationWindowRef.current;
    pendingAuthorizationWindowRef.current = null;
    if (pendingWindow && !pendingWindow.closed) {
      try {
        pendingWindow.location.href = authorizationUrl;
        return true;
      } catch {
        pendingWindow.close();
      }
    }
    const opened = await openExternalUrl(authorizationUrl);
    if (!opened) openedAuthorizationUrlRef.current = null;
    return opened;
  };

  const handleStart = (): void => {
    void startAuthenticationFromPersistedConfig();
  };

  const startAuthenticationFromPersistedConfig = async (methodId?: string): Promise<void> => {
    if (
      !authArgs ||
      phase === 'running' ||
      phase === 'verifying' ||
      !interactiveProtocolSupported
    ) {
      return;
    }
    closePendingAuthorizationWindow();
    pendingAuthorizationWindowRef.current =
      !disableAutoOpenBrowser &&
      !autoStart &&
      cliType === 'builtin' &&
      !protocolAuthProvider &&
      codexAuthMode !== 'api-key' &&
      layout !== 'action'
        ? prepareAuthorizationWindow(
            t('agents.authentication.preparingBrowser', 'Preparing {{provider}} sign-in…', {
              provider,
            })
          )
        : null;
    openedAuthorizationUrlRef.current = null;
    setPhase('running');
    setRunningSince(Date.now());
    setRunningMethodId(methodId ?? null);
    setError(null);
    setAuthorization(null);
    setBrowserOpenFallback(false);
    setInteraction(null);
    interactionIdRef.current = null;
    setFormValues({});
    setSubmittingInteraction(false);
    setAuthorizationCode('');
    setAuthorizationCodeSubmitted(false);
    setAuthorizationCodeUnknown(false);
    setSubmittingAuthorizationCode(false);
    setAuthorizationUrlCopied(false);
    setUserCodeCopied(false);
    setRuntimeDownload(null);
    try {
      await onBeforeStart?.();
    } catch (nextError) {
      closePendingAuthorizationWindow();
      setError(nextError instanceof Error ? nextError.message : String(nextError));
      setPhase('error');
      return;
    }
    let startedRequestId: string | null = null;
    const operation = startAuthentication({
      ...authArgs,
      // An older Machine rejects the whole start when it sees this field, so it
      // is only sent to daemons that advertised the negotiation.
      ...(methodId && canSelectAuthMethod ? { methodId } : {}),
      onProgress: (progress) => {
        if (!startedRequestId || activeAuthenticationRef.current?.requestId !== startedRequestId) {
          return;
        }
        const willAutoOpenAuthorization =
          progress.status === 'authorization' &&
          Boolean(progress.authorizationUrl) &&
          !progress.requiresAuthorizationConsent &&
          !autoStart &&
          !disableAutoOpenBrowser &&
          isAllowedAcpAuthorizationUrl(progress.authorizationUrl!);
        if (
          progress.status !== 'starting' &&
          progress.status !== 'runtime-download' &&
          !willAutoOpenAuthorization
        ) {
          closePendingAuthorizationWindow();
        }
        if (progress.status === 'starting') {
          // Launch resolution finished; any managed-runtime download is done.
          setRuntimeDownload(null);
        } else if (progress.status === 'runtime-download') {
          if (progress.runtimeName && progress.runtimePhase) {
            setRuntimeDownload(
              progress.runtimePhase === 'complete'
                ? null
                : {
                    runtimeName: progress.runtimeName,
                    phase: progress.runtimePhase,
                    percent: progress.runtimePercent,
                  }
            );
          }
        } else if (progress.status === 'authorization' && progress.authorizationUrl) {
          const nextAuthorization: AcpAuthorizationDetails = {
            authorizationUrl: progress.authorizationUrl,
            userCode: progress.userCode,
            acceptsAuthorizationCode: progress.acceptsAuthorizationCode,
            expiresInSeconds: progress.expiresInSeconds,
            interactionId: progress.interactionId,
            message: progress.message,
            requiresAuthorizationConsent: progress.requiresAuthorizationConsent,
          };
          setSubmittingInteraction(false);
          setAuthorization(nextAuthorization);
          setBrowserOpenFallback(false);
          setInteraction(null);
          interactionIdRef.current = progress.requiresAuthorizationConsent
            ? (progress.interactionId ?? null)
            : null;
          setFormValues({});
          setAuthorizationUrlCopied(false);
          if (!progress.requiresAuthorizationConsent && !autoStart && !disableAutoOpenBrowser) {
            if (!isAllowedAcpAuthorizationUrl(progress.authorizationUrl)) {
              setError(unsafeAuthorizationError);
            } else {
              void openProviderAuthorization(progress.authorizationUrl).then((opened) => {
                if (!opened && activeAuthenticationRef.current?.requestId === startedRequestId) {
                  setBrowserOpenFallback(true);
                }
              });
            }
          }
        } else if (
          progress.status === 'auth-methods' &&
          progress.interactionId &&
          progress.authMethods
        ) {
          setSubmittingInteraction(false);
          interactionIdRef.current = progress.interactionId;
          setInteraction({
            type: 'methods',
            interactionId: progress.interactionId,
            methods: progress.authMethods,
          });
          setAuthorization(null);
          setBrowserOpenFallback(false);
        } else if (
          progress.status === 'input-required' &&
          progress.interactionId &&
          progress.form
        ) {
          setSubmittingInteraction(false);
          interactionIdRef.current = progress.interactionId;
          setInteraction({
            type: 'form',
            interactionId: progress.interactionId,
            message: progress.message ?? '',
            form: progress.form,
          });
          setFormValues(
            Object.fromEntries(
              progress.form.fields.flatMap((field) =>
                field.type === 'secret' || field.defaultValue === undefined
                  ? []
                  : [[field.id, field.defaultValue]]
              )
            )
          );
          setAuthorization(null);
          setBrowserOpenFallback(false);
        } else if (progress.status === 'authenticated') {
          interactionIdRef.current = null;
          setAuthorization(null);
          setBrowserOpenFallback(false);
          setInteraction(null);
          setFormValues({});
          setAuthorizationCode('');
          setRuntimeDownload(null);
          setError(null);
          setPhase('verifying');
        } else if (progress.status === 'cancelled') {
          interactionIdRef.current = null;
          setBrowserOpenFallback(false);
          setFormValues({});
          setAuthorizationCode('');
          setRuntimeDownload(null);
          setError(null);
          setPhase('cancelled');
        } else if (progress.status === 'error') {
          interactionIdRef.current = null;
          setBrowserOpenFallback(false);
          setFormValues({});
          setAuthorizationCode('');
          setRuntimeDownload(null);
          setError(progress.error ?? null);
          setPhase('error');
        }
      },
    });
    startedRequestId = operation.requestId;
    activeAuthenticationRef.current = {
      requestId: operation.requestId,
      args: authArgs,
      runtime,
      workspaceId,
      cancel: () =>
        cancelAuthentication({
          machineId: authArgs.machineId,
          authenticationRequestId: operation.requestId,
        }),
      submitCode: (code) =>
        submitAuthorizationCode({
          machineId: authArgs.machineId,
          authenticationRequestId: operation.requestId,
          authorizationCode: code,
        }),
      submitInput: (interactionId, input) =>
        submitAuthenticationInput({
          machineId: authArgs.machineId,
          authenticationRequestId: operation.requestId,
          interactionId,
          input,
        }),
    };
    void operation.promise
      .then(async (response) => {
        if (activeAuthenticationRef.current?.requestId !== operation.requestId) return;
        if (response.disposition === 'authenticated') {
          if (response.capabilitiesRefreshed === false) {
            setError(
              response.error ??
                (response.authRequired
                  ? t('agents.authentication.failed', 'Authentication failed')
                  : t('agents.acpCapabilities.refreshError', 'Refresh failed'))
            );
            closePendingAuthorizationWindow();
            interactionIdRef.current = null;
            setFormValues({});
            setAuthorizationCode('');
            setPhase(response.authRequired ? 'error' : 'authenticated');
            if (!hasActiveJoinedMachineFlockRoom(runtime, machineId)) {
              void resyncMachineFlockRows(runtime, machineId).catch(() => undefined);
            }
            if (activeAuthenticationRef.current?.requestId === operation.requestId) {
              try {
                await onAuthenticatedWithoutCapabilities?.();
              } catch (reconcileError) {
                if (activeAuthenticationRef.current?.requestId === operation.requestId) {
                  setError((previous) => `${previous} · ${String(reconcileError)}`);
                }
              }
            }
            return;
          }
          closePendingAuthorizationWindow();
          interactionIdRef.current = null;
          setBrowserOpenFallback(false);
          setFormValues({});
          setAuthorizationCode('');
          setError(null);
          setPhase('authenticated');
          if (!hasActiveJoinedMachineFlockRoom(runtime, machineId)) {
            void resyncMachineFlockRows(runtime, machineId).catch(() => undefined);
          }
          if (activeAuthenticationRef.current?.requestId === operation.requestId) {
            await onAuthenticated?.();
          }
        } else if (response.disposition === 'cancelled') {
          closePendingAuthorizationWindow();
          interactionIdRef.current = null;
          setBrowserOpenFallback(false);
          setFormValues({});
          setAuthorizationCode('');
          setError(null);
          setPhase('cancelled');
        } else {
          closePendingAuthorizationWindow();
          interactionIdRef.current = null;
          setBrowserOpenFallback(false);
          setFormValues({});
          setAuthorizationCode('');
          setError(t('agents.authentication.failed', 'Authentication failed'));
          setPhase('error');
        }
      })
      .catch((nextError: unknown) => {
        if (activeAuthenticationRef.current?.requestId !== operation.requestId) return;
        closePendingAuthorizationWindow();
        interactionIdRef.current = null;
        setBrowserOpenFallback(false);
        setFormValues({});
        setAuthorizationCode('');
        setError(nextError instanceof Error ? nextError.message : String(nextError));
        setPhase('error');
      })
      .finally(() => {
        if (activeAuthenticationRef.current?.requestId !== operation.requestId) return;
        activeAuthenticationRef.current = null;
      });
  };

  const handleCancel = (): void => {
    const active = activeAuthenticationRef.current;
    if (!active) return;
    closePendingAuthorizationWindow();
    active.cancel();
  };

  const acceptAuthorizationConsent = async (options: { copyOnly: boolean }): Promise<void> => {
    const active = activeAuthenticationRef.current;
    if (!authorization) return;
    if (!options.copyOnly && !active) return;
    if (!isAllowedAcpAuthorizationUrl(authorization.authorizationUrl)) {
      setError(unsafeAuthorizationError);
      return;
    }

    const interactionId = authorization.interactionId;
    const needsConsent = Boolean(
      active &&
      authorization.requiresAuthorizationConsent &&
      interactionId &&
      interactionIdRef.current === interactionId
    );

    // Trigger popup/clipboard synchronously inside the user-gesture turn before any await.
    if (options.copyOnly) {
      try {
        await copyTextToClipboard(authorization.authorizationUrl);
        setAuthorizationUrlCopied(true);
      } catch {
        setError(t('agents.authentication.copyLinkFailed', 'Could not copy the sign-in link.'));
        return;
      }
    } else if (needsConsent) {
      closePendingAuthorizationWindow();
      pendingAuthorizationWindowRef.current = prepareAuthorizationWindow(
        t('agents.authentication.preparingBrowser', 'Preparing {{provider}} sign-in…', {
          provider,
        })
      );
    }

    if (needsConsent && active && interactionId) {
      setSubmittingInteraction(true);
      setError(null);
      try {
        await active.submitInput(interactionId, { action: 'accept' });
      } catch (nextError) {
        if (options.copyOnly) {
          setAuthorizationUrlCopied(false);
        } else {
          closePendingAuthorizationWindow();
        }
        if (
          activeAuthenticationRef.current?.requestId === active.requestId &&
          interactionIdRef.current === interactionId
        ) {
          setError(nextError instanceof Error ? nextError.message : String(nextError));
          setSubmittingInteraction(false);
        }
        return;
      }
      if (
        activeAuthenticationRef.current?.requestId !== active.requestId ||
        interactionIdRef.current !== interactionId
      ) {
        if (!options.copyOnly) {
          closePendingAuthorizationWindow();
        }
        return;
      }
      interactionIdRef.current = null;
      setSubmittingInteraction(false);
      setAuthorization((current) => {
        if (!current || current.interactionId !== interactionId) return current;
        return {
          ...current,
          authorizationUrl: current.authorizationUrl,
          requiresAuthorizationConsent: false,
        };
      });
    }

    if (options.copyOnly || !active) return;
    const opened = await openProviderAuthorization(authorization.authorizationUrl, true);
    if (activeAuthenticationRef.current?.requestId === active.requestId) {
      setBrowserOpenFallback(!opened);
    }
  };

  const handleOpenAuthorization = () => acceptAuthorizationConsent({ copyOnly: false });

  const handleCopyAuthorizationUrl = () => acceptAuthorizationConsent({ copyOnly: true });

  const handleSubmitInteraction = async (
    interactionId: string,
    input: {
      action: 'accept' | 'decline' | 'cancel';
      methodId?: string;
      content?: Record<string, unknown>;
    }
  ): Promise<void> => {
    const active = activeAuthenticationRef.current;
    if (!active || interactionIdRef.current !== interactionId) return;
    setSubmittingInteraction(true);
    setError(null);
    try {
      await active.submitInput(interactionId, input);
      if (interactionIdRef.current === interactionId) {
        interactionIdRef.current = null;
        setInteraction(null);
        setFormValues({});
      }
    } catch (nextError) {
      if (
        activeAuthenticationRef.current?.requestId === active.requestId &&
        interactionIdRef.current === interactionId
      ) {
        if (nextError instanceof AcpInputOutcomeUnknownError) {
          interactionIdRef.current = null;
          setInteraction(null);
          setFormValues({});
        }
        setError(nextError instanceof Error ? nextError.message : String(nextError));
      }
    } finally {
      if (activeAuthenticationRef.current?.requestId === active.requestId) {
        setSubmittingInteraction(false);
      }
    }
  };

  const handleCopyUserCode = async (): Promise<void> => {
    if (!authorization?.userCode) return;
    try {
      await copyTextToClipboard(authorization.userCode);
      setUserCodeCopied(true);
    } catch {
      setError(t('agents.authentication.copyCodeFailed', 'Could not copy the code.'));
    }
  };

  const handleSubmitAuthorizationCode = async (): Promise<void> => {
    const active = activeAuthenticationRef.current;
    const code = authorizationCode.trim();
    if (!active || active.authorizationCodeLocked || !code) return;
    active.authorizationCodeLocked = true;
    setSubmittingAuthorizationCode(true);
    setError(null);
    try {
      await active.submitCode(code);
      if (activeAuthenticationRef.current?.requestId === active.requestId) {
        setAuthorizationCode('');
        setAuthorizationCodeSubmitted(true);
      }
    } catch (nextError) {
      if (activeAuthenticationRef.current?.requestId === active.requestId) {
        if (nextError instanceof AcpInputOutcomeUnknownError) {
          setAuthorizationCode('');
          setAuthorizationCodeUnknown(true);
        } else {
          active.authorizationCodeLocked = false;
        }
        setError(nextError instanceof Error ? nextError.message : String(nextError));
      }
    } finally {
      if (activeAuthenticationRef.current?.requestId === active.requestId) {
        setSubmittingAuthorizationCode(false);
      }
    }
  };

  let runtimeDownloadText: string | null = null;
  if (phase === 'running' && runtimeDownload) {
    const runtimeLabel =
      getManagedBuiltinRuntimeByRuntimeName(runtimeDownload.runtimeName)?.displayName ??
      runtimeDownload.runtimeName;
    if (runtimeDownload.phase === 'downloading') {
      runtimeDownloadText =
        typeof runtimeDownload.percent === 'number'
          ? t(
              'agents.authentication.runtimeDownloadingPercent',
              'Downloading the {{runtime}} runtime… {{percent}}%',
              { runtime: runtimeLabel, percent: runtimeDownload.percent }
            )
          : t('agents.authentication.runtimeDownloading', 'Downloading the {{runtime}} runtime…', {
              runtime: runtimeLabel,
            });
    } else {
      runtimeDownloadText = t(
        'agents.authentication.runtimePreparing',
        'Preparing the {{runtime}} runtime…',
        { runtime: runtimeLabel }
      );
    }
  }

  // The advertised list replaces the single sign-in button: each row is the
  // action, so the reader picks the method instead of discovering the choice
  // only after a sign-in attempt has already started.
  const showAdvertisedMethods =
    advertisedMethods.length > 0 &&
    codexAuthMode !== 'api-key' &&
    phase !== 'running' &&
    phase !== 'verifying';
  const methodRows =
    layout === 'rows' && advertisedMethods.length > 0 && codexAuthMode !== 'api-key';

  const waitingStatus = (
    <>
      <span role="status" {...stylex.props(styles.waiting)}>
        {phase === 'verifying'
          ? t(
              'agents.authentication.verifyingCapabilities',
              'Sign-in completed. Verifying provider…'
            )
          : codexAuthMode === 'api-key'
            ? t('settings.agent.codex.verifyingKey', 'Verifying API Key')
            : t('agents.authentication.waiting', 'Waiting for {{provider}} sign-in', {
                provider,
              })}
        <span aria-hidden="true" {...stylex.props(styles.elapsed)}>
          {formatElapsed(elapsedSeconds)}
        </span>
      </span>
      <Button type="button" size="small" variant="ghost" onClick={handleCancel}>
        <Square {...stylex.props(catalog.icon)} />
        {t('common.cancel', 'Cancel')}
      </Button>
    </>
  );

  const actionMethodId = onlyMethodId ?? advertisedMethods[0]?.id;
  const actionAuthType =
    onlyMethodType ??
    (actionMethodId?.endsWith(':oauth')
      ? 'oauth'
      : actionMethodId?.endsWith(':api_key')
        ? 'api_key'
        : undefined);
  const actionLabel =
    actionAuthType === 'api_key'
      ? reauthentication
        ? t('lodyAgentConnections.updateKey', 'Update API key')
        : t('lodyAgentConnections.addKey', 'Add API key')
      : reauthentication
        ? t('agents.authentication.signInAgain', 'Sign in again')
        : t('agents.authentication.signInShort', 'Sign in');
  const actionTitle =
    actionAuthType === 'api_key'
      ? reauthentication
        ? t('lodyAgentConnections.updateProviderKey', 'Update {{provider}} API key', { provider })
        : t('lodyAgentConnections.addProviderKey', 'Add {{provider}} API key', { provider })
      : t('agents.authentication.signInToProvider', 'Sign in to {{provider}}', { provider });

  const showAuthorization = phase === 'running' && !!authorization && !authorizationCodeUnknown;
  const details = (
    <div {...stylex.props(methodRows ? styles.rowsDetail : styles.detail)}>
      {(methodRows || layout === 'action') && phase === 'authenticated' ? (
        <span {...stylex.props(styles.success)}>
          {t('agents.authentication.succeeded', '{{provider}} sign-in completed', { provider })}
        </span>
      ) : null}
      {methodRows || layout === 'action' ? null : (
        <div {...stylex.props(styles.actions)}>
          {waiting ? (
            waitingStatus
          ) : showAdvertisedMethods ? null : (
            <Button
              type="button"
              size="small"
              variant="secondary"
              disabled={!authArgs || !interactiveProtocolSupported}
              onClick={handleStart}
            >
              <LogIn {...stylex.props(catalog.icon)} />
              {codexAuthMode === 'api-key'
                ? reauthentication || phase === 'authenticated'
                  ? t('settings.agent.codex.updateKey', 'Update API Key')
                  : t('settings.agent.codex.enterKey', 'Enter API Key')
                : phase === 'error' || phase === 'cancelled'
                  ? t('agents.authentication.retry', 'Retry {{provider}} sign-in', { provider })
                  : phase === 'authenticated' || reauthentication
                    ? t('agents.authentication.signInAgain', 'Sign in again')
                    : t('agents.authentication.signIn', 'Sign in with {{provider}}', {
                        provider,
                      })}
            </Button>
          )}
          {phase === 'authenticated' ? (
            <span {...stylex.props(styles.success)}>
              {t('agents.authentication.succeeded', '{{provider}} sign-in completed', {
                provider,
              })}
            </span>
          ) : null}
        </div>
      )}
      {!interactiveProtocolSupported ? (
        <p {...stylex.props(styles.hint)}>
          {t(
            'agents.authentication.machineUpgradeRequired',
            'Update the target Machine to use interactive authentication for this Provider.'
          )}
        </p>
      ) : null}
      {remoteSorbet && layout !== 'action' ? (
        <p {...stylex.props(styles.hint)}>
          {t(
            'agents.authentication.remoteSorbetHelp',
            'This Lody Agent runs on a remote machine. If offered, choose device sign-in or a method that lets you copy a code or return URL into Lody. A localhost callback points to the remote machine, not this device; it will not complete in your local browser.'
          )}
        </p>
      ) : null}
      {runtimeDownloadText ? (
        <p {...stylex.props(styles.runtimeNote)}>{runtimeDownloadText}</p>
      ) : null}
      {showAdvertisedMethods && !methodRows && layout !== 'action' ? (
        <AcpAuthenticationInteractionView
          interaction={{
            type: 'methods',
            interactionId: 'advertised-methods',
            methods: advertisedMethods,
          }}
          values={EMPTY_FORM_VALUES}
          submitting={false}
          onValuesChange={() => {}}
          onSubmit={(input) => {
            if (input.action === 'accept')
              void startAuthenticationFromPersistedConfig(input.methodId);
          }}
        />
      ) : null}
      {showAuthorization && authorization ? (
        <AcpAuthenticationAuthorizationView
          provider={provider}
          authorization={authorization}
          dialog={layout === 'action'}
          authorizationCode={authorizationCode}
          authorizationCodeSubmitted={authorizationCodeSubmitted}
          submittingAuthorizationCode={submittingAuthorizationCode}
          userCodeCopied={userCodeCopied}
          authorizationUrlCopied={authorizationUrlCopied}
          disableAutoOpenBrowser={disableAutoOpenBrowser}
          onOpenAuthorization={() => void handleOpenAuthorization()}
          browserOpenFallback={browserOpenFallback}
          onFallbackOpen={() => setBrowserOpenFallback(false)}
          onCopyAuthorizationUrl={() => void handleCopyAuthorizationUrl()}
          onCopyUserCode={() => void handleCopyUserCode()}
          onAuthorizationCodeChange={setAuthorizationCode}
          onSubmitAuthorizationCode={() => void handleSubmitAuthorizationCode()}
          authorizationConsentPending={submittingInteraction}
          manualAuthorizationResult={
            remoteSorbet || (cliType === 'builtin' && agentType === 'antigravity')
          }
        />
      ) : null}
      {phase === 'running' && interaction ? (
        <AcpAuthenticationInteractionView
          interaction={interaction}
          dialog={layout === 'action'}
          submitLabel={
            layout === 'action' && actionMethodId?.endsWith(':api_key')
              ? t('lodyAgentConnections.saveKey')
              : t('common.continue', 'Continue')
          }
          onCancel={() => {
            setActionOpen(false);
            handleCancel();
          }}
          values={formValues}
          submitting={submittingInteraction}
          onValuesChange={setFormValues}
          onSubmit={(input) => void handleSubmitInteraction(interaction.interactionId, input)}
        />
      ) : null}
      {error ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {error}
        </p>
      ) : null}
    </div>
  );

  const autoStarted = useRef(false);
  useEffect(() => {
    if (
      !autoStart ||
      autoStarted.current ||
      !authArgs ||
      !interactiveProtocolSupported ||
      !canSelectAuthMethod ||
      !actionMethodId
    )
      return;
    autoStarted.current = true;
    onAutoStart?.();
    setActionOpen(true);
    void startAuthenticationFromPersistedConfig(actionMethodId);
  }, [
    autoStart,
    authArgs,
    interactiveProtocolSupported,
    canSelectAuthMethod,
    actionMethodId,
    onAutoStart,
  ]);

  if (layout === 'action' && !actionMethodId) return null;

  return (
    <div
      {...stylex.props(
        styles.root,
        !compact && surface.formBlock,
        layout === 'rows' && !methodRows && styles.rowsFallback
      )}
    >
      {layout === 'action' ? (
        <Button
          type="button"
          size="small"
          variant={actionVariant}
          disabled={waiting || !authArgs || !interactiveProtocolSupported || !canSelectAuthMethod}
          aria-busy={waiting || undefined}
          onClick={() => {
            setActionOpen(true);
            void startAuthenticationFromPersistedConfig(actionMethodId);
          }}
        >
          {waiting ? <Spinner size="small" label={null} /> : null}
          {actionLabel}
        </Button>
      ) : methodRows ? (
        <div {...stylex.props(styles.methodRows)}>
          {advertisedMethods.map((method, index) => (
            <div
              key={method.id}
              data-auth-method-id={method.id}
              {...stylex.props(surface.line, index > 0 && surface.lineRuled, styles.methodRow)}
            >
              <span {...stylex.props(catalog.glyph)} aria-hidden="true">
                {agentType === 'sorbet' && sorbetAuthProviderId(method.id) ? (
                  <SorbetProviderIcon
                    providerId={sorbetAuthProviderId(method.id)!}
                    className={stylex.props(catalog.icon).className}
                    fallback={<LogIn {...stylex.props(catalog.icon)} />}
                  />
                ) : (
                  <LogIn {...stylex.props(catalog.icon)} />
                )}
              </span>
              <div {...stylex.props(catalog.body)}>
                <span {...stylex.props(catalog.name)}>{method.name ?? method.id}</span>
                {method.description ? (
                  <span {...stylex.props(catalog.meta)}>{method.description}</span>
                ) : null}
              </div>
              <div {...stylex.props(catalog.actions)}>
                {waiting && runningMethodId === method.id ? (
                  waitingStatus
                ) : (
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={waiting || !authArgs || !interactiveProtocolSupported}
                    onClick={() => {
                      setActionOpen(true);
                      void startAuthenticationFromPersistedConfig(method.id);
                    }}
                  >
                    {t('agents.authentication.signInShort', 'Sign in')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {layout === 'action' || methodRows ? (
        <Dialog.Root
          open={actionOpen}
          onOpenChange={(open) => {
            setActionOpen(open);
            if (!open && waiting) handleCancel();
          }}
        >
          <Dialog.Content width="420px">
            <Dialog.Header>
              <Dialog.Title>
                {layout === 'action'
                  ? actionTitle
                  : (advertisedMethods.find((method) => method.id === runningMethodId)?.name ??
                    provider)}
              </Dialog.Title>
            </Dialog.Header>
            {waiting && !interaction && !showAuthorization ? waitingStatus : null}
            {details}
            {phase === 'authenticated' ? (
              <Dialog.Footer>
                <Button onClick={() => setActionOpen(false)}>{t('common.done', 'Done')}</Button>
              </Dialog.Footer>
            ) : null}
          </Dialog.Content>
        </Dialog.Root>
      ) : (
        details
      )}
    </div>
  );
}

export function AcpAuthenticationAuthorizationView({
  provider,
  authorization,
  dialog = false,
  authorizationCode,
  authorizationCodeSubmitted,
  submittingAuthorizationCode,
  userCodeCopied,
  authorizationUrlCopied = false,
  disableAutoOpenBrowser = false,
  onOpenAuthorization,
  browserOpenFallback = false,
  onFallbackOpen,
  onCopyAuthorizationUrl,
  onCopyUserCode,
  onAuthorizationCodeChange,
  onSubmitAuthorizationCode,
  authorizationConsentPending = false,
  manualAuthorizationResult = false,
}: {
  provider: string;
  authorization: AcpAuthorizationDetails;
  dialog?: boolean;
  authorizationCode: string;
  authorizationCodeSubmitted: boolean;
  submittingAuthorizationCode: boolean;
  userCodeCopied: boolean;
  authorizationUrlCopied?: boolean;
  disableAutoOpenBrowser?: boolean;
  onOpenAuthorization: () => void;
  browserOpenFallback?: boolean;
  onFallbackOpen?: () => void;
  onCopyAuthorizationUrl?: () => void;
  onCopyUserCode: () => void;
  onAuthorizationCodeChange: (value: string) => void;
  onSubmitAuthorizationCode: () => void;
  authorizationConsentPending?: boolean;
  manualAuthorizationResult?: boolean;
}) {
  const { t } = useTranslation();
  const authorizationCodeInputId = useId();
  const browserInstructionsId = useId();
  const codeHelpId = useId();
  const isManualReturn = authorization.acceptsAuthorizationCode && manualAuthorizationResult;
  const manualReturnInstructions = t(
    'agents.authentication.authorizationResultHelp',
    'After signing in, paste the authorization code or final URL here.'
  );
  const showCodeHelp = !isManualReturn || !!authorization.message;
  const canSubmitCode = !submittingAuthorizationCode && !!authorizationCode.trim();
  const expiryMinutes = authorization.expiresInSeconds
    ? Math.ceil(authorization.expiresInSeconds / 60)
    : null;
  const isolatedBrowserHint = disableAutoOpenBrowser
    ? t(
        'agents.authentication.isolatedBrowserHint',
        'Automatic browser launch is paused for isolated accounts. Open the page or copy the link into another browser profile or private window.'
      )
    : null;

  return (
    <div {...stylex.props(!dialog && surface.formBlock, styles.block)}>
      <div {...stylex.props(styles.blockHead)}>
        <div {...stylex.props(styles.text)}>
          <p {...stylex.props(styles.title)}>
            {t('agents.authentication.finishInBrowser', 'Finish signing in to {{provider}}', {
              provider,
            })}
          </p>
          {!authorizationCodeSubmitted ? (
            <p id={browserInstructionsId} {...stylex.props(styles.hint, styles.titleHint)}>
              {authorization.message ??
                (isManualReturn
                  ? manualReturnInstructions
                  : (isolatedBrowserHint ??
                    t(
                      'agents.authentication.browserOpened',
                      'Complete authorization in the browser window, then return to Lody.'
                    )))}
            </p>
          ) : null}
        </div>
        {!authorizationCodeSubmitted ? (
          <div {...stylex.props(styles.actions)}>
            {onCopyAuthorizationUrl &&
            isAllowedAcpAuthorizationUrl(authorization.authorizationUrl) ? (
              <Button
                type="button"
                size="small"
                variant={disableAutoOpenBrowser ? 'primary' : 'secondary'}
                disabled={authorizationConsentPending || submittingAuthorizationCode}
                onClick={onCopyAuthorizationUrl}
              >
                {authorizationUrlCopied ? (
                  <Check {...stylex.props(catalog.icon)} />
                ) : (
                  <Copy {...stylex.props(catalog.icon)} />
                )}
                {authorizationUrlCopied
                  ? t('agents.authentication.linkCopied', 'Copied link')
                  : authorization.requiresAuthorizationConsent
                    ? t('agents.authentication.authorizeAndCopyLink', 'Authorize and copy link')
                    : t('agents.authentication.copyLink', 'Copy link')}
              </Button>
            ) : null}
            <Button
              type="button"
              size="small"
              variant="secondary"
              disabled={authorizationConsentPending || submittingAuthorizationCode}
              onClick={onOpenAuthorization}
            >
              {authorizationConsentPending ? (
                <Spinner size="small" />
              ) : (
                <ExternalLink {...stylex.props(catalog.icon)} />
              )}
              {authorization.requiresAuthorizationConsent
                ? t('agents.authentication.authorizeAndOpen', 'Authorize and open page')
                : t('agents.authentication.openAuthorization', 'Open authorization page')}
            </Button>
          </div>
        ) : null}
      </div>

      {browserOpenFallback &&
      !authorizationCodeSubmitted &&
      !authorization.requiresAuthorizationConsent &&
      isAllowedAcpAuthorizationUrl(authorization.authorizationUrl) ? (
        <p {...stylex.props(styles.hint)}>
          {t('agents.authentication.browserDidNotOpen', "Didn't open automatically?")}{' '}
          <a
            href={authorization.authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
            {...stylex.props(styles.fallbackLink)}
            onClick={(event) => {
              if (isElectronRenderer() || isNativeAppShell()) {
                event.preventDefault();
                onOpenAuthorization();
                return;
              }
              onFallbackOpen?.();
            }}
          >
            {t('agents.authentication.openLinkFallback', 'Click here')}
          </a>
        </p>
      ) : null}

      {isolatedBrowserHint &&
      !authorizationCodeSubmitted &&
      (authorization.message || isManualReturn) ? (
        <p {...stylex.props(styles.hint)}>{isolatedBrowserHint}</p>
      ) : null}

      {authorization.requiresAuthorizationConsent ? (
        <code {...stylex.props(styles.url)}>{authorization.authorizationUrl}</code>
      ) : null}

      {authorization.userCode ? (
        <div {...stylex.props(styles.stack)}>
          <div {...stylex.props(styles.codeRow)}>
            <div {...stylex.props(styles.text)}>
              <p {...stylex.props(styles.codeLabel)}>
                {t('agents.authentication.oneTimeCode', 'One-time code')}
              </p>
              <code {...stylex.props(styles.code)}>{authorization.userCode}</code>
            </div>
            <Button type="button" size="small" variant="ghost" onClick={onCopyUserCode}>
              {userCodeCopied ? (
                <Check {...stylex.props(catalog.icon)} />
              ) : (
                <Copy {...stylex.props(catalog.icon)} />
              )}
              {userCodeCopied
                ? t('agents.authentication.codeCopied', 'Copied')
                : t('agents.authentication.copyCode', 'Copy code')}
            </Button>
          </div>
          <p {...stylex.props(styles.hint)}>
            {expiryMinutes
              ? t(
                  'agents.authentication.enterCodeWithExpiry',
                  'Enter this code on the authorization page. It expires in {{minutes}} minutes.',
                  { minutes: expiryMinutes }
                )
              : t('agents.authentication.enterCode', 'Enter this code on the authorization page.')}
          </p>
        </div>
      ) : null}

      {authorizationCodeSubmitted ? (
        <span role="status" {...stylex.props(styles.codeReceipt)}>
          <Check aria-hidden="true" {...stylex.props(catalog.icon)} />
          {t('agents.authentication.codeSubmitted', 'Submitted')}
        </span>
      ) : authorization.acceptsAuthorizationCode ? (
        <div {...stylex.props(styles.stack)}>
          <UiField.Label htmlFor={authorizationCodeInputId}>
            {isManualReturn
              ? t('agents.authentication.authorizationResult', 'Authorization code or URL')
              : t('agents.authentication.authorizationCode', 'Authorization code')}
          </UiField.Label>
          <div {...stylex.props(styles.submitRow)}>
            <div {...stylex.props(styles.submitInput)}>
              <Input
                id={authorizationCodeInputId}
                type="password"
                value={authorizationCode}
                aria-describedby={showCodeHelp ? codeHelpId : browserInstructionsId}
                readOnly={submittingAuthorizationCode}
                autoComplete="one-time-code"
                spellCheck={false}
                placeholder={
                  isManualReturn
                    ? t(
                        'agents.authentication.authorizationResultPlaceholder',
                        'Paste the code or final redirect URL'
                      )
                    : t(
                        'agents.authentication.authorizationCodePlaceholder',
                        'Paste the code from the browser'
                      )
                }
                onChange={(event) => onAuthorizationCodeChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (canSubmitCode) onSubmitAuthorizationCode();
                  }
                }}
              />
            </div>
            <Button
              type="button"
              size="medium"
              disabled={!canSubmitCode}
              onClick={onSubmitAuthorizationCode}
            >
              {submittingAuthorizationCode ? <Spinner size="small" /> : null}
              {t('agents.authentication.submitCode', 'Continue')}
            </Button>
          </div>
          {showCodeHelp ? (
            <p id={codeHelpId} {...stylex.props(styles.hint)}>
              {isManualReturn
                ? manualReturnInstructions
                : t(
                    'agents.authentication.authorizationCodeHelp',
                    'Only needed if the browser shows a code instead of returning automatically.'
                  )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function AcpAuthenticationInteractionView({
  interaction,
  values,
  submitting,
  onValuesChange,
  onSubmit,
  dialog = false,
  submitLabel,
  onCancel,
}: {
  interaction: AuthenticationInteraction;
  dialog?: boolean;
  submitLabel?: ReactNode;
  onCancel?: () => void;
  values: Record<string, string>;
  submitting: boolean;
  onValuesChange: (values: Record<string, string>) => void;
  onSubmit: (input: {
    action: 'accept' | 'decline' | 'cancel';
    methodId?: string;
    content?: Record<string, unknown>;
  }) => void;
}) {
  const { t } = useTranslation();
  if (interaction.type === 'methods') {
    const methods = interaction.methods.filter(
      (method): method is MachineAcpAuthMethodSummary & { id: string } =>
        method.type === 'agent' && !!method.id
    );
    return (
      <div {...stylex.props(surface.formBlock, styles.block)}>
        <p {...stylex.props(styles.title)}>
          {t('agents.authentication.chooseMethod', 'Choose a sign-in method')}
        </p>
        <div {...stylex.props(styles.methods)}>
          {methods.map((method) => (
            <button
              key={method.id}
              type="button"
              disabled={submitting}
              onClick={() => onSubmit({ action: 'accept', methodId: method.id })}
              {...stylex.props(surface.listRow, styles.method, submitting && styles.methodDisabled)}
            >
              <span {...stylex.props(styles.methodBody)}>
                <span {...stylex.props(styles.methodName)}>{method.name ?? method.id}</span>
                {method.description ? (
                  <span {...stylex.props(styles.methodDescription)}>{method.description}</span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const fields = interaction.form.fields;
  const invalid = fields.some((field) => field.required && !(values[field.id] ?? '').trim());
  const localize = (text: string | undefined): string | undefined =>
    localizeAuthPromptText(text, t);
  const soleField = fields.length === 1 ? fields[0] : undefined;
  const heading =
    localize(interaction.form.title) ??
    t('agents.authentication.additionalInformation', 'Additional information');
  const hint = localize(interaction.message) || localize(interaction.form.description);
  const soleFieldLabel = localize(soleField?.label);
  const sameText = (left: string | undefined, right: string | undefined): boolean =>
    left !== undefined && right !== undefined && left.trim() === right.trim();
  // A single-field prompt carries the same sentence as heading, hint, and field
  // label. Show it once, on the field label, instead of repeating it above.
  const showHeading = !dialog && !sameText(heading, soleFieldLabel) && !sameText(heading, hint);
  const showHint =
    !!hint && !sameText(hint, soleFieldLabel) && !(showHeading && sameText(hint, heading));
  const submit = (): void => {
    if (submitting || invalid) return;
    const content: Record<string, unknown> = {};
    for (const field of fields) {
      const value = values[field.id];
      if (field.type === 'text') content[field.id] = value ?? '';
      else if (value) content[field.id] = value;
    }
    onSubmit({ action: 'accept', content });
  };
  return (
    <div {...stylex.props(!dialog && surface.formBlock, styles.block)}>
      {showHeading || showHint ? (
        <div {...stylex.props(styles.text)}>
          {showHeading ? <p {...stylex.props(styles.title)}>{heading}</p> : null}
          {showHint ? <p {...stylex.props(styles.hint, styles.titleHint)}>{hint}</p> : null}
        </div>
      ) : null}
      {fields.map((field, index) => (
        <div key={field.id} {...stylex.props(styles.stack)}>
          <UiField.Label>
            {localize(field.label) ?? field.label}
            {!field.required ? ` ${t('common.optional', '(optional)')}` : ''}
          </UiField.Label>
          {field.type === 'select' ? (
            <Select.Root
              items={[
                ...(field.required
                  ? []
                  : [
                      {
                        value: null,
                        label: t('agents.authentication.selectOption', 'Select an option'),
                      },
                    ]),
                ...field.options.map((option) => ({ value: option.value, label: option.label })),
              ]}
              value={values[field.id] || null}
              disabled={submitting}
              onValueChange={(value) => onValuesChange({ ...values, [field.id]: value ?? '' })}
            >
              <Select.Trigger>
                <Select.Value
                  placeholder={t('agents.authentication.selectOption', 'Select an option')}
                />
              </Select.Trigger>
              <Select.Content>
                {!field.required ? (
                  <Select.Item value={null}>
                    {t('agents.authentication.selectOption', 'Select an option')}
                  </Select.Item>
                ) : null}
                {field.options.map((option) => (
                  <Select.Item key={option.value} value={option.value}>
                    {option.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          ) : (
            <Input
              type={field.type === 'secret' ? 'password' : 'text'}
              value={values[field.id] ?? ''}
              placeholder={field.placeholder}
              autoFocus={index === 0}
              disabled={submitting}
              autoComplete={field.type === 'secret' ? 'off' : undefined}
              spellCheck={false}
              onChange={(event) => onValuesChange({ ...values, [field.id]: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          )}
          {field.description ? (
            <p {...stylex.props(styles.hint)}>{localize(field.description)}</p>
          ) : null}
        </div>
      ))}
      {dialog ? (
        <Dialog.Footer>
          <Button type="button" variant="secondary" onClick={onCancel}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button type="button" disabled={submitting || invalid} onClick={submit}>
            {submitting ? <Spinner size="small" /> : null}
            {submitLabel ?? t('common.continue', 'Continue')}
          </Button>
        </Dialog.Footer>
      ) : (
        <div {...stylex.props(styles.answer)}>
          <Button type="button" size="small" disabled={submitting || invalid} onClick={submit}>
            {submitting ? <Spinner size="small" /> : null}
            {t('common.continue', 'Continue')}
          </Button>
        </div>
      )}
    </div>
  );
}

function getAcpAuthenticationAccountName(agentType: string): string | undefined {
  if (agentType === 'antigravity') return 'Google';
  if (agentType === 'claude') return 'Claude';
  if (agentType === 'codex') return 'ChatGPT';
  if (agentType === 'kimi') return 'Kimi';
  if (agentType === 'grok') return 'xAI';
  if (agentType === 'minimax') return 'MiniMax';
  return undefined;
}

function prepareAuthorizationWindow(message: string): Window | null {
  if (typeof window === 'undefined' || isElectronRenderer() || isNativeAppShell()) {
    return null;
  }
  let popup: Window | null = null;
  try {
    popup = window.open('', '_blank');
    if (!popup) return null;
    popup.opener = null;
    popup.document.title = 'Lody';
    popup.document.body.textContent = message;
    popup.document.body.style.cssText =
      'margin:0;min-height:100vh;display:grid;place-items:center;font:14px system-ui;color:#555';
    return popup;
  } catch {
    if (popup && !popup.closed) popup.close();
    return null;
  }
}

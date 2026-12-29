import { toShared } from '@/platform/process-options';
import type { ChildProcess } from 'child_process';
import os from 'os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openSorbetControl, type AuthEvent, type AuthPrompt } from '@sorbetai/control';
import './sorbet-oauth-flows';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AuthMethod } from '@agentclientprotocol/sdk/unstable';
import { negotiateWireDriverOnStream } from './drivers/negotiate-connection';
import { toSendOptions } from './drivers/shared/wire-codecs';
import { toLegacyAuthMethods } from './drivers/v2/v2-legacy-compat';
import { z } from 'zod';
import type {
  AgentConfigCliType,
  BuiltinCliType,
  BuiltinRuntimeOverrides,
  CustomAcpLaunchSpec,
  MachineAcpAuthenticationForm,
} from '@lody/shared';
import {
  ACP_AUTHENTICATION_FORM_MAX_BYTES,
  ACP_AUTH_FORM_FIELD_MAX_COUNT,
  ACP_AUTH_ID_MAX_LENGTH,
  ACP_AUTH_LABEL_MAX_LENGTH,
  ACP_AUTH_SELECT_OPTION_MAX_COUNT,
  ACP_AUTH_TEXT_MAX_LENGTH,
  ACP_AUTHORIZATION_URL_MAX_LENGTH,
  getLodyElicitationMeta,
  getManagedBuiltinRuntimeByAgentType,
  hasBuiltinEnvAuthentication,
  isAcpAuthenticationFormWithinByteLimit,
  isManagedBuiltinAgentType,
  usesAcpProtocolAuthentication,
} from '@lody/shared';

import { withoutElectronBootstrapCredentials } from '@/electron-bootstrap-env';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import {
  AcpAgentAuthorizationOutputParser,
  BuiltinAuthenticationOutputParser,
} from './acp-authentication-output';
import { prepareSuppressedBrowserLaunch } from './acp-authentication-browser-suppression';
import {
  daemonProtocolVersionCache,
  shutdownLocalAcpAgent,
  spawnAcpProcess,
  prepareAcpProcessEnvironmentLegacy,
  terminateAcpProcessTree,
} from './acp-runner';
import { startProcessLegacy } from '@lody/shared/node/process';

import type { NodeProcessApi } from '@lody/shared/node/process';
import type { ManagedRuntimeProgressEvent } from './managed-agent-runtime';
import { createStdinWritableStream, createStdoutReadableStream } from '@/utils/stream';
import { getLoginShellEnvLegacy } from './login-shell-env';
import { appendStderrTail, createAcpStartupMonitor } from './acp-startup-monitor';
import { runNpxStartupWithRecovery } from './acp-npx-startup-policy';
import { withLodyNpmCacheForNpx } from './npx-cache';
import { withAcpSessionStartSlot } from './acp-session-start-gate';
import { withLoopbackNoProxy } from '@lody/shared/proxy-env';
import { scrubInheritedClaudeAuthEnv, shouldScrubClaudeAuthEnv } from './claude-env-conflict';
import {
  mergeACPProcessEnv,
  mergeLoginShellEnv,
  resolveACPProcessLaunchAsync,
  resolveBuiltinAuthenticationProcessLaunch,
  type ResolvedACPProcessLaunch,
  withDefaultAcpPathEntries,
} from './setting';

export type AcpAuthenticationProgressEvent =
  | { status: 'starting' }
  | { status: 'auth-methods'; interactionId: string; authMethods: AuthMethod[] }
  | {
      status: 'authorization';
      authorizationUrl: string;
      userCode?: string;
      acceptsAuthorizationCode?: boolean;
      expiresInSeconds?: number;
      interactionId?: string;
      message?: string;
      requiresAuthorizationConsent?: boolean;
    }
  | {
      status: 'input-required';
      interactionId: string;
      message: string;
      form: MachineAcpAuthenticationForm;
    }
  | {
      /**
       * The builtin login command needs a managed runtime that is not
       * installed yet; it is being downloaded before the process can spawn.
       */
      status: 'runtime-download';
      runtimeName: string;
      runtimePhase: ManagedRuntimeProgressEvent['phase'];
      runtimePercent?: number;
    }
  | { status: 'output'; stream: 'stdout' | 'stderr'; output: string }
  | { status: 'authenticated' }
  | { status: 'cancelled' }
  | { status: 'error'; error: string };

export type AcpAuthenticationResult =
  | {
      success: true;
      disposition: 'authenticated' | 'cancelled' | 'not-running' | 'input-accepted';
    }
  | {
      success: false;
      disposition: 'error';
      error: string;
    };

// Finish before the UI/RPC 300s deadline, leaving enough time for graceful
// termination, SIGKILL escalation, and the final response to travel back.
const DEFAULT_AUTHENTICATION_TIMEOUT_MS = 285_000;
const DEFAULT_TERMINATION_GRACE_MS = 3_000;
const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 15_000;
/** Bound on waiting for a SIGKILLed status probe tree to disappear. */
const STATUS_PROBE_KILL_WAIT_MS = 2_000;

const BUILTIN_AUTH_METHODS = {
  // Pi credentials are configured through the official Pi CLI on the host.
  antigravity: [
    {
      id: 'google-login',
      name: 'Google',
      description: 'Sign in with a Google account',
      type: 'terminal',
      args: ['--login'],
    },
  ],
  pi: [],
  devin: [],
  kimi: [
    {
      id: 'login',
      name: 'Kimi Code',
      description: 'Sign in with Kimi Code',
      type: 'terminal',
      args: ['--login'],
    },
  ],
  grok: [
    {
      id: 'xai-device-login',
      name: 'xAI',
      description: 'Sign in with an xAI account',
      type: 'terminal',
      args: ['login', '--device-auth'],
    },
  ],
  claude: [
    {
      id: 'claude-ai-login',
      name: 'Claude subscription',
      description: 'Sign in with a Claude Pro, Max, Team, or Enterprise subscription',
      type: 'terminal',
      args: ['auth', 'login', '--claudeai'],
    },
  ],
  codex: [
    {
      id: 'chat-gpt',
      name: 'ChatGPT',
      description: 'Sign in with a ChatGPT account',
    },
  ],
} satisfies Record<BuiltinCliType, readonly AuthMethod[]>;

type RunningAuthentication = {
  agentType: string;
  slotKey: string;
  child?: ChildProcess;
  requestId: string;
  cancelled: boolean;
  timedOut: boolean;
  terminating: boolean;
  hasActiveCustody: boolean;
  acceptsAuthorizationCode: boolean;
  authorizationCodeSubmitted: boolean;
  abortController: AbortController;
  cleanupBrowserSuppression?: () => Promise<void>;
  pendingInteraction?: {
    id: string;
    resolve: (input: AcpAuthenticationInteractionInput) => void;
  };
};

type AcpAuthenticationInteractionInput =
  | { action: 'accept'; methodId?: string; content?: Record<string, unknown> }
  | { action: 'decline' | 'cancel' };

const AcpAuthenticationInteractionInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('accept'),
      methodId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z.object({ action: z.enum(['decline', 'cancel']) }).strict(),
]);

type AcpAuthenticationManagerOptions = {
  authenticationTimeoutMs?: number;
  terminationGraceMs?: number;
  nodeProcess?: NodeProcessApi;
  resolveLoginShellEnv?: typeof getLoginShellEnvLegacy;
  resolveAuthenticationProcessLaunch?: typeof resolveBuiltinAuthenticationProcessLaunch;
};

export type BuiltinAuthenticationProbeResult =
  | { status: 'authenticated' }
  | { status: 'unauthenticated'; authMethods: readonly AuthMethod[] }
  | { status: 'unknown' };

type ProbeBuiltinAuthenticationOptions = {
  cliType: AgentConfigCliType;
  agentType: string;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  env?: NodeJS.ProcessEnv;
  userExplicitEnv?: Record<string, string>;
  managedProfile?: ManagedProfileExecution;
  onManagedRuntimeProgress?: Parameters<
    typeof resolveBuiltinAuthenticationProcessLaunch
  >[0]['onManagedRuntimeProgress'];
  logger: Logger;
  signal?: AbortSignal;
  statusProbeTimeoutMs?: number;
  nodeProcess?: NodeProcessApi;
  resolveLoginShellEnv?: typeof getLoginShellEnvLegacy;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function isAllowedAuthorizationUrl(value: string): boolean {
  if (value.length > ACP_AUTHORIZATION_URL_MAX_LENGTH) return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function toAuthenticationForm(request: unknown): MachineAcpAuthenticationForm | null {
  const rawRequest = asRecord(request);
  const schema = asRecord(rawRequest?.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (!rawRequest || rawRequest.mode !== 'form' || !schema || !properties) return null;
  const propertyEntries = Object.entries(properties);
  if (propertyEntries.length === 0 || propertyEntries.length > ACP_AUTH_FORM_FIELD_MAX_COUNT) {
    return null;
  }
  if (
    (typeof schema.title === 'string' && schema.title.length > ACP_AUTH_LABEL_MAX_LENGTH) ||
    (typeof schema.description === 'string' && schema.description.length > ACP_AUTH_TEXT_MAX_LENGTH)
  ) {
    return null;
  }
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) || schema.required.some((value) => typeof value !== 'string'))
  ) {
    return null;
  }
  const required = new Set((schema.required as string[] | undefined) ?? []);
  if ([...required].some((id) => !Object.hasOwn(properties, id))) return null;
  const fields: MachineAcpAuthenticationForm['fields'] = [];
  for (const [id, rawProperty] of propertyEntries) {
    const property = asRecord(rawProperty);
    if (!property || property.type !== 'string') return null;
    const label = typeof property.title === 'string' && property.title.trim() ? property.title : id;
    const description = typeof property.description === 'string' ? property.description : undefined;
    const minLength = property.minLength;
    if (
      minLength !== undefined &&
      (typeof minLength !== 'number' || !Number.isInteger(minLength) || minLength < 0)
    ) {
      return null;
    }
    // A present key is not necessarily a non-empty value: Sorbet emits
    // minLength: 0 for prompts whose provider treats a blank answer as valid.
    const allowsEmpty = minLength === 0;
    if (
      !id.trim() ||
      id.length > ACP_AUTH_ID_MAX_LENGTH ||
      !label.trim() ||
      label.length > ACP_AUTH_LABEL_MAX_LENGTH ||
      (description?.length ?? 0) > ACP_AUTH_TEXT_MAX_LENGTH
    ) {
      return null;
    }
    const meta = asRecord(property._meta);
    const secret =
      getLodyElicitationMeta(property._meta)?.secret === true ||
      meta?.secret === true ||
      meta?.sensitive === true ||
      property.format === 'password';
    // Defaults travel in retained Machine RPC progress. Never copy a secret
    // default into that durable progress stream, even if the provider supplied one.
    const defaultValue =
      !secret && typeof property.default === 'string' ? property.default : undefined;
    if ((defaultValue?.length ?? 0) > ACP_AUTH_TEXT_MAX_LENGTH) return null;
    if (
      (property.oneOf !== undefined && !Array.isArray(property.oneOf)) ||
      (property.enum !== undefined && !Array.isArray(property.enum))
    ) {
      return null;
    }
    const titledOptions = Array.isArray(property.oneOf)
      ? property.oneOf.map((rawOption) => {
          const option = asRecord(rawOption);
          if (!option || typeof option.const !== 'string' || !option.const) return null;
          const optionLabel =
            typeof option.title === 'string' && option.title.trim() ? option.title : option.const;
          return { value: option.const, label: optionLabel };
        })
      : [];
    const enumOptions = Array.isArray(property.enum)
      ? property.enum.map((value) =>
          typeof value === 'string' && value ? { value, label: value } : null
        )
      : [];
    if (
      titledOptions.some((option) => option === null) ||
      enumOptions.some((option) => option === null)
    ) {
      return null;
    }
    const options = titledOptions.length > 0 ? titledOptions : enumOptions;
    if (
      ((Array.isArray(property.oneOf) || Array.isArray(property.enum)) && options.length === 0) ||
      options.length > ACP_AUTH_SELECT_OPTION_MAX_COUNT ||
      options.some(
        (option) =>
          option === null ||
          option.value.length > ACP_AUTH_TEXT_MAX_LENGTH ||
          option.label.length > ACP_AUTH_LABEL_MAX_LENGTH
      )
    ) {
      return null;
    }
    if (options.length > 0) {
      if (new Set(options.map((option) => option?.value)).size !== options.length) {
        return null;
      }
      if (defaultValue !== undefined && !options.some((option) => option?.value === defaultValue)) {
        return null;
      }
      fields.push({
        id,
        type: 'select',
        label,
        ...(description !== undefined ? { description } : {}),
        required: required.has(id),
        options: options.filter((option): option is { value: string; label: string } => !!option),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
      continue;
    }
    fields.push(
      secret
        ? {
            id,
            type: 'secret',
            label,
            ...(description !== undefined ? { description } : {}),
            required: required.has(id) && !allowsEmpty,
          }
        : {
            id,
            type: 'text',
            label,
            ...(description !== undefined ? { description } : {}),
            required: required.has(id) && !allowsEmpty,
            ...(defaultValue !== undefined ? { defaultValue } : {}),
          }
    );
  }
  if (fields.length === 0) return null;
  const form = {
    title: typeof schema.title === 'string' ? schema.title : undefined,
    description: typeof schema.description === 'string' ? schema.description : undefined,
    fields,
  };
  return isAcpAuthenticationFormWithinByteLimit(form) ? form : null;
}

function getAuthMethodType(method: AuthMethod): 'agent' | 'env_var' | 'terminal' {
  const type = asRecord(method)?.type;
  return type === 'env_var' || type === 'terminal' ? type : 'agent';
}

function getBuiltinDisplayName(agentType: string): string {
  return getManagedBuiltinRuntimeByAgentType(agentType)?.displayName ?? agentType;
}

function formatAuthenticationExitError(
  agentType: BuiltinCliType,
  displayName: string,
  exitCode: number | null
): string {
  const base = `${displayName} authentication exited with code ${exitCode ?? 'unknown'}`;
  if (agentType !== 'codex') return base;
  return `${base}. Check the Codex login log on the execution machine for the cause, then try again.`;
}

async function buildAuthenticationProcessEnv(options: {
  launch: ResolvedACPProcessLaunch;
  cliType?: AgentConfigCliType;
  agentType: string;
  env?: NodeJS.ProcessEnv;
  userExplicitEnv?: Record<string, string>;
  resolveLoginShellEnv: typeof getLoginShellEnvLegacy;
}): Promise<NodeJS.ProcessEnv> {
  const loginShellEnv = await options.resolveLoginShellEnv();
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    NO_COLOR: '1',
  };
  delete baseEnv.FORCE_COLOR;
  const shouldScrub =
    options.cliType !== undefined
      ? shouldScrubClaudeAuthEnv(options.cliType, options.agentType)
      : options.agentType === 'claude';
  const explicitEnv =
    options.userExplicitEnv ??
    (options.env
      ? Object.fromEntries(
          Object.entries(options.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      : undefined);
  const scrubbedBaseEnv =
    shouldScrub && explicitEnv ? scrubInheritedClaudeAuthEnv(baseEnv, explicitEnv) : baseEnv;
  const withLoginShell = mergeLoginShellEnv(scrubbedBaseEnv, loginShellEnv);
  const effectiveEnv =
    shouldScrub && explicitEnv
      ? scrubInheritedClaudeAuthEnv(withLoginShell, explicitEnv)
      : withLoginShell;
  return withLoopbackNoProxy(
    withoutElectronBootstrapCredentials(
      withLodyNpmCacheForNpx(
        options.launch.command,
        withDefaultAcpPathEntries(
          mergeACPProcessEnv(options.launch, effectiveEnv),
          options.agentType
        )
      )
    )
  );
}

/**
 * Uses the provider's official status command to distinguish missing local
 * credentials from an ACP startup failure. Kimi and Grok have no equivalent
 * lightweight status command. Codex's status command only describes its OpenAI
 * credential store and cannot account for custom model providers, so those ACP
 * adapters remain the source of truth.
 */
export async function probeBuiltinAuthentication(
  options: ProbeBuiltinAuthenticationOptions
): Promise<BuiltinAuthenticationProbeResult> {
  options.signal?.throwIfAborted();
  if (options.cliType !== 'builtin' || options.agentType !== 'claude') {
    return { status: 'unknown' };
  }
  if (options.magpieGatewayUrl) {
    return { status: 'authenticated' };
  }
  const launch = await resolveBuiltinAuthenticationProcessLaunch({
    cliType: options.cliType,
    agentType: options.agentType,
    runtimeOverrides: options.runtimeOverrides,
    magpieGatewayUrl: options.magpieGatewayUrl,
    action: 'status',
    onManagedRuntimeProgress: options.onManagedRuntimeProgress,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  if (!launch) return { status: 'unknown' };

  let env = await buildAuthenticationProcessEnv({
    launch,
    cliType: options.cliType,
    agentType: options.agentType,
    env: options.env,
    userExplicitEnv: options.userExplicitEnv,
    resolveLoginShellEnv: options.resolveLoginShellEnv ?? getLoginShellEnvLegacy,
  });
  if (options.managedProfile) {
    env = buildProfileEnvironment(options.managedProfile, env);
  }
  options.signal?.throwIfAborted();
  if (hasBuiltinEnvAuthentication(options.agentType, env)) {
    return { status: 'unknown' };
  }
  // Its own group, so a timeout or cancel ends whatever the status command
  // started, not just the command itself.
  const { child } = startProcessLegacy(
    {
      command: launch.command,
      args: launch.args,
      options: { cwd: os.homedir(), env, stdio: 'ignore' },
      processGroup: true,
    },
    toShared({ nodeProcess: options.nodeProcess })
  );
  let termination: Promise<void> | undefined;
  const terminateProbe = (): void => {
    termination ??= terminateAcpProcessTree(child, {
      logger: options.logger,
      sessionLabel: `acp-auth:${options.agentType}:status`,
      exitTimeoutMs: STATUS_PROBE_KILL_WAIT_MS,
      force: true,
      nodeProcess: options.nodeProcess,
    });
  };
  const timeoutMs = Math.max(1, options.statusProbeTimeoutMs ?? DEFAULT_STATUS_PROBE_TIMEOUT_MS);
  const exit = await new Promise<{
    aborted?: boolean;
    code: number | null;
    error?: unknown;
    timedOut?: boolean;
  }>((resolve) => {
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: {
      aborted?: boolean;
      code: number | null;
      error?: unknown;
      timedOut?: boolean;
    }): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      options.signal?.removeEventListener('abort', handleAbort);
      resolve(result);
    };
    const handleAbort = (): void => {
      terminateProbe();
      finish({ aborted: true, code: null });
    };
    options.signal?.addEventListener('abort', handleAbort, { once: true });
    if (options.signal?.aborted) {
      handleAbort();
      return;
    }
    timeoutHandle = setTimeout(() => {
      terminateProbe();
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    timeoutHandle.unref?.();
    child.once('error', (error) => finish({ code: null, error }));
    child.once('exit', (code) => finish({ code }));
  });

  // The probe is over only once its process tree is gone.
  await termination?.catch((error: unknown) => {
    options.logger.warn(
      `[acp-auth] ${getBuiltinDisplayName(options.agentType)} status probe could not be terminated: ${formatErrorMessage(error)}`
    );
  });
  if (exit.aborted) {
    throw new DOMException('ACP authentication probe was cancelled', 'AbortError');
  }
  if (exit.timedOut) {
    options.logger.debug(
      `[acp-auth] ${getBuiltinDisplayName(options.agentType)} status probe timed out; falling back to ACP`
    );
    return { status: 'unknown' };
  }
  if (exit.error !== undefined) {
    throw new Error(
      `${getBuiltinDisplayName(options.agentType)} authentication status failed: ${formatErrorMessage(exit.error)}`
    );
  }
  return exit.code === 0
    ? { status: 'authenticated' }
    : {
        status: 'unauthenticated',
        authMethods: BUILTIN_AUTH_METHODS[options.agentType],
      };
}

// Authentication mutates machine-local provider credentials across workspace runtimes.
// Keep a slot until its child actually exits, even if its workflow has returned.
const runningAuthentications = new Map<string, RunningAuthentication>();

export class AcpAuthenticationManager {
  private readonly runningByAgentType = runningAuthentications;
  private readonly authenticationTimeoutMs: number;
  private readonly terminationGraceMs: number;
  private readonly nodeProcess: NodeProcessApi | undefined;
  private readonly resolveLoginShellEnv: typeof getLoginShellEnvLegacy;
  private readonly resolveAuthenticationProcessLaunch: typeof resolveBuiltinAuthenticationProcessLaunch;

  constructor(
    private readonly logger: Logger,
    options: AcpAuthenticationManagerOptions = {}
  ) {
    this.authenticationTimeoutMs = Math.max(
      1,
      options.authenticationTimeoutMs ?? DEFAULT_AUTHENTICATION_TIMEOUT_MS
    );
    this.terminationGraceMs = Math.max(
      1,
      options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS
    );
    this.nodeProcess = options.nodeProcess;
    this.resolveLoginShellEnv = options.resolveLoginShellEnv ?? getLoginShellEnvLegacy;
    this.resolveAuthenticationProcessLaunch =
      options.resolveAuthenticationProcessLaunch ?? resolveBuiltinAuthenticationProcessLaunch;
  }

  private async authenticateSorbetControl(
    options: {
      methodId?: string;
      onProgress?: (event: AcpAuthenticationProgressEvent) => void;
    },
    running: RunningAuthentication
  ): Promise<AcpAuthenticationResult> {
    const control = await openSorbetControl({
      dataDirectory: join(getLodyDataDir(), 'sorbet'),
      signal: running.abortController.signal,
    });
    try {
      const methods = await control.authentication.methods({
        signal: running.abortController.signal,
      });
      const advertised = methods.map((method) => ({
        id: `sorbet:${method.providerId}:${method.type}`.slice(0, ACP_AUTH_ID_MAX_LENGTH),
        name: method.name.slice(0, ACP_AUTH_LABEL_MAX_LENGTH),
        description: method.providerName.slice(0, ACP_AUTH_TEXT_MAX_LENGTH),
        type: 'agent' as const,
      }));
      let methodId = options.methodId?.trim() || undefined;
      if (methodId && !advertised.some((method) => method.id === methodId)) {
        throw new Error(
          'The selected authentication method is no longer available. Refresh providers and try again.'
        );
      }
      if (!methodId) {
        if (advertised.length === 1) methodId = advertised[0]?.id;
        else {
          const interactionId = randomUUID();
          const pending = this.waitForAuthenticationInput(running, interactionId);
          if (!pending) throw new Error('Authentication input is already pending');
          options.onProgress?.({ status: 'auth-methods', interactionId, authMethods: advertised });
          const input = await pending;
          if (input.action !== 'accept' || !input.methodId) {
            throw new DOMException('Authentication cancelled', 'AbortError');
          }
          methodId = input.methodId;
        }
      }
      const selectedIndex = advertised.findIndex((method) => method.id === methodId);
      const selected = methods[selectedIndex];
      if (!selected) throw new Error('Sorbet no longer advertises that authentication method');

      const prompt = async (request: AuthPrompt): Promise<string> => {
        request.signal?.throwIfAborted();
        const interactionId = randomUUID();
        const boundedMessage = request.message.slice(0, ACP_AUTH_TEXT_MAX_LENGTH);
        const boundedLabel = (request.message.trim() || 'Value').slice(
          0,
          ACP_AUTH_LABEL_MAX_LENGTH
        );
        const field =
          request.type === 'select'
            ? {
                id: 'value',
                type: 'select' as const,
                label: boundedLabel,
                required: true,
                options: request.options
                  .slice(0, ACP_AUTH_SELECT_OPTION_MAX_COUNT)
                  .map((option) => ({
                    value: option.id.slice(0, ACP_AUTH_TEXT_MAX_LENGTH),
                    label: (option.label.trim() || option.id).slice(0, ACP_AUTH_LABEL_MAX_LENGTH),
                  })),
              }
            : {
                id: 'value',
                type:
                  request.type === 'secret' || request.type === 'manual_code'
                    ? ('secret' as const)
                    : ('text' as const),
                label: boundedLabel,
                ...(request.placeholder === undefined
                  ? {}
                  : { placeholder: request.placeholder.slice(0, ACP_AUTH_TEXT_MAX_LENGTH) }),
                // Pi's text prompts accept an empty answer ("blank for github.com",
                // "press Enter to continue"); credentials and codes never do.
                required: request.type !== 'text',
              };
        const form: MachineAcpAuthenticationForm = { fields: [field] };
        if (!isAcpAuthenticationFormWithinByteLimit(form)) {
          throw new Error('Authentication prompt exceeded maximum form size');
        }
        const pending = this.waitForAuthenticationInput(running, interactionId);
        if (!pending) throw new Error('Authentication input is already pending');
        options.onProgress?.({
          status: 'input-required',
          interactionId,
          message: boundedMessage,
          form,
        });
        const input = await pending;
        if (input.action !== 'accept') {
          throw new DOMException('Authentication cancelled', 'AbortError');
        }
        const value = input.content?.value;
        if (typeof value !== 'string') throw new Error('Authentication input is invalid');
        return value;
      };
      const notify = (event: AuthEvent): void => {
        if (event.type === 'auth_url' && isAllowedAuthorizationUrl(event.url)) {
          options.onProgress?.({
            status: 'authorization',
            authorizationUrl: event.url,
            ...(event.instructions
              ? { message: event.instructions.slice(0, ACP_AUTH_TEXT_MAX_LENGTH) }
              : {}),
          });
          return;
        }
        if (event.type === 'device_code' && isAllowedAuthorizationUrl(event.verificationUri)) {
          options.onProgress?.({
            status: 'authorization',
            authorizationUrl: event.verificationUri,
            userCode: event.userCode.slice(0, 128),
            expiresInSeconds: event.expiresInSeconds,
          });
          return;
        }
        if (event.type === 'info') {
          const link = event.links?.find((candidate) => isAllowedAuthorizationUrl(candidate.url));
          if (link) {
            options.onProgress?.({
              status: 'authorization',
              authorizationUrl: link.url,
              ...(event.message
                ? { message: event.message.slice(0, ACP_AUTH_TEXT_MAX_LENGTH) }
                : {}),
            });
          }
          // Raw provider text is never forwarded into retained progress (`agent/AGENTS.md`).
          return;
        }
      };

      await control.authentication.login({
        providerId: selected.providerId,
        type: selected.type,
        interaction: { signal: running.abortController.signal, prompt, notify },
        signal: running.abortController.signal,
      });
      // A fresh custom endpoint has no models until discovery completes. ACP's
      // catalog refresh is background work, so finish this attempt before the
      // setup manager probes and decides whether to publish the pending config.
      try {
        const customs = await control.providers.listCustom({
          signal: running.abortController.signal,
        });
        if (customs.some((provider) => provider.id === selected.providerId)) {
          await control.providers.refresh({
            providers: [selected.providerId],
            signal: running.abortController.signal,
          });
        }
      } catch {
        running.abortController.signal.throwIfAborted();
        // Login already committed the credential; readiness verification, not a
        // second sign-in, reports an unavailable model catalog.
        this.logger.debug('[sorbet-authentication] Custom model discovery did not complete');
      }
      options.onProgress?.({ status: 'authenticated' });
      return { success: true, disposition: 'authenticated' };
    } finally {
      await control.close();
    }
  }

  async authenticate(options: {
    requestId: string;
    cliType: AgentConfigCliType;
    agentType: string;
    customAcp?: CustomAcpLaunchSpec;
    runtimeOverrides?: BuiltinRuntimeOverrides;
    agentConfigId?: string;
    magpieGatewayUrl?: string;
    env?: Record<string, string>;
    managedProfile?: ResolvedManagedProfile;
    /**
     * Sign-in method the reader picked from the advertised list, when the
     * Machine RPC carried one. Protocol-driven sign-in uses it instead of
     * asking again; a stale id falls back to the daemon's own selection.
     */
    methodId?: string;
    onProgress?: (event: AcpAuthenticationProgressEvent) => void;
    authenticateManagedProfile?: (context: {
      signal: AbortSignal;
      requestInput: (
        form: MachineAcpAuthenticationForm,
        message: string
      ) => Promise<Record<string, unknown>>;
    }) => Promise<void>;
  }): Promise<AcpAuthenticationResult> {
    // Protocol-authenticated builtins advertise their sign-in methods over ACP.
    const isBuiltinAuthentication =
      options.cliType === 'builtin' &&
      isManagedBuiltinAgentType(options.agentType) &&
      !usesAcpProtocolAuthentication(options.cliType, options.agentType);
    const displayName = isBuiltinAuthentication
      ? getBuiltinDisplayName(options.agentType)
      : options.agentType;

    const slotKey = options.managedProfile
      ? `profile:${options.agentConfigId ?? options.managedProfile.profile.configId}`
      : options.agentType;

    if (this.runningByAgentType.has(slotKey)) {
      return {
        success: false,
        disposition: 'error',
        error: `${displayName} authentication is already running`,
      };
    }

    const running: RunningAuthentication = {
      agentType: options.agentType,
      slotKey,
      requestId: options.requestId,
      cancelled: false,
      timedOut: false,
      terminating: false,
      hasActiveCustody: false,
      acceptsAuthorizationCode: false,
      authorizationCodeSubmitted: false,
      abortController: new AbortController(),
    };
    // Reserve the slot before any async launch preparation. This makes
    // concurrent starts and cancellation deterministic even before spawn.
    this.runningByAgentType.set(slotKey, running);

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let preparedLaunch: PreparedProfileLaunch | undefined;
    const interruptedResult = (): AcpAuthenticationResult | null => {
      if (running.cancelled) {
        options.onProgress?.({ status: 'cancelled' });
        return { success: true, disposition: 'cancelled' };
      }
      if (running.timedOut) {
        const error = `${displayName} authentication timed out. Please try again.`;
        options.onProgress?.({ status: 'error', error });
        return { success: false, disposition: 'error', error };
      }
      return null;
    };

    timeoutHandle = setTimeout(() => {
      if (running.cancelled) return;
      running.timedOut = true;
      running.abortController.abort();
      running.pendingInteraction?.resolve({ action: 'cancel' });
      running.pendingInteraction = undefined;
      if (
        !running.hasActiveCustody &&
        !running.child &&
        this.runningByAgentType.get(slotKey) === running
      ) {
        this.runningByAgentType.delete(slotKey);
      }
      this.terminateAuthentication(options.agentType, running, 'timed out');
    }, this.authenticationTimeoutMs);
    timeoutHandle.unref?.();

    try {
      if (options.cliType === 'builtin' && options.agentType === 'sorbet') {
        running.hasActiveCustody = true;
        return await this.authenticateSorbetControl(options, running);
      }
      if (options.authenticateManagedProfile) {
        running.hasActiveCustody = true;
        await options.authenticateManagedProfile({
          signal: running.abortController.signal,
          requestInput: async (form, message) => {
            const interactionId = randomUUID();
            const pending = this.waitForAuthenticationInput(running, interactionId);
            if (!pending) throw new Error('Authentication input is already pending');
            options.onProgress?.({ status: 'input-required', interactionId, message, form });
            const input = await pending;
            if (input.action !== 'accept')
              throw new DOMException('Authentication cancelled', 'AbortError');
            return input.content ?? {};
          },
        });
        const interruption = interruptedResult();
        if (interruption) return interruption;
        options.onProgress?.({ status: 'authenticated' });
        return { success: true, disposition: 'authenticated' };
      }
      if (!isBuiltinAuthentication) {
        return await this.authenticateProtocolDrivenAcp(options, running);
      }
      const agentType = options.agentType as BuiltinCliType;
      // Resolving the launch can download a managed runtime first. Wire the
      // abort signal so cancel/timeout interrupt that download, and surface
      // its progress instead of sitting silent until the login errors out.
      const launch = await this.resolveAuthenticationProcessLaunch({
        cliType: options.cliType,
        agentType: options.agentType,
        runtimeOverrides: options.runtimeOverrides,
        magpieGatewayUrl: options.magpieGatewayUrl,
        action: 'login',
        signal: running.abortController.signal,
        onManagedRuntimeProgress: (event) => {
          if (running.abortController.signal.aborted) return;
          options.onProgress?.({
            status: 'runtime-download',
            runtimeName: event.runtimeName,
            runtimePhase: event.phase,
            ...(event.percent === undefined ? {} : { runtimePercent: event.percent }),
          });
        },
      });
      if (!launch) {
        throw new Error(`${displayName} authentication is unavailable`);
      }
      const launchInterruption = interruptedResult();
      if (launchInterruption) return launchInterruption;

      let env = await buildAuthenticationProcessEnv({
        launch,
        cliType: options.cliType,
        agentType: options.agentType,
        env: options.env,
        userExplicitEnv: options.env,
        resolveLoginShellEnv: this.resolveLoginShellEnv,
      });
      const preCustodyInterruption = interruptedResult();
      if (preCustodyInterruption) return preCustodyInterruption;
      running.hasActiveCustody = true;
      if (options.managedProfile) {
        preparedLaunch = await prepareProfileSpawn(
          toProfileExecution(options.managedProfile),
          env,
          { mode: 'native-auth', allowPending: true, logger: this.logger }
        );
        env = preparedLaunch.env;
      }
      const suppressedBrowser = await prepareSuppressedBrowserLaunch(
        env,
        this.nodeProcess?.platform ?? process.platform,
        this.logger
      );
      running.cleanupBrowserSuppression = suppressedBrowser.cleanup;
      env = suppressedBrowser.env;
      const preparationInterruption = interruptedResult();
      if (preparationInterruption) return preparationInterruption;

      options.onProgress?.({ status: 'starting' });
      const { child } = startProcessLegacy(
        {
          command: launch.command,
          args: [...(preparedLaunch?.prependArgs ?? []), ...launch.args],
          options: { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe'] },
          processGroup: true,
        },
        toShared({ nodeProcess: this.nodeProcess })
      );
      running.child = child;
      preparedLaunch?.recordSpawnedPid(child.pid);
      child.stdin?.on('error', (error: unknown) => {
        this.logger.debug(
          `[acp-auth] ${displayName} authorization input failed: ${formatErrorMessage(error)}`
        );
      });

      const outputParser = new BuiltinAuthenticationOutputParser(agentType);
      const reportAuthorization = (
        authorization: ReturnType<BuiltinAuthenticationOutputParser['push']>
      ): void => {
        if (!authorization) return;
        running.acceptsAuthorizationCode = authorization.acceptsAuthorizationCode === true;
        options.onProgress?.({ status: 'authorization', ...authorization });
      };

      const emitOutput = (chunk: unknown): void => {
        const output = String(chunk);
        if (output.length === 0) return;
        reportAuthorization(outputParser.push(output));
        // Raw provider stdout/stderr must never enter retained Machine RPC progress (`agent/AGENTS.md`).
      };
      child.stdout?.on('data', (chunk) => emitOutput(chunk));
      child.stderr?.on('data', (chunk) => emitOutput(chunk));

      const exit = await new Promise<{ code: number | null; error?: unknown }>((resolve) => {
        let settled = false;
        const finish = (result: { code: number | null; error?: unknown }): void => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        child.once('error', (error) => finish({ code: null, error }));
        child.once('exit', (code) => finish({ code }));
      });
      reportAuthorization(outputParser.flush());

      const processInterruption = interruptedResult();
      if (processInterruption) return processInterruption;
      if (exit.error !== undefined || exit.code !== 0) {
        const error =
          exit.error !== undefined
            ? formatErrorMessage(exit.error)
            : formatAuthenticationExitError(agentType, displayName, exit.code);
        options.onProgress?.({ status: 'error', error });
        return { success: false, disposition: 'error', error };
      }

      if (options.managedProfile) {
        await markProfileAuthenticated(options.managedProfile);
      }

      options.onProgress?.({ status: 'authenticated' });
      return { success: true, disposition: 'authenticated' };
    } catch (error) {
      const interruption = interruptedResult();
      if (interruption) return interruption;
      const message = formatErrorMessage(error);
      options.onProgress?.({ status: 'error', error: message });
      return { success: false, disposition: 'error', error: message };
    } finally {
      try {
        await preparedLaunch?.release();
      } finally {
        await running.cleanupBrowserSuppression?.();
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (this.runningByAgentType.get(slotKey) === running) {
          const child = running.child;
          if (child && child.exitCode == null && child.signalCode == null) {
            child.once('exit', () => {
              if (this.runningByAgentType.get(slotKey) === running)
                this.runningByAgentType.delete(slotKey);
            });
            // An exit may have arrived between the state check and listener registration.
            if (child.exitCode != null || child.signalCode != null)
              this.runningByAgentType.delete(slotKey);
          } else {
            this.runningByAgentType.delete(slotKey);
          }
        }
      }
    }
  }

  getAgentType(requestId: string): string | undefined {
    return this.findRunningAuthentication(requestId)?.agentType;
  }

  cancel(requestId: string): AcpAuthenticationResult {
    const active = this.findRunningAuthentication(requestId);
    if (!active) {
      return { success: true, disposition: 'not-running' };
    }
    const { slotKey, agentType, running } = active;

    running.cancelled = true;
    running.abortController.abort();
    running.pendingInteraction?.resolve({ action: 'cancel' });
    running.pendingInteraction = undefined;
    if (
      !running.hasActiveCustody &&
      !running.child &&
      this.runningByAgentType.get(slotKey) === running
    ) {
      this.runningByAgentType.delete(slotKey);
    }
    this.terminateAuthentication(agentType, running, 'cancelled');
    return { success: true, disposition: 'cancelled' };
  }

  submitAuthorizationCode(requestId: string, authorizationCode: string): AcpAuthenticationResult {
    const active = this.findRunningAuthentication(requestId);
    if (!active) {
      return { success: true, disposition: 'not-running' };
    }
    const { agentType, running } = active;
    if (!running.acceptsAuthorizationCode) {
      return {
        success: false,
        disposition: 'error',
        error: `${getBuiltinDisplayName(agentType)} is not waiting for an authorization code`,
      };
    }
    if (running.authorizationCodeSubmitted) {
      return {
        success: false,
        disposition: 'error',
        error: `${getBuiltinDisplayName(agentType)} authorization code was already submitted`,
      };
    }

    const normalizedCode = authorizationCode.trim();
    if (
      normalizedCode.length === 0 ||
      normalizedCode.length > 4096 ||
      normalizedCode.includes('\n') ||
      normalizedCode.includes('\r')
    ) {
      return { success: false, disposition: 'error', error: 'Invalid authorization code' };
    }
    const stdin = running.child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) {
      return {
        success: false,
        disposition: 'error',
        error: `${getBuiltinDisplayName(agentType)} is no longer accepting authorization input`,
      };
    }

    try {
      running.authorizationCodeSubmitted = true;
      stdin.end(`${normalizedCode}\n`);
      return { success: true, disposition: 'input-accepted' };
    } catch (error) {
      running.authorizationCodeSubmitted = false;
      return {
        success: false,
        disposition: 'error',
        error: formatErrorMessage(error),
      };
    }
  }

  submitAuthenticationInput(
    requestId: string,
    interactionId: string,
    authenticationInput: string
  ): AcpAuthenticationResult {
    const active = this.findRunningAuthentication(requestId);
    if (!active) {
      return { success: true, disposition: 'not-running' };
    }
    const { agentType, running } = active;
    const pending = running.pendingInteraction;
    if (!pending || pending.id !== interactionId) {
      return {
        success: false,
        disposition: 'error',
        error: `${getBuiltinDisplayName(agentType)} is not waiting for this authentication input`,
      };
    }
    const parsedJson = (() => {
      try {
        return JSON.parse(authenticationInput) as unknown;
      } catch {
        return null;
      }
    })();
    const parsed = AcpAuthenticationInteractionInputSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return { success: false, disposition: 'error', error: 'Invalid authentication input' };
    }
    running.pendingInteraction = undefined;
    pending.resolve(parsed.data);
    return { success: true, disposition: 'input-accepted' };
  }

  private findRunningAuthentication(
    requestId: string
  ): { slotKey: string; agentType: string; running: RunningAuthentication } | undefined {
    for (const [slotKey, running] of this.runningByAgentType) {
      if (running.requestId === requestId) {
        return { slotKey, agentType: running.agentType, running };
      }
    }
    return undefined;
  }

  private waitForAuthenticationInput(
    running: RunningAuthentication,
    interactionId: string
  ): Promise<AcpAuthenticationInteractionInput> | null {
    // The renderer presents one authentication interaction at a time. Decline
    // a concurrent request instead of replacing the active resolver and
    // leaving the first ACP request hung until the global timeout.
    if (running.pendingInteraction) {
      return null;
    }
    return new Promise((resolve) => {
      running.pendingInteraction = { id: interactionId, resolve };
      if (running.abortController.signal.aborted) {
        running.pendingInteraction = undefined;
        resolve({ action: 'cancel' });
      }
    });
  }

  private async authenticateProtocolDrivenAcp(
    options: {
      requestId: string;
      cliType: AgentConfigCliType;
      agentType: string;
      customAcp?: CustomAcpLaunchSpec;
      runtimeOverrides?: BuiltinRuntimeOverrides;
      agentConfigId?: string;
      magpieGatewayUrl?: string;
      env?: Record<string, string>;
      managedProfile?: ResolvedManagedProfile;
      methodId?: string;
      onProgress?: (event: AcpAuthenticationProgressEvent) => void;
    },
    running: RunningAuthentication
  ): Promise<AcpAuthenticationResult> {
    const launch = await resolveACPProcessLaunchAsync({
      cliType: options.cliType,
      agentType: options.agentType,
      customAcp: options.customAcp,
      runtimeOverrides: options.runtimeOverrides,
      agentConfigId: options.agentConfigId,
      magpieGatewayUrl: options.magpieGatewayUrl,
      signal: running.abortController.signal,
    });
    const baseEnv = await prepareAcpProcessEnvironmentLegacy(
      launch,
      await buildAuthenticationProcessEnv({
        launch,
        cliType: options.cliType,
        agentType: options.agentType,
        env: options.env,
        userExplicitEnv: options.env,
        resolveLoginShellEnv: this.resolveLoginShellEnv,
      }),
      { logger: this.logger, signal: running.abortController.signal, cwd: process.cwd() }
    );
    // The process stdout is the ACP JSON-RPC channel. In a headless shell,
    // TERM can make browser launchers fall back to w3m/lynx and render HTML
    // onto stdout, corrupting that channel.
    delete baseEnv.TERM;
    running.abortController.signal.throwIfAborted();
    running.hasActiveCustody = true;
    const suppressedBrowser = await prepareSuppressedBrowserLaunch(
      baseEnv,
      this.nodeProcess?.platform ?? process.platform,
      this.logger
    );
    running.cleanupBrowserSuppression = suppressedBrowser.cleanup;
    const suppressedBaseEnv = suppressedBrowser.env;
    let lastStderrTail = '';
    await withAcpSessionStartSlot(
      {
        label: `acp-auth:${options.agentType}`,
        logger: this.logger,
        abortSignal: running.abortController.signal,
      },
      async () =>
        await runNpxStartupWithRecovery({
          command: launch.command,
          args: launch.args,
          env: suppressedBaseEnv,
          logger: this.logger,
          logPrefix: '[acp-auth]',
          signal: running.abortController.signal,
          getStderrTail: () => lastStderrTail,
          attempt: async ({ args, markRuntimeReady }) => {
            lastStderrTail = '';
            let attemptLaunch: PreparedProfileLaunch | undefined;
            try {
              let attemptEnv = suppressedBaseEnv;
              let attemptArgs = [...args];
              if (options.managedProfile) {
                attemptLaunch = await prepareProfileSpawn(
                  toProfileExecution(options.managedProfile),
                  suppressedBaseEnv,
                  { mode: 'acp', allowPending: true, logger: this.logger }
                );
                attemptEnv = attemptLaunch.env;
                attemptArgs = [...attemptLaunch.prependArgs, ...args];
              }
              running.abortController.signal.throwIfAborted();
              options.onProgress?.({ status: 'starting' });
              const child = spawnAcpProcess({
                cliType: options.cliType,
                agentType: options.agentType,
                customAcp: options.customAcp,
                runtimeOverrides: options.runtimeOverrides,
                magpieGatewayUrl: options.magpieGatewayUrl,
                workdir: process.cwd(),
                env: attemptEnv,
                command: launch.command,
                args: attemptArgs,
                spawnImpl: this.nodeProcess?.spawn,
              });
              running.child = child;
              attemptLaunch?.recordSpawnedPid(child.pid);
              running.terminating = false;
              child.stdout?.on('data', () => {});
              child.stderr?.setEncoding('utf8');
              const authorizationParser = new AcpAgentAuthorizationOutputParser();
              const reportStderrAuthorization = (
                authorization: ReturnType<AcpAgentAuthorizationOutputParser['push']>
              ): void => {
                if (authorization && isAllowedAuthorizationUrl(authorization.authorizationUrl)) {
                  options.onProgress?.({ status: 'authorization', ...authorization });
                }
              };
              child.stderr?.on('data', (chunk: string) => {
                // Keep only an in-memory tail for the existing npx recovery
                // classifier. Authentication process output is never forwarded
                // into retained Machine RPC progress.
                lastStderrTail = appendStderrTail(lastStderrTail, chunk);
                reportStderrAuthorization(authorizationParser.push(chunk));
              });
              child.stderr?.once('end', () => {
                reportStderrAuthorization(authorizationParser.flush());
              });
              const startupMonitor = createAcpStartupMonitor(
                {
                  onExit: (listener) => {
                    child.on('exit', listener);
                    return () => child.off('exit', listener);
                  },
                  onError: (listener) => {
                    child.on('error', listener);
                    return () => child.off('error', listener);
                  },
                },
                {
                  sessionId: `acp-auth:${options.agentType}`,
                  command: launch.command,
                  args: attemptArgs,
                  // Do not attach provider output to an error that crosses the
                  // Machine RPC boundary.
                  getStderrTail: () => '',
                }
              );

              let operationFailed = false;
              let operationError: unknown;
              let cleanupFailed = false;
              let cleanupError: unknown;
              try {
                running.abortController.signal.throwIfAborted();
                if (!child.stdin || !child.stdout) {
                  throw new Error(
                    `${options.agentType} ACP authentication streams are unavailable`
                  );
                }
                let interactionError: string | undefined;
                const awaitElicitationInput = async (
                  signal: AbortSignal | undefined,
                  emitProgress: (interactionId: string) => void
                ) => {
                  const interactionId = randomUUID();
                  const inputPromise = this.waitForAuthenticationInput(running, interactionId);
                  if (!inputPromise) return null;
                  let onAbort: (() => void) | undefined;
                  if (signal) {
                    onAbort = () => {
                      if (running.pendingInteraction?.id === interactionId) {
                        running.pendingInteraction.resolve({ action: 'cancel' });
                        running.pendingInteraction = undefined;
                      }
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                  }
                  emitProgress(interactionId);
                  try {
                    return await inputPromise;
                  } finally {
                    if (signal && onAbort) {
                      signal.removeEventListener('abort', onAbort);
                    }
                  }
                };
                const handleAuthElicitation = async (
                  params: unknown,
                  signal?: AbortSignal
                ): Promise<v2.CreateElicitationResponse & acp.CreateElicitationResponse> => {
                  if (signal?.aborted) {
                    return { action: 'cancel' };
                  }
                  const raw = asRecord(params);
                  if (raw?.mode === 'url') {
                    if (typeof raw.url !== 'string' || !isAllowedAuthorizationUrl(raw.url)) {
                      const error = `${options.agentType} requested an unsafe authentication URL. Lody only opens HTTP and HTTPS authorization pages.`;
                      interactionError = error;
                      this.logger.debug(`[acp-auth] ${error}`);
                      options.onProgress?.({ status: 'error', error });
                      return { action: 'decline' };
                    }
                    const authorizationUrl = raw.url;
                    const message =
                      typeof raw.message === 'string'
                        ? raw.message.slice(0, ACP_AUTH_TEXT_MAX_LENGTH)
                        : undefined;
                    const parsedUrlCode = (() => {
                      try {
                        const queryCode = new URL(authorizationUrl).searchParams
                          .get('user_code')
                          ?.trim();
                        if (queryCode && queryCode.length <= 128) return queryCode;
                      } catch {
                        // URL already passed isAllowedAuthorizationUrl.
                      }
                      const msgCode =
                        message &&
                        /(?:verification|user)\s*code:\s*([A-Za-z0-9_-]{4,32})\b/iu.exec(
                          message
                        )?.[1];
                      return msgCode?.trim() || undefined;
                    })();
                    const input = await awaitElicitationInput(signal, (interactionId) => {
                      options.onProgress?.({
                        status: 'authorization',
                        authorizationUrl,
                        ...(parsedUrlCode ? { userCode: parsedUrlCode } : {}),
                        interactionId,
                        message,
                        requiresAuthorizationConsent: true,
                      });
                    });
                    if (!input) return { action: 'decline' };
                    return input.action === 'accept'
                      ? { action: 'accept' }
                      : input.action === 'cancel'
                        ? { action: 'cancel' }
                        : { action: 'decline' };
                  }
                  const form = toAuthenticationForm(params);
                  if (!form) {
                    const error = `${options.agentType} requested an unsupported authentication form or one larger than Lody's ${ACP_AUTHENTICATION_FORM_MAX_BYTES / 1024} KiB limit. Lody currently supports text, secret, and single-select fields.`;
                    interactionError = error;
                    this.logger.debug(`[acp-auth] ${error}`);
                    options.onProgress?.({ status: 'error', error });
                    return { action: 'decline' };
                  }
                  const input = await awaitElicitationInput(signal, (interactionId) => {
                    options.onProgress?.({
                      status: 'input-required',
                      interactionId,
                      message:
                        typeof raw?.message === 'string'
                          ? raw.message.slice(0, ACP_AUTH_TEXT_MAX_LENGTH)
                          : `Enter the information requested by ${options.agentType}`,
                      form,
                    });
                  });
                  if (!input) return { action: 'decline' };
                  return input.action === 'accept'
                    ? {
                        action: 'accept',
                        content: (input.content ?? {}) as Record<
                          string,
                          v2.ElicitationContentValue
                        >,
                      }
                    : input.action === 'cancel'
                      ? { action: 'cancel' }
                      : { action: 'decline' };
                };

                const stream = acp.ndJsonStream(
                  createStdinWritableStream(child.stdin),
                  createStdoutReadableStream(child.stdout)
                );

                let onAbort: (() => void) | undefined;
                const abortPromise = new Promise<never>((_resolve, reject) => {
                  if (running.abortController.signal.aborted) {
                    reject(new DOMException('ACP authentication was cancelled', 'AbortError'));
                    return;
                  }
                  onAbort = () =>
                    reject(new DOMException('ACP authentication was cancelled', 'AbortError'));
                  running.abortController.signal.addEventListener('abort', onAbort, { once: true });
                });

                const runProtocolAuth = async (): Promise<void> => {
                  const handshake = await negotiateWireDriverOnStream({
                    target: stream,
                    signal: running.abortController.signal,
                    v2InitRequest: {
                      protocolVersion: 2,
                      info: { name: 'lody', title: 'Lody', version: '2.0.0' },
                      capabilities: {
                        auth: {
                          _meta: {
                            'ai.lody/credential_form': { version: 1 },
                            lody: { credentialForm: { version: 1 } },
                          },
                        },
                        elicitation: { form: {}, url: {} },
                      },
                    },
                    v1InitRequest: {
                      protocolVersion: acp.PROTOCOL_VERSION,
                      clientCapabilities: {
                        auth: {
                          terminal: false,
                          _meta: { lody: { credentialForm: { version: 1 } } },
                        },
                        elicitation: { form: {}, url: {} },
                      },
                      clientInfo: { name: 'lody', title: 'Lody', version: '1' },
                    },
                    v2Callbacks: {
                      sessionUpdate: async () => {},
                      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
                      createElicitation: (params, signal) => handleAuthElicitation(params, signal),
                    },
                    v1Callbacks: {
                      sessionUpdate: async () => {},
                      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
                      createElicitation: (params, signal) => handleAuthElicitation(params, signal),
                    },
                    ...(launch.capabilitySourceVersion
                      ? {
                          versionCache: daemonProtocolVersionCache,
                          cacheKey: {
                            agentIdentityKey: `${options.cliType}:${options.agentType}`,
                            versionKey: launch.capabilitySourceVersion,
                          },
                        }
                      : {}),
                  }).catch(() => {
                    throw new Error(
                      `${options.agentType} ACP initialization failed. Check the agent configuration and try again.`
                    );
                  });
                  markRuntimeReady();

                  try {
                    const advertisedMethods: AuthMethod[] =
                      handshake.protocolVersion === 2
                        ? toLegacyAuthMethods(handshake.initResponse.authMethods)
                        : [...(handshake.initResponse.authMethods ?? [])];

                    const methods = advertisedMethods.filter(
                      (method) => getAuthMethodType(method) === 'agent'
                    );
                    if (methods.length === 0) {
                      const unsupportedTypes = new Set(
                        advertisedMethods.map((method) => getAuthMethodType(method))
                      );
                      const hasDeprecatedEnv = unsupportedTypes.has('env_var');
                      const hasUnsupportedTerminal = unsupportedTypes.has('terminal');
                      throw new Error(
                        hasDeprecatedEnv && hasUnsupportedTerminal
                          ? `${options.agentType} only advertised deprecated env_var and unsupported terminal authentication methods`
                          : hasDeprecatedEnv
                            ? `${options.agentType} only advertised the deprecated ACP env_var authentication method`
                            : hasUnsupportedTerminal
                              ? `${options.agentType} only advertised terminal authentication, which requires an interactive terminal that is not available over Machine RPC`
                              : `${options.agentType} did not advertise an authentication method`
                      );
                    }
                    if (
                      new Set(methods.map((method) => method.id)).size !== methods.length ||
                      methods.some(
                        (method) =>
                          typeof method.id !== 'string' ||
                          !method.id.trim() ||
                          method.id.length > ACP_AUTH_ID_MAX_LENGTH
                      )
                    ) {
                      throw new Error(
                        `${options.agentType} advertised invalid authentication methods`
                      );
                    }
                    let methodId: string | undefined;
                    const requestedMethodId = options.methodId?.trim() || undefined;
                    if (
                      requestedMethodId &&
                      methods.some((method) => method.id === requestedMethodId)
                    ) {
                      methodId = requestedMethodId;
                    }
                    if (!methodId && methods.length === 1) {
                      methodId = methods[0]?.id;
                    }
                    if (!methodId) {
                      const interactionId = randomUUID();
                      const inputPromise = this.waitForAuthenticationInput(running, interactionId);
                      if (!inputPromise) {
                        throw new Error(
                          `${options.agentType} requested overlapping authentication interactions`
                        );
                      }
                      options.onProgress?.({
                        status: 'auth-methods',
                        interactionId,
                        authMethods: methods,
                      });
                      const input = await inputPromise;
                      if (input.action !== 'accept' || !input.methodId) {
                        throw new DOMException('ACP authentication was cancelled', 'AbortError');
                      }
                      methodId = input.methodId;
                    }
                    const selectedMethod = methods.find((method) => method.id === methodId);
                    if (!selectedMethod) {
                      const advertisedMethod = advertisedMethods.find(
                        (method) => method.id === methodId
                      );
                      if (advertisedMethod) {
                        throw new Error(
                          getAuthMethodType(advertisedMethod) === 'env_var'
                            ? `${options.agentType} authentication method ${methodId} uses deprecated env_var authentication`
                            : `${options.agentType} authentication method ${methodId} requires an interactive terminal that is not available over Machine RPC`
                        );
                      }
                      throw new Error(
                        `${options.agentType} no longer advertises authentication method ${methodId}`
                      );
                    }
                    const sendOpts = toSendOptions(running.abortController.signal);
                    const executeLogin =
                      handshake.protocolVersion === 2
                        ? handshake.connection.loginAuth({ methodId }, sendOpts)
                        : handshake.connection.authenticate({ methodId }, sendOpts);
                    await executeLogin.catch(() => {
                      throw new Error(
                        interactionError ??
                          `${options.agentType} ACP authentication failed. Check the sign-in details and try again.`
                      );
                    });
                    if (interactionError) {
                      throw new Error(interactionError);
                    }
                  } finally {
                    handshake.connection.close();
                  }
                };

                try {
                  await Promise.race([
                    runProtocolAuth(),
                    abortPromise,
                    startupMonitor.abortPromise,
                  ]);
                } finally {
                  if (onAbort) {
                    running.abortController.signal.removeEventListener('abort', onAbort);
                  }
                }
              } catch (error) {
                operationFailed = true;
                operationError = error;
              } finally {
                running.pendingInteraction?.resolve({ action: 'cancel' });
                running.pendingInteraction = undefined;
                startupMonitor.dispose();
                try {
                  await terminateAcpProcessTree(child, {
                    logger: this.logger,
                    sessionLabel: `acp-auth:${options.agentType}:protocol`,
                    exitTimeoutMs: this.terminationGraceMs,
                    nodeProcess: this.nodeProcess,
                  });
                } catch (error) {
                  cleanupFailed = true;
                  cleanupError = error;
                }
                if (!cleanupFailed && running.child === child) running.child = undefined;
              }
              if (operationFailed && cleanupFailed) {
                throw new AggregateError(
                  [operationError, cleanupError],
                  `${formatErrorMessage(operationError)}; authentication process cleanup is unconfirmed`
                );
              }
              if (operationFailed) throw operationError;
              if (cleanupFailed) {
                throw new Error('Authentication process cleanup is unconfirmed', {
                  cause: cleanupError,
                });
              }
            } finally {
              await attemptLaunch?.release();
            }
          },
        })
    );

    // Process shutdown is part of the bounded authentication workflow. A
    // cancellation or timeout that lands during cleanup must not be overwritten
    // by a late authenticated result.
    running.abortController.signal.throwIfAborted();
    if (options.managedProfile) await markProfileAuthenticated(options.managedProfile);
    options.onProgress?.({ status: 'authenticated' });
    return { success: true, disposition: 'authenticated' };
  }

  private terminateAuthentication(
    agentType: string,
    running: RunningAuthentication,
    reason: 'cancelled' | 'timed out'
  ): void {
    // Protocol authentication spans launch preparation, a JSON-RPC wait, and
    // possibly a second process, so the signal is raised even with no child yet.
    running.abortController.abort();
    if (running.terminating || !running.child) return;
    running.terminating = true;
    void shutdownLocalAcpAgent({
      agentProcess: running.child,
      logger: this.logger,
      sessionLabel: `acp-auth:${agentType}:${reason}`,
      exitTimeoutMs: this.terminationGraceMs,
      nodeProcess: this.nodeProcess,
    }).catch((error: unknown) => {
      this.logger.debug(
        `[acp-auth] Failed to terminate authentication process: ${formatErrorMessage(error)}`
      );
    });
  }
}
import {
  buildProfileEnvironment,
  markProfileAuthenticated,
  prepareProfileSpawn,
  toProfileExecution,
  type ManagedProfileExecution,
  type PreparedProfileLaunch,
  type ResolvedManagedProfile,
} from './managed-profile';

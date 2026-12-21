import {
  getAcpConfigOptionsModelId,
  resolveSessionDefaultConfigOptionValues,
  type ACPSessionId,
  type AcpConfigOptionSummary,
  type AcpConfigOptionValue,
  type AgentSessionDefaults,
  type AgentConfigCliType,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import type { AuthMethod } from '@/agent/drivers/protocol-driver';
import { shutdownLocalAcpAgent, startLocalAcpAgent } from '@/agent/acp-runner';
import { scrubInheritedClaudeAuthEnv, shouldScrubClaudeAuthEnv } from '@/agent/claude-env-conflict';
import { normalizeAgentProcessEnv } from '@/agent/setting';
import type { ManagedRuntimeProgressCallback } from '@/agent/managed-agent-runtime';
import { AcpAuthenticationRequiredError } from '@/agent/agent-client';
import type { ManagedProfileExecution } from './managed-profile';
import { startCodexCredentialBroker } from './codex-credential-broker';
import codexRuntimeManifestJson from './codex-runtime-manifest.json';
import { Agent } from 'undici';
import { fetchWithUndiciDispatcher } from '@/utils/undici-fetch-compat';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeBuiltinAuthentication } from '@/agent/acp-authentication';
import {
  normalizeAcpSessionCapabilities,
  normalizeConfigOptions,
  readLodyModelConfigOptions,
  type AcpCapabilitiesResult,
} from '@/agent/acp-capability-normalization';
import type { AgentClient } from '@/agent/agent-client';

export { normalizeConfigOptions } from '@/agent/acp-capability-normalization';
export type { AcpCapabilitiesResult } from '@/agent/acp-capability-normalization';

export type FetchAcpCapabilitiesOptions = {
  agentConfigId?: string;
  magpieGatewayUrl?: string;
  managedProfile?: ManagedProfileExecution;
  verifyCodexCredential?: boolean;
  onManagedRuntimeProgress?: ManagedRuntimeProgressCallback;
  signal?: AbortSignal;
  /**
   * Switch the probe session to every advertised model and record the option
   * list the agent reports for each. Only a refresh a person asked for sets
   * this: it costs one `session/set_config_option` round trip per model.
   */
  readModelOptions?: {
    onProgress?: (progress: AcpModelOptionsReadProgress) => void;
  };
  /**
   * The Provider's session defaults. They are set on the probe session before
   * its options are read, so the advertised `currentValue`s are the defaults a
   * new conversation starts from.
   */
  sessionDefaults?: AgentSessionDefaults;
};

/** The model whose options are being read, `index` of `total` (1-based). */
export type AcpModelOptionsReadProgress = {
  modelId: string;
  modelName: string;
  index: number;
  total: number;
};

/**
 * Upper bound for one model switch. The read has no overall deadline, because
 * a person is watching its progress; this only stops an agent that never
 * answers from holding the refresh forever.
 */
export const ACP_MODEL_OPTIONS_SWITCH_TIMEOUT_MS = 60_000;
/**
 * Standard ACP agents advertise slash commands in a notification after `session/new`.
 * The probe waits this long for it; an agent that never advertises keeps an empty preview.
 */
export const ACP_PROBE_COMMANDS_WAIT_MS = 2_000;

export type FetchedAcpCapabilities = AcpCapabilitiesResult & {
  capabilitySourceVersion?: string;
  /**
   * Sign-in methods the agent advertised during `initialize`.
   *
   * Reading them here is what lets the account panel offer the agent's own
   * methods before anyone starts an authentication attempt. Empty means the
   * agent was asked and advertised none; absent means the caller did not ask
   * (older test doubles and adapters that cannot report them).
   */
  authMethods?: readonly AuthMethod[];
  /** Each model's own option list, when `readModelOptions` was requested. */
  modelConfigOptions?: Record<string, AcpConfigOptionSummary[]>;
};

class ModelSwitchTimeoutError extends Error {}

const withSwitchTimeout = async <T>(promise: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ModelSwitchTimeoutError('Model switch timed out')),
          ACP_MODEL_OPTIONS_SWITCH_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Switches the probe session to each advertised model in turn and keeps the
 * list the agent answers with. The `session/new` snapshot is the current
 * model's answer. A model whose switch fails or answers without a list for
 * that model is skipped; an unanswered switch ends the read, since every later
 * switch would wait on the same agent. What was read so far is kept.
 */
export async function readEveryModelConfigOptions(args: {
  client: Pick<AgentClient, 'setSessionConfigOption'>;
  acpSessionId: ACPSessionId;
  snapshot: AcpConfigOptionSummary[] | undefined;
  onProgress?: (progress: AcpModelOptionsReadProgress) => void;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<Record<string, AcpConfigOptionSummary[]> | undefined> {
  const modelOption = args.snapshot?.find(
    (option) => option.category === 'model' && option.type === 'select'
  );
  const currentModelId = getAcpConfigOptionsModelId(args.snapshot);
  if (!args.snapshot || !modelOption || !currentModelId) return undefined;
  const read: Record<string, AcpConfigOptionSummary[]> = { [currentModelId]: args.snapshot };
  const total = modelOption.options.length;
  const ordered = [
    ...modelOption.options.filter((choice) => choice.value === currentModelId),
    ...modelOption.options.filter((choice) => choice.value !== currentModelId),
  ];
  for (const [position, choice] of ordered.entries()) {
    args.signal?.throwIfAborted();
    args.onProgress?.({
      modelId: choice.value,
      modelName: choice.name,
      index: position + 1,
      total,
    });
    if (choice.value === currentModelId) continue;
    try {
      const reported = normalizeConfigOptions(
        await withSwitchTimeout(
          args.client.setSessionConfigOption(args.acpSessionId, modelOption.id, choice.value)
        )
      );
      if (reported && getAcpConfigOptionsModelId(reported) === choice.value) {
        read[choice.value] = reported;
      }
    } catch (error) {
      args.signal?.throwIfAborted();
      args.logger.debug(
        `[acp-capabilities] Could not read options for model ${choice.value}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      if (error instanceof ModelSwitchTimeoutError) break;
    }
  }
  return read;
}

type RawConfigOption = {
  id: string;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: ReadonlyArray<{ value?: string; options?: ReadonlyArray<{ value?: string }> }>;
};

const acceptsValue = (option: RawConfigOption, value: AcpConfigOptionValue): boolean => {
  if (option.type === 'boolean') return typeof value === 'boolean';
  if (typeof value !== 'string') return false;
  return (option.options ?? []).some(
    (choice) =>
      choice.value === value || (choice.options ?? []).some((child) => child.value === value)
  );
};

/**
 * Applies a Provider's session defaults to the probe session: the model first,
 * because model-dependent options (thinking level) are validated against it,
 * then every other option. A default the agent does not offer, or rejects, is
 * skipped — the probe still reports what the agent actually runs with.
 */
export async function applyProbeSessionDefaults<T extends { configOptions?: unknown }>(args: {
  client: Pick<AgentClient, 'setSessionConfigOption'>;
  acpSessionId: ACPSessionId;
  sessionResponse: T;
  defaults: AgentSessionDefaults | undefined;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<T> {
  const { defaults } = args;
  if (!defaults) return args.sessionResponse;
  let current = (
    Array.isArray(args.sessionResponse.configOptions) ? args.sessionResponse.configOptions : []
  ) as RawConfigOption[];
  const modelOption = current.find((option) => option.category === 'model');
  const rawModelOptionValue =
    modelOption && typeof defaults.configOptionValues[modelOption.id] === 'string'
      ? (defaults.configOptionValues[modelOption.id] as string)
      : undefined;
  const initialModelId =
    typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
  const effectiveModelId = defaults.modelId ?? rawModelOptionValue ?? initialModelId;
  const resolvedOptionValues = resolveSessionDefaultConfigOptionValues(defaults, effectiveModelId);
  const requests: Array<[string, AcpConfigOptionValue]> = [];
  if (defaults.modelId && modelOption && !(modelOption.id in resolvedOptionValues))
    requests.push([modelOption.id, defaults.modelId]);
  const entries = Object.entries(resolvedOptionValues);
  requests.push(
    ...entries.filter(([id]) => id === modelOption?.id),
    ...entries.filter(([id]) => id !== modelOption?.id)
  );
  let changed = false;
  for (const [configId, value] of requests) {
    args.signal?.throwIfAborted();
    const option = current.find((candidate) => candidate.id === configId);
    if (!option || !acceptsValue(option, value)) continue;
    try {
      const reported = await withSwitchTimeout(
        args.client.setSessionConfigOption(args.acpSessionId, configId, value)
      );
      if (reported) {
        current = reported as RawConfigOption[];
        changed = true;
      }
    } catch (error) {
      args.signal?.throwIfAborted();
      args.logger.debug(
        `[acp-capabilities] Session default ${configId} was not applied: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      if (error instanceof ModelSwitchTimeoutError) break;
    }
  }
  return changed ? { ...args.sessionResponse, configOptions: current } : args.sessionResponse;
}

/**
 * Spawns a temporary ACP agent to discover the capabilities returned by session/new.
 * The agent is killed as soon as the NewSessionResponse has been normalized.
 */
export async function fetchAcpCapabilities(
  cliType: AgentConfigCliType,
  agentType: string,
  logger: Logger,
  env?: Record<string, string>,
  customAcp?: CustomAcpLaunchSpec,
  runtimeOverrides?: BuiltinRuntimeOverrides,
  options: FetchAcpCapabilitiesOptions = {}
): Promise<FetchedAcpCapabilities> {
  options.signal?.throwIfAborted();
  const mergedProbeEnv: NodeJS.ProcessEnv = env ? { ...process.env, ...env } : process.env;
  const probeEnv = normalizeAgentProcessEnv(
    shouldScrubClaudeAuthEnv(cliType, agentType) && env
      ? scrubInheritedClaudeAuthEnv(mergedProbeEnv, env)
      : mergedProbeEnv
  );
  const authentication = await probeBuiltinAuthentication({
    cliType,
    agentType,
    runtimeOverrides,
    env: probeEnv,
    userExplicitEnv: env,
    managedProfile: options.managedProfile,
    onManagedRuntimeProgress: options.onManagedRuntimeProgress,
    signal: options.signal,
    logger,
  });
  options.signal?.throwIfAborted();
  if (authentication.status === 'unauthenticated') {
    throw new AcpAuthenticationRequiredError(authentication.authMethods);
  }
  const noopTerminalManager = {
    createTerminal: async () => {
      throw new Error('Terminal not supported in ACP capability refresh');
    },
    terminalOutput: async () => {
      throw new Error('Terminal not supported in ACP capability refresh');
    },
    releaseTerminal: async () => {},
    waitForTerminalExit: async () => ({ exitCode: null, signal: null }),
    killTerminal: async () => {},
  };
  // Providers may create workspace-local files during session/new. Never use
  // the daemon's inherited cwd (which can be /) or a user's project for probes.
  const workdir = await mkdtemp(path.join(os.tmpdir(), 'lody-acp-capabilities-'));
  try {
    options.signal?.throwIfAborted();
    const {
      agentProcess,
      client,
      acpSessionId,
      sessionResponse: startedSessionResponse,
      capabilitySourceVersion,
    } = await startLocalAcpAgent({
      managedProfile: options.managedProfile,
      cliType,
      agentType,
      customAcp,
      runtimeOverrides,
      agentConfigId: options.agentConfigId,
      magpieGatewayUrl: options.magpieGatewayUrl,
      workdir,
      env: probeEnv,
      userExplicitEnv: env,
      onManagedRuntimeProgress: options.onManagedRuntimeProgress,
      signal: options.signal,
      logger,
      terminalManager: noopTerminalManager,
      terminalEnabled: false,
      discoverAuthenticationMethods: cliType === 'builtin' && agentType === 'sorbet',
      probeOptionsOnly: !options.sessionDefaults && !options.readModelOptions,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      const sessionResponse = await applyProbeSessionDefaults({
        client,
        acpSessionId,
        sessionResponse: startedSessionResponse,
        defaults: options.sessionDefaults,
        logger,
        signal: options.signal,
      });
      // Started before verification and model reads so the wait overlaps them.
      const advertisedCommands = client.waitForAvailableCommands(
        ACP_PROBE_COMMANDS_WAIT_MS,
        options.signal
      );
      if (options.verifyCodexCredential && options.managedProfile?.kind === 'codex-api-key') {
        const key = options.managedProfile.candidateKey;
        if (!key) throw new Error('Codex credential verification requires a candidate key');
        const models = normalizeAcpSessionCapabilities(sessionResponse, {
          agent: { cliType, agentType },
        }).models;
        await verifyCodexApiKeyEndpoint({
          baseUrl: options.managedProfile.profile.profile.baseUrl,
          apiKey: key,
          advertisedModels: models.map((item) => item.modelId),
          signal: options.signal,
          logger,
        });
      }
      const capabilities = normalizeAcpSessionCapabilities(sessionResponse, {
        sessionFork: client.supportsSessionFork?.() === true,
        sessionTitle: client.supportsSessionTitleGeneration(),
        rateLimits: client.getRateLimitsCapability(),
        acknowledgedSteer: client.supportsAcknowledgedSteer(),
        goalActions: client.getGoalCapability()?.actions.slice(),
        agent: { cliType, agentType },
      });
      const advertisedModelConfigOptions = readLodyModelConfigOptions(sessionResponse);
      const modelConfigOptions =
        advertisedModelConfigOptions ??
        (options.readModelOptions
          ? await readEveryModelConfigOptions({
              client,
              acpSessionId,
              snapshot: capabilities.configOptions,
              onProgress: options.readModelOptions.onProgress,
              logger,
              signal: options.signal,
            })
          : undefined);
      // AgentClient already holds response commands, so this resolves at once for them.
      const availableCommands = (await advertisedCommands) ?? capabilities.availableCommands;
      options.signal?.throwIfAborted();
      return {
        ...capabilities,
        availableCommands,
        capabilitySourceVersion,
        authMethods: client.getAuthMethods(),
        ...(modelConfigOptions ? { modelConfigOptions } : {}),
      };
    } finally {
      await shutdownLocalAcpAgent({
        agentProcess,
        client,
        acpSessionId,
        logger,
        sessionLabel: `acp-capabilities:${cliType}/${agentType}`,
      });
    }
  } finally {
    try {
      await rm(workdir, { recursive: true, force: true });
    } catch {
      // Workspace cleanup must not replace a startup/auth error or discard
      // discovered capabilities. A later probe always allocates a fresh path.
      try {
        logger.warn('[acp-capabilities] Failed to remove temporary probe workspace');
      } catch {
        // A failing diagnostic sink must not change the probe result either.
      }
    }
  }
}

const CODEX_VERIFY_MAX_BODY_BYTES = 262_144;
export const CODEX_MODELS_DISCOVERY_TIMEOUT_MS = 4_000;
const CODEX_VERIFY_MAX_CANDIDATE_MODELS = 4;
const CODEX_VERIFY_FALLBACK_MODELS = ['gpt-5.4'] as const;
const CODEX_NON_RESPONSES_MODEL_RE =
  /^(whisper|tts|dall-e|text-embedding|omni-moderation|babbage|davinci|sora|gpt-image|gpt-audio)|-(embedding|transcribe|tts|realtime|image|audio|moderation)\b/i;
const CODEX_PREFERRED_ENDPOINT_MODEL_RE = /codex|^(openai\/)?gpt-[456]|^(openai\/)?o[1-9]/i;
const CODEX_FAILED_RESPONSE_STATUSES = new Set(['failed', 'cancelled']);

function normalizeUniqueModels(models: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const normalized = raw.replace(/\[[^\]]+\]$/, '').trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

function parseEndpointModelIds(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const record = raw as Record<string, unknown>;
  const ids: string[] = [];
  if (Array.isArray(record.data)) {
    for (const item of record.data) {
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        ids.push((item as { id: string }).id);
      }
    }
  }
  if (Array.isArray(record.models)) {
    for (const item of record.models) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { slug?: unknown; id?: unknown; model?: unknown };
      const id =
        typeof entry.slug === 'string'
          ? entry.slug
          : typeof entry.id === 'string'
            ? entry.id
            : typeof entry.model === 'string'
              ? entry.model
              : undefined;
      if (id) ids.push(id);
    }
  }
  return normalizeUniqueModels(ids);
}

export function selectCodexVerificationModels(
  advertisedModels: readonly string[],
  endpointModels: readonly string[]
): string[] {
  const advertised = normalizeUniqueModels(advertisedModels);
  const endpoint = normalizeUniqueModels(endpointModels);
  if (endpoint.length > 0) {
    const endpointSet = new Set(endpoint);
    const intersection = advertised.filter((model) => endpointSet.has(model));
    const filtered = endpoint.filter((model) => !CODEX_NON_RESPONSES_MODEL_RE.test(model));
    const pool = filtered.length > 0 ? filtered : endpoint;
    const preferred = pool.filter((model) => CODEX_PREFERRED_ENDPOINT_MODEL_RE.test(model));
    const rest = pool.filter((model) => !CODEX_PREFERRED_ENDPOINT_MODEL_RE.test(model));
    return normalizeUniqueModels([...intersection, ...preferred, ...rest, ...advertised]).slice(
      0,
      CODEX_VERIFY_MAX_CANDIDATE_MODELS
    );
  }
  if (advertised.length === 0) return [];
  const candidates: string[] = [advertised[0]!];
  if (advertised.length > 1) candidates.push(advertised[advertised.length - 1]!);
  if (advertised.length > 2) candidates.push(advertised[Math.floor(advertised.length / 2)]!);
  candidates.push(...CODEX_VERIFY_FALLBACK_MODELS);
  return normalizeUniqueModels(candidates).slice(0, CODEX_VERIFY_MAX_CANDIDATE_MODELS);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasFailureError(record: Record<string, unknown>): boolean {
  return record.error !== undefined && record.error !== null;
}

function isFailedStatus(record: Record<string, unknown>): boolean {
  return typeof record.status === 'string' && CODEX_FAILED_RESPONSE_STATUSES.has(record.status);
}

function isResponsesObject(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (hasFailureError(value) || isFailedStatus(value)) return false;
  const validType =
    value.object === 'response' ||
    (typeof value.id === 'string' && value.id.length > 0 && typeof value.status === 'string');
  return validType && Array.isArray(value.output);
}

function isMinimalCompletedResponse(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (hasFailureError(value) || isFailedStatus(value)) return false;
  return value.object === 'response' || (typeof value.id === 'string' && value.id.length > 0);
}

function isCompletedOutputEvent(type: string, record: Record<string, unknown>): boolean {
  if (type === 'response.output_item.done') {
    return isPlainRecord(record.item) && !isFailedStatus(record.item);
  }
  if (type === 'response.output_text.delta') {
    return typeof record.delta === 'string' && record.delta.length > 0;
  }
  if (type === 'response.output_text.done') {
    return typeof record.text === 'string' && record.text.length > 0;
  }
  if (type === 'response.content_part.done') {
    return isPlainRecord(record.part);
  }
  return false;
}

type SseVerificationState = {
  sawCompletedOutput: boolean;
  sawCompleted: boolean;
  sawFailure: boolean;
};

function processSseEventBlock(block: string, state: SseVerificationState): void {
  let eventName = '';
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim();
    } else if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!isPlainRecord(parsed)) return;
  const type = typeof parsed.type === 'string' ? parsed.type : eventName;
  const nestedResponse = isPlainRecord(parsed.response) ? parsed.response : undefined;
  if (
    type === 'error' ||
    type === 'response.failed' ||
    hasFailureError(parsed) ||
    isFailedStatus(parsed) ||
    (nestedResponse && (hasFailureError(nestedResponse) || isFailedStatus(nestedResponse)))
  ) {
    state.sawFailure = true;
    return;
  }
  if (isCompletedOutputEvent(type, parsed)) {
    state.sawCompletedOutput = true;
    return;
  }
  if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.done') {
    const payload = nestedResponse ?? parsed;
    if (
      isResponsesObject(payload) ||
      (state.sawCompletedOutput && isMinimalCompletedResponse(payload))
    ) {
      state.sawCompleted = true;
    }
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  let text = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new Error('Codex verification response is too large');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel();
  }
  return text;
}

type VerificationBodyOutcome = 'verified' | 'rejected' | 'invalid-format';

async function validateCodexVerificationResponse(
  response: Response
): Promise<VerificationBodyOutcome> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    const reader = response.body?.getReader();
    if (!reader) return 'invalid-format';
    const state: SseVerificationState = {
      sawCompletedOutput: false,
      sawCompleted: false,
      sawFailure: false,
    };
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > CODEX_VERIFY_MAX_BODY_BYTES) {
          throw new Error('Codex verification response is too large');
        }
        buffer += decoder.decode(part.value, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match) break;
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          processSseEventBlock(block, state);
          if (state.sawFailure) return 'rejected';
          if (state.sawCompleted) return 'verified';
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        processSseEventBlock(buffer, state);
      }
    } finally {
      await reader.cancel();
    }
    if (state.sawFailure) return 'rejected';
    if (state.sawCompleted) return 'verified';
    return 'invalid-format';
  }

  const text = await readBoundedText(response, CODEX_VERIFY_MAX_BODY_BYTES);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Some relays stream SSE without setting Content-Type: text/event-stream.
    if (/^data:/m.test(text)) {
      const state: SseVerificationState = {
        sawCompletedOutput: false,
        sawCompleted: false,
        sawFailure: false,
      };
      for (const block of text.split(/\r?\n\r?\n/)) {
        if (block.trim()) processSseEventBlock(block, state);
      }
      if (state.sawFailure) return 'rejected';
      if (state.sawCompleted) return 'verified';
    }
    return 'invalid-format';
  }
  if (isPlainRecord(value)) {
    const nested = isPlainRecord(value.response) ? value.response : undefined;
    if (
      hasFailureError(value) ||
      isFailedStatus(value) ||
      (nested && (hasFailureError(nested) || isFailedStatus(nested)))
    ) {
      return 'rejected';
    }
  }
  if (isResponsesObject(value)) return 'verified';
  return 'invalid-format';
}

async function readBrokerErrorCode(response: Response): Promise<string | undefined> {
  try {
    const text = await readBoundedText(response, 4096);
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
}

function formatCodexVerificationError(status: number, brokerCode?: string): Error {
  if (brokerCode === 'redirect_not_allowed') {
    return new Error(
      'Codex endpoint could not verify this API Key (endpoint redirected the request; use the final Base URL)'
    );
  }
  if (brokerCode === 'upstream_request_failed') {
    return new Error('Codex endpoint could not verify this API Key (could not reach endpoint)');
  }
  if (status === 429) {
    return new Error('Codex endpoint could not verify this API Key (HTTP 429 — rate limited)');
  }
  if (status === 404) {
    return new Error(
      'Codex endpoint could not verify this API Key (HTTP 404 — check the Base URL and supported models)'
    );
  }
  if (status > 0) {
    return new Error(`Codex endpoint could not verify this API Key (HTTP ${status})`);
  }
  return new Error('Codex endpoint could not verify this API Key');
}

export async function verifyCodexApiKeyEndpoint(options: {
  baseUrl: string;
  apiKey: string;
  advertisedModels: readonly string[];
  signal?: AbortSignal;
  logger?: Logger;
  brokerFetch?: typeof fetch;
  modelsDiscoveryTimeoutMs?: number;
}): Promise<void> {
  const broker = await startCodexCredentialBroker({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    signal: options.signal,
    fetch: options.brokerFetch,
  });
  // Keep the loopback hop direct so proxy environment variables cannot intercept 127.0.0.1.
  const loopbackDispatcher = new Agent();
  const brokerRequest = (pathname: string, init: RequestInit) =>
    fetchWithUndiciDispatcher(`${broker.baseUrl}${pathname}`, init, loopbackDispatcher);
  const commonHeaders = {
    authorization: `Bearer ${broker.capability}`,
    originator: 'codex_cli_rs',
    'user-agent': `codex_cli_rs/${codexRuntimeManifestJson.version}`,
  };
  try {
    let endpointModels: string[] = [];
    const discoveryController = new AbortController();
    const discoveryTimeoutMs =
      options.modelsDiscoveryTimeoutMs ?? CODEX_MODELS_DISCOVERY_TIMEOUT_MS;
    const discoveryTimer = setTimeout(() => discoveryController.abort(), discoveryTimeoutMs);
    discoveryTimer.unref?.();
    const discoverySignal = options.signal
      ? AbortSignal.any([options.signal, discoveryController.signal])
      : discoveryController.signal;
    try {
      const modelsResponse = await brokerRequest('/models', {
        method: 'GET',
        headers: {
          ...commonHeaders,
          accept: 'application/json',
        },
        redirect: 'error',
        signal: discoverySignal,
      });
      if (modelsResponse.ok) {
        const modelsText = await readBoundedText(modelsResponse, CODEX_VERIFY_MAX_BODY_BYTES);
        endpointModels = parseEndpointModelIds(JSON.parse(modelsText));
      } else {
        await modelsResponse.body?.cancel();
      }
    } catch {
      options.signal?.throwIfAborted();
      // Best-effort discovery: Responses-only or slow /models endpoints fall back to Codex models.
    } finally {
      clearTimeout(discoveryTimer);
    }

    const candidates = selectCodexVerificationModels(options.advertisedModels, endpointModels);
    if (candidates.length === 0) {
      throw new Error('Codex endpoint did not advertise a model');
    }

    let lastFailure: { status: number; brokerCode?: string } | undefined;
    for (let index = 0; index < candidates.length; index++) {
      const model = candidates[index]!;
      const response = await brokerRequest('/responses', {
        method: 'POST',
        headers: {
          ...commonHeaders,
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
        },
        body: JSON.stringify({
          model,
          instructions: 'Reply with OK only.',
          input: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Reply with OK only.' }],
            },
          ],
          tools: [],
          store: false,
          stream: true,
        }),
        redirect: 'error',
        signal: options.signal,
      });

      if (response.ok) {
        const outcome = await validateCodexVerificationResponse(response);
        if (outcome === 'verified') return;
        if (outcome === 'invalid-format') {
          throw new Error('Codex endpoint did not return a Responses result');
        }
        lastFailure = { status: 0 };
        options.logger?.debug(
          `[acp-capabilities] Codex verification response reported failure candidate=${index + 1}/${candidates.length}`
        );
        continue;
      }

      const brokerCode = await readBrokerErrorCode(response);
      lastFailure = { status: response.status, brokerCode };
      options.logger?.debug(
        `[acp-capabilities] Codex verification failed status=${response.status} code=${brokerCode ?? 'none'} candidate=${index + 1}/${candidates.length}`
      );
      const retryableModelRejection =
        (response.status === 400 || response.status === 404 || response.status === 422) &&
        index + 1 < candidates.length;
      if (!retryableModelRejection) {
        throw formatCodexVerificationError(response.status, brokerCode);
      }
    }

    throw formatCodexVerificationError(lastFailure?.status ?? 0, lastFailure?.brokerCode);
  } finally {
    await Promise.allSettled([broker.close(), loopbackDispatcher.close()]);
  }
}

import { toShared } from '@/platform/process-options';
import path from 'path';
import os from 'os';
import * as fs from 'fs';

import {
  type AcpSessionNotification,
  type ACPSessionId,
  type AcpConfigOptionValue,
  DEFAULT_TITLE_GENERATION_PROMPT,
  RECENT_HISTORY_TITLE_GENERATION_PROMPT,
  type AgentConfigCliType,
  type AgentType,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
  type SessionGenerateTitleErrorCode,
  type SessionHistoryInput,
  type TitleGenerationConfig,
  computeTitleGenerationDefaults,
  redactSensitiveTokens,
  sanitizeLodyInternalInstructions,
  stripAssistantDirectives,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import type { TerminalManager } from '@/session/terminal-manager';
import { shutdownLocalAcpAgent, startLocalAcpAgent } from './acp-runner';
import type {
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
} from './drivers/protocol-driver';
import { extractTextFromAgentResponse } from './response-utils';
import { formatErrorMessage } from '@/utils/format-error';
import { runCommandTextLegacy } from '@lody/shared/node/process';

import { normalizeConfigOptions } from './acp-capabilities';
import { readLegacySessionModelState } from './acp-capability-normalization';
import { parseLodyMessagePhase } from '@lody/shared';

const TITLE_GIT_TIMEOUT_MS = 5_000;
const CODEX_TITLE_TIMEOUT_MS = 5 * 60_000;
const TITLE_REGENERATION_TIMEOUT_MS = 60_000;
export const TITLE_TASK_PROMPT_MAX_CHARS = 4_000;
const TITLE_HISTORY_MAX_CHARS = 5_000;
const TITLE_HISTORY_MAX_TURNS = 30;
const TITLE_HISTORY_TURN_MAX_CHARS = 1_200;
const TITLE_HISTORY_LATEST_TURN_MAX_CHARS = 1_800;

const truncateTitleTaskPrompt = (taskPrompt: string): string => {
  if (taskPrompt.length <= TITLE_TASK_PROMPT_MAX_CHARS) {
    return taskPrompt;
  }

  const marker = `\n\n[Title input truncated to ${TITLE_TASK_PROMPT_MAX_CHARS} chars]`;
  return `${taskPrompt.slice(0, TITLE_TASK_PROMPT_MAX_CHARS - marker.length).trimEnd()}${marker}`;
};

export const buildTitlePrompt = (taskPrompt: string): ContentBlock[] => {
  const truncated = truncateTitleTaskPrompt(taskPrompt);
  const text = DEFAULT_TITLE_GENERATION_PROMPT.replace(/\$\{prompt\}/g, () => truncated);
  return [{ type: 'text', text }];
};

const clampHistoryTurnText = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) {
    return text;
  }
  const ellipsis = '\n...\n';
  if (maxChars <= ellipsis.length + 2) {
    return text.slice(0, maxChars).trim();
  }
  const available = maxChars - ellipsis.length;
  const headChars = Math.floor(available * 0.45);
  const tailChars = available - headChars;
  return `${text.slice(0, headChars).trimEnd()}${ellipsis}${text.slice(-tailChars).trimStart()}`;
};

const stripThinkingBlocks = (text: string): string =>
  text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '').trim();

const extractTitleHistoryTurnText = (entry: SessionHistoryInput): string | null => {
  if (entry.role !== 'user' && entry.role !== 'assistant') {
    return null;
  }
  const parts: string[] = [];
  for (const item of entry.items ?? []) {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text);
    }
  }
  if (parts.length === 0) {
    return null;
  }
  const combined = parts.join('\n').trim();
  const withoutThinking =
    entry.role === 'assistant' ? stripThinkingBlocks(stripAssistantDirectives(combined)) : combined;
  const sanitized = redactSensitiveTokens(sanitizeLodyInternalInstructions(withoutThinking))
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return sanitized || null;
};

/**
 * Builds a recent-weighted conversation digest for on-demand title regeneration.
 * Walks from newest to oldest within the character budget so topic shifts favor
 * the latest turns while preserving chronological order in the returned block.
 */
export const buildRecentTitleHistoryDigest = (
  entries: readonly SessionHistoryInput[],
  options?: { maxChars?: number }
): string | null => {
  const maxChars = Math.max(100, options?.maxChars ?? TITLE_HISTORY_MAX_CHARS);
  const extracted: Array<{ label: 'User' | 'Assistant'; text: string }> = [];
  for (const entry of entries) {
    const text = extractTitleHistoryTurnText(entry);
    if (!text) continue;
    extracted.push({
      label: entry.role === 'user' ? 'User' : 'Assistant',
      text,
    });
  }
  if (extracted.length === 0) {
    return null;
  }

  const selected: string[] = [];
  let usedChars = 0;
  for (let i = extracted.length - 1; i >= 0; i--) {
    const turn = extracted[i]!;
    const isLatest = i === extracted.length - 1;
    const perTurnLimit = Math.min(
      isLatest ? TITLE_HISTORY_LATEST_TURN_MAX_CHARS : TITLE_HISTORY_TURN_MAX_CHARS,
      maxChars - `[${turn.label}]\n`.length
    );
    const body = clampHistoryTurnText(turn.text, Math.max(1, perTurnLimit));
    const formatted = `[${turn.label}]\n${body}`;
    const separatorChars = selected.length > 0 ? 2 : 0;
    if (usedChars + separatorChars + formatted.length > maxChars) {
      if (selected.length === 0) {
        const prefix = `[${turn.label}]\n`;
        const remaining = Math.max(1, maxChars - prefix.length);
        selected.push(`${prefix}${clampHistoryTurnText(turn.text, remaining)}`);
      }
      break;
    }
    selected.push(formatted);
    usedChars += separatorChars + formatted.length;
  }

  return selected.reverse().join('\n\n');
};

export const selectRecentTitleHistoryPositions = (
  rows: readonly { role?: unknown }[]
): number[] => {
  const positions: number[] = [];
  for (let i = rows.length - 1; i >= 0 && positions.length < TITLE_HISTORY_MAX_TURNS; i--) {
    const role = rows[i]?.role;
    if (role === 'user' || role === 'assistant') {
      positions.push(i);
    }
  }
  return positions.reverse();
};

const buildRecentHistoryTitlePrompt = (historyDigest: string): ContentBlock[] => {
  const text = RECENT_HISTORY_TITLE_GENERATION_PROMPT.replace(
    /\$\{history\}/g,
    () => historyDigest
  );
  return [{ type: 'text', text }];
};

type SessionConfigSelectEntry = Extract<SessionConfigOption, { type: 'select' }>['options'][number];

const isSelectGroup = (option: SessionConfigSelectEntry): option is SessionConfigSelectGroup =>
  'group' in option;

const selectOptionValues = (option: SessionConfigOption): string[] => {
  if (option.type !== 'select') {
    return [];
  }
  return option.options.flatMap((entry) =>
    isSelectGroup(entry) ? entry.options.map((child) => child.value) : [entry.value]
  );
};

const canApplyConfigOptionValue = (
  option: SessionConfigOption,
  value: string | boolean
): boolean => {
  if (option.type === 'boolean') {
    return typeof value === 'boolean';
  }
  return typeof value === 'string' && selectOptionValues(option).includes(value);
};

type TitleConfigClient = {
  setSessionConfigOption(
    sessionId: ACPSessionId,
    configId: string,
    value: AcpConfigOptionValue
  ): Promise<SessionConfigOption[] | undefined>;
  unstable_setSessionModel(sessionId: ACPSessionId, modelId: string): Promise<void>;
};

export async function applyTitleConfigOptions(options: {
  client: TitleConfigClient;
  acpSessionId: ACPSessionId;
  sessionResponse: unknown;
  configOptionValues: Record<string, AcpConfigOptionValue>;
  requireAvailable?: boolean;
  signal?: AbortSignal;
  logger: Logger;
}): Promise<void> {
  const sessionResponse = options.sessionResponse as {
    configOptions?: SessionConfigOption[] | null;
  };
  let currentConfigOptions = sessionResponse.configOptions ?? [];
  const modelConfigOption = currentConfigOptions.find((option) => option.category === 'model');
  const legacyModelState = readLegacySessionModelState(options.sessionResponse);
  const entries = Object.entries(options.configOptionValues).sort(([left], [right]) => {
    const modelKey = modelConfigOption?.id ?? (legacyModelState ? 'model' : undefined);
    return Number(right === modelKey) - Number(left === modelKey);
  });

  for (const [key, value] of entries) {
    options.signal?.throwIfAborted();
    const currentOption = currentConfigOptions.find((option) => option.id === key);
    if (currentOption && canApplyConfigOptionValue(currentOption, value)) {
      const updatedConfigOptions = await options.client.setSessionConfigOption(
        options.acpSessionId,
        key,
        value
      );
      currentConfigOptions = updatedConfigOptions ?? currentConfigOptions;
      continue;
    }

    const isAdvertisedLegacyModel =
      !modelConfigOption &&
      key === 'model' &&
      typeof value === 'string' &&
      legacyModelState?.availableModels.some((model) => model.modelId === value);
    if (isAdvertisedLegacyModel) {
      await options.client.unstable_setSessionModel(options.acpSessionId, value);
      continue;
    }

    if (options.requireAvailable) {
      throw new Error(`Unavailable title config option ${key}=${String(value)}`);
    }
    options.logger.debug(
      `[title-generator] Skipping unavailable title config option ${key}=${String(value)}`
    );
  }
  options.signal?.throwIfAborted();
}

export const extractTitleFromAgentResponse = (response: unknown): string | null =>
  extractTextFromAgentResponse(response);

export const extractTitleChunkFromNotification = (
  notification: AcpSessionNotification
): string | null => {
  const update = notification.update;
  if (update.sessionUpdate !== 'agent_message_chunk') {
    return null;
  }
  const content = update.content;
  if (!content || content.type !== 'text') {
    return null;
  }

  const phase = parseLodyMessagePhase(update._meta);
  // Codex also permits an unknown phase, especially with custom providers.
  if (phase !== undefined && phase !== 'final_answer') {
    return null;
  }

  return content.text;
};

export const sanitizeTitle = (candidate?: string | null): string | null => {
  if (!candidate) return null;
  const normalized = candidate
    .replace(/\\[rnt]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const unquoted = normalized
    .replace(/^["'\u201C\u201D\u2018\u2019`]+|["'\u201C\u201D\u2018\u2019`]+$/g, '')
    .trim();
  if (!unquoted) return null;

  const withoutMarkdown = unquoted
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^__(.+)__$/, '$1')
    .trim();

  if (!withoutMarkdown) return null;
  return withoutMarkdown.slice(0, 80);
};

const looksLikeProviderControlPayload = (candidate: string): boolean => {
  const trimmed = candidate.trim();
  if (
    /^\{\s*['"]?(?:type|status|error)['"]?\s*:/i.test(trimmed) ||
    /["']type["']\s*:\s*["'](?:error|warning)["']/i.test(trimmed) ||
    /\binvalid_request_error\b/i.test(trimmed) ||
    /^HTTP\s+[45]\d\d\b/i.test(trimmed) ||
    /^(?:internal server error|bad request|too many requests)\s*(?:[:({-]|$)/i.test(trimmed) ||
    /^(?:error|warning|failed|failure)\s*(?:[:{]|\[)/i.test(trimmed)
  ) {
    return true;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return (
      record.type === 'error' ||
      record.type === 'warning' ||
      (typeof record.status === 'number' && record.status >= 400) ||
      typeof record.error === 'string' ||
      (typeof record.error === 'object' && record.error !== null)
    );
  } catch {
    return false;
  }
};

export const sanitizeGeneratedTitle = (candidate?: string | null): string | null => {
  if (!candidate) {
    return null;
  }
  const withoutInternalInstructions = stripAssistantDirectives(
    sanitizeLodyInternalInstructions(candidate)
  );
  if (
    !withoutInternalInstructions ||
    looksLikeProviderControlPayload(withoutInternalInstructions)
  ) {
    return null;
  }
  return sanitizeTitle(withoutInternalInstructions);
};

const ensureWorkdirIsGitRepo = async (
  workdir: string,
  logger: Logger,
  signal?: AbortSignal
): Promise<boolean> => {
  const isGitRepo = async (): Promise<boolean> => {
    try {
      const result = await runCommandTextLegacy(
        {
          command: 'git',
          args: ['rev-parse', '--is-inside-work-tree'],
          cwd: workdir,
          timeout: TITLE_GIT_TIMEOUT_MS,
          check: 'exit-0',
        },
        { ...toShared(), signal }
      );
      return result.stdout.trim() === 'true';
    } catch {
      return false;
    }
  };

  if (await isGitRepo()) {
    return true;
  }
  signal?.throwIfAborted();

  try {
    await runCommandTextLegacy(
      {
        command: 'git',
        args: ['init', '--quiet'],
        cwd: workdir,
        timeout: TITLE_GIT_TIMEOUT_MS,
        check: 'exit-0',
      },
      { ...toShared(), signal }
    );
  } catch (error) {
    signal?.throwIfAborted();
    logger.debug(
      `[title-generator] Failed to init git repo in ${workdir}: ${formatErrorMessage(error)}`
    );
    return false;
  }

  return await isGitRepo();
};

const noopTerminalManager: TerminalManager = {
  createTerminal: async () => {
    throw new Error('Terminal not supported in isolated title agent');
  },
  terminalOutput: async () => {
    throw new Error('Terminal not supported in isolated title agent');
  },
  releaseTerminal: async () => {},
  waitForTerminalExit: async () => ({ exitCode: null }),
  killTerminal: async () => {},
};

type BaseIsolatedTitleOptions = {
  cliType: AgentConfigCliType;
  agentType: AgentType;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  agentConfigId?: string;
  magpieGatewayUrl?: string;
  logger: Logger;
  env?: Record<string, string>;
  userExplicitEnv?: Record<string, string>;
  managedProfile?: import('./managed-profile').ManagedProfileExecution;
  titleConfig?: TitleGenerationConfig;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type IsolatedTitleLaunchOptions = Omit<
  BaseIsolatedTitleOptions,
  'logger' | 'signal' | 'timeoutMs'
>;

export type GenerateTitleOptions = BaseIsolatedTitleOptions & {
  taskPrompt: string;
};

export type GenerateTitleFromHistoryOptions = BaseIsolatedTitleOptions & {
  historyDigest: string;
};

type IsolatedTitleFailureCode = Extract<
  SessionGenerateTitleErrorCode,
  'TIMEOUT' | 'CANCELLED' | 'GENERATION_FAILED'
>;

export type GenerateTitleFromHistoryResult =
  | { success: true; title: string }
  | {
      success: false;
      code: IsolatedTitleFailureCode;
      message: string;
    };

class IsolatedTitleFailure extends Error {
  constructor(
    readonly code: IsolatedTitleFailureCode,
    message: string
  ) {
    super(message);
    this.name = 'IsolatedTitleFailure';
  }
}

const waitAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });

const runIsolatedTitlePrompt = async (
  options: BaseIsolatedTitleOptions & {
    prompt: ContentBlock[];
    timeoutMs: number | undefined;
    timeoutLabel: string;
  }
): Promise<string | null> => {
  if (options.signal?.aborted) {
    throw new IsolatedTitleFailure('CANCELLED', 'Title generation was cancelled.');
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-title-agent-'));
  const titleAbort = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => {
    titleAbort.abort(new IsolatedTitleFailure('CANCELLED', 'Title generation was cancelled.'));
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  if (options.signal?.aborted && !titleAbort.signal.aborted) {
    onCallerAbort();
  }

  try {
    titleAbort.signal.throwIfAborted();
    if (
      options.agentType === 'codex' &&
      !(await ensureWorkdirIsGitRepo(workdir, options.logger, titleAbort.signal))
    ) {
      throw new IsolatedTitleFailure(
        'GENERATION_FAILED',
        'Failed to initialize temporary Git repository for Codex title generation.'
      );
    }
    titleAbort.signal.throwIfAborted();

    let collectedText = '';
    let unphasedText = '';
    const startupStartedAt = Date.now();
    options.logger.debug(
      `[title-generator] Starting isolated title ACP agent (cliType=${options.cliType} agentType=${options.agentType})`
    );
    const { agentProcess, client, acpSessionId, sessionResponse } = await startLocalAcpAgent({
      managedProfile: options.managedProfile,
      cliType: options.cliType,
      agentType: options.agentType,
      customAcp: options.customAcp,
      runtimeOverrides: options.runtimeOverrides,
      agentConfigId: options.agentConfigId,
      magpieGatewayUrl: options.magpieGatewayUrl,
      workdir,
      env: { ...process.env, ...options.env, LODY_TITLE_AGENT: '1' },
      ...(options.userExplicitEnv ? { userExplicitEnv: options.userExplicitEnv } : {}),
      logger: options.logger,
      terminalManager: noopTerminalManager,
      terminalEnabled: false,
      signal: titleAbort.signal,
      onUpdateMessage: (msg) => {
        const text = extractTitleChunkFromNotification(msg);
        if (text) {
          if (parseLodyMessagePhase(msg.update._meta) === 'final_answer') {
            collectedText += text;
          } else {
            unphasedText += text;
          }
        }
      },
      onRequestPermission: async (
        _requestId: string,
        _request: RequestPermissionRequest
      ): Promise<RequestPermissionResponse> => ({ outcome: { outcome: 'cancelled' } }),
      extraArgs: [],
    });
    options.logger.debug(
      `[title-generator] Isolated title ACP agent ready (acpSessionId=${acpSessionId} startupDuration=${
        Date.now() - startupStartedAt
      }ms)`
    );

    let onGenerateAbort: (() => void) | undefined;
    try {
      const hasAbortBudget = options.timeoutMs !== undefined || options.signal !== undefined;
      // Startup keeps its own bounded ACP startup timeouts inside startLocalAcpAgent;
      // arm the prompt/config deadline after startup completes.
      if (options.timeoutMs !== undefined) {
        timeout = setTimeout(() => {
          titleAbort.abort(
            new IsolatedTitleFailure(
              'TIMEOUT',
              `${options.timeoutLabel} exceeded ${options.timeoutMs}ms`
            )
          );
        }, options.timeoutMs);
        timeout.unref?.();
      }
      const generate = async (): Promise<string | null> => {
        const configuredValues = options.titleConfig?.configOptionValues;
        const configOptionValues =
          configuredValues && Object.keys(configuredValues).length > 0
            ? configuredValues
            : computeTitleGenerationDefaults(
                options.cliType,
                options.agentType,
                normalizeConfigOptions(sessionResponse.configOptions) ?? [],
                { magpieGatewayUrl: options.magpieGatewayUrl }
              );

        if (configOptionValues) {
          if (client) {
            const hasExplicitTitleConfig = Boolean(
              configuredValues && Object.keys(configuredValues).length > 0
            );
            await applyTitleConfigOptions({
              client,
              acpSessionId,
              sessionResponse,
              configOptionValues,
              requireAvailable:
                options.cliType === 'builtin' &&
                options.agentType === 'codex' &&
                (hasExplicitTitleConfig || !options.magpieGatewayUrl),
              signal: titleAbort.signal,
              logger: options.logger,
            });
          }
        }

        // Title material is only what the agent streams in answer to this prompt;
        // everything delivered before this line is discarded. pi-acp emits its startup
        // banner (or, with quietStartup, its update notice) as an untyped
        // agent_message_chunk right after session/new, outside any turn, and without this
        // reset it filled sanitizeTitle's 80-character window. What puts that chunk ahead
        // of the reset is the config round trip above: applying an option is a real
        // request to the agent. A titleConfig whose every value the agent cannot apply
        // skips that request, and is not covered.
        collectedText = '';
        unphasedText = '';

        titleAbort.signal.throwIfAborted();
        options.logger.debug(
          `[title-generator] Sending title prompt (acpSessionId=${acpSessionId})`
        );
        const response = await client?.prompt(
          acpSessionId,
          options.prompt,
          hasAbortBudget ? { signal: titleAbort.signal } : undefined
        );
        titleAbort.signal.throwIfAborted();
        options.logger.debug(
          `[title-generator] Title prompt returned (acpSessionId=${acpSessionId})`
        );

        const deadline = Date.now() + 10000;
        while (Date.now() < deadline && collectedText.trim() === '' && unphasedText.trim() === '') {
          await waitAbortable(100, titleAbort.signal);
        }

        // Explicit final answers take precedence over compatibility text. Never
        // concatenate unknown-phase commentary with a phase-aware final answer.
        const fromStream = sanitizeGeneratedTitle(
          collectedText.trim() ? collectedText : unphasedText
        );
        if (fromStream) {
          return fromStream;
        }

        const rawTitle = extractTextFromAgentResponse(response);
        const sanitized = sanitizeGeneratedTitle(rawTitle);
        if (sanitized) {
          return sanitized;
        }
        return null;
      };

      if (!hasAbortBudget) {
        return await generate();
      }

      // A deadline on the waiter alone would leave the ACP process and its raw
      // request running. Abort the title work, then the finally block ends its tree.
      const abortPromise = new Promise<never>((_, reject) => {
        if (titleAbort.signal.aborted) {
          reject(titleAbort.signal.reason);
          return;
        }
        onGenerateAbort = () => reject(titleAbort.signal.reason);
        titleAbort.signal.addEventListener('abort', onGenerateAbort, { once: true });
      });
      return await Promise.race([generate(), abortPromise]);
    } finally {
      if (onGenerateAbort) {
        titleAbort.signal.removeEventListener('abort', onGenerateAbort);
      }
      clearTimeout(timeout);
      await shutdownLocalAcpAgent({
        agentProcess,
        client,
        acpSessionId,
        deleteSession: true,
        force: titleAbort.signal.aborted,
        logger: options.logger,
        sessionLabel: `title-generator:${options.cliType}/${options.agentType}`,
      });
    }
  } catch (error) {
    if (error instanceof IsolatedTitleFailure) {
      throw error;
    }
    if (titleAbort.signal.aborted && titleAbort.signal.reason instanceof IsolatedTitleFailure) {
      throw titleAbort.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onCallerAbort);
    try {
      fs.rmSync(workdir, { recursive: true, force: true });
    } catch (error) {
      options.logger.debug(
        `[title-generator] Failed to remove temporary workdir ${workdir}: ${formatErrorMessage(error)}`
      );
    }
  }
};

export const generateTitleIsolated = async (
  options: GenerateTitleOptions
): Promise<string | null> => {
  const fallbackTitle = sanitizeGeneratedTitle(options.taskPrompt);
  const timeoutMs =
    options.timeoutMs ??
    (options.cliType === 'builtin' && options.agentType === 'codex'
      ? CODEX_TITLE_TIMEOUT_MS
      : undefined);
  try {
    const generated = await runIsolatedTitlePrompt({
      ...options,
      prompt: buildTitlePrompt(options.taskPrompt),
      timeoutMs,
      timeoutLabel:
        options.cliType === 'builtin' && options.agentType === 'codex'
          ? 'Codex title generation'
          : 'Title generation',
    });
    return generated ?? fallbackTitle;
  } catch (error) {
    options.logger.debug('Failed to generate title with args:', error);
    return fallbackTitle;
  }
};

export const generateTitleFromHistoryIsolated = async (
  options: GenerateTitleFromHistoryOptions
): Promise<GenerateTitleFromHistoryResult> => {
  const timeoutMs = options.timeoutMs ?? TITLE_REGENERATION_TIMEOUT_MS;
  try {
    const generated = await runIsolatedTitlePrompt({
      ...options,
      prompt: buildRecentHistoryTitlePrompt(options.historyDigest),
      timeoutMs,
      timeoutLabel: 'Session title generation',
    });
    if (!generated) {
      return {
        success: false,
        code: 'GENERATION_FAILED',
        message: 'Agent did not return a valid title.',
      };
    }
    return { success: true, title: generated };
  } catch (error) {
    if (error instanceof IsolatedTitleFailure) {
      return {
        success: false,
        code: error.code,
        message: error.message,
      };
    }
    return {
      success: false,
      code: 'GENERATION_FAILED',
      message: formatErrorMessage(error) || 'Failed to generate session title.',
    };
  }
};

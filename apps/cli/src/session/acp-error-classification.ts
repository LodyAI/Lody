import {
  isAcpStartupProcessFailure,
  isAcpTransportDisconnectMessage,
} from '@/agent/acp-startup-monitor';
import type { ChatFailedCode, ChatFailedReason } from '@lody/shared';
import { parseFailureResetAt } from '@lody/shared';
import type { SubmissionOutcome } from '@lody/shared/agent-domain';
import {
  formatErrorMessage,
  formatErrorWithCauses,
  readStructuredErrorDataMessages,
} from '@/utils/format-error';

export const ACP_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  REQUEST_CANCELLED: -32800,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
} as const;

export type ParsedACPError = {
  code: number;
  message: string;
  data?: unknown;
};

const getStringField = (value: unknown, field: string): string | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const fieldValue = (value as Record<string, unknown>)[field];
  return typeof fieldValue === 'string' && fieldValue.length > 0 ? fieldValue : undefined;
};

const getACPDiagnosticText = (error: unknown, parsedError?: ParsedACPError | null): string => {
  const parsed = parsedError ?? parseACPError(error);
  if (parsed) {
    return [parsed.message, ...readStructuredErrorDataMessages(parsed.data)].join('\n');
  }
  return formatErrorMessage(error);
};

const AUTHENTICATION_REQUIRED_PATTERNS = [
  /\bnot logged in\b/i,
  /\bauthentication required\b/i,
  /\bplease run\s+\/login\b/i,
  /\bplease\s+(?:sign|log)\s+in\b/i,
  /\bsession expired\b[\s\S]{0,160}\b(?:log|sign) in\b/i,
  /\brefresh token\b[\s\S]{0,160}\bexpired\b/i,
  /\b(?:oauth|access|refresh|bearer|api)[ _-]?(?:token|key)\b[\s\S]{0,160}\b(?:already used|revoked|cannot be refreshed|could not be refreshed)\b/i,
  // Providers that report an expired credential without naming the remedy.
  // Requiring an auth noun (oauth/token/credential/api key) next to "expired"
  // keeps unrelated expiries — TLS certificates, caches, trial periods — out.
  /\boauth\b[\s\S]{0,80}\bexpired\b/i,
  /\b(?:oauth|access|refresh|bearer|api)[ _-]?(?:token|key)\b[\s\S]{0,80}\b(?:has |is |was )?expired\b/i,
  /\bexpired\b[\s\S]{0,80}\b(?:oauth|access|refresh|bearer)[ _-]?token\b/i,
  /\b(?:incorrect|invalid)\s+api[ _-]?key\b/i,
  /\binvalid\s+x-api-key\b/i,
  /\bauthentication_error\b/i,
] as const;

export const parseACPError = (error: unknown): ParsedACPError | null => {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const errorObj = error as Record<string, unknown>;
  if (typeof errorObj.code === 'number' && typeof errorObj.message === 'string') {
    return {
      code: errorObj.code,
      message: errorObj.message,
      data: errorObj.data,
    };
  }

  return null;
};

export const getACPErrorUserMessage = (error: ParsedACPError): string => {
  const [firstDataMessage] = readStructuredErrorDataMessages(error.data);
  return firstDataMessage ?? error.message;
};

const UPSTREAM_API_ERROR_PREFIX = /^(?:Internal error:\s*)?API Error:\s*(?:500|502|503|504|529)\b/;

export const isUpstreamApiACPError = (error: ParsedACPError): boolean => {
  if (
    [error.message, ...readStructuredErrorDataMessages(error.data)].some((candidate) =>
      UPSTREAM_API_ERROR_PREFIX.test(candidate.trimStart())
    )
  ) {
    return true;
  }
  if (readStructuredCode(error) !== 'model_error') {
    return false;
  }
  const diagnosticText = getACPDiagnosticText(error, error);
  return (
    /\b(?:500|502|503|504|529)\b[\s\S]{0,60}\b(?:internal server error|bad gateway|service unavailable|gateway timeout|overloaded)\b/i.test(
      diagnosticText
    ) || /\boverloaded_error\b/i.test(diagnosticText)
  );
};

/**
 * Codex app-server exposes model-capacity failures as the stable
 * `serverOverloaded` error kind in RequestError.data; Sorbet exposes transient
 * rate-limit failures without a quota-window reset timestamp as `errorKind: 'rate_limit'`.
 */
export const isProviderOverloadedACPError = (error: ParsedACPError): boolean =>
  getStringField(error.data, 'codexErrorInfo') === 'serverOverloaded' ||
  (getStringField(error.data, 'errorKind') === 'rate_limit' &&
    !hasStructuredCapacityReset(error.data));

export const isAcpSessionStorageIncompatibleError = (error: unknown): boolean => {
  const diagnosticText = getACPDiagnosticText(error);
  return (
    /session artifact[\s\S]{0,1000}uses \.jsonl(?:\.zstd)?[\s\S]{0,1000}configured for compression/iu.test(
      diagnosticText
    ) ||
    /session root[\s\S]{0,1000}contains both raw and Zstandard session artifacts/iu.test(
      diagnosticText
    )
  );
};

export const isAgentDisconnectedError = (error: unknown): boolean => {
  // Startup diagnostics can quote transport text in stderr or their cause.
  // They must reach the pre-prompt failure notice instead of generic disconnect copy.
  if (isAcpStartupProcessFailure(error)) return false;
  return isAcpTransportDisconnectMessage(getACPDiagnosticText(error));
};

const DEFINITIVE_SESSION_NOT_FOUND_LINE_PATTERN =
  /^(?:(?:(?:rpc|acp|internal)\s+)?error:\s*|failed:\s*){0,2}(?:acp\s+)?session not found(?:\.(?:$|\s)|$|[:\-(,!\s])/i;

const hasDefinitiveSessionNotFoundLine = (texts: readonly string[]): boolean =>
  texts.some((text) =>
    text.split(/\r?\n/).some((line) => DEFINITIVE_SESSION_NOT_FOUND_LINE_PATTERN.test(line.trim()))
  );

export const isAcpSessionNotFoundError = (error: unknown): boolean => {
  const parsed = parseACPError(error);
  if (
    parsed?.code !== ACP_ERROR_CODES.INTERNAL_ERROR &&
    parsed?.code !== ACP_ERROR_CODES.RESOURCE_NOT_FOUND
  ) {
    return false;
  }
  if (isAuthenticationRequiredACPError(error)) {
    return false;
  }
  return hasDefinitiveSessionNotFoundLine([
    parsed.message,
    ...readStructuredErrorDataMessages(parsed.data),
  ]);
};

export const isNonSessionResourceNotFoundACPError = (error: unknown): boolean => {
  for (const link of walkErrorChain(error)) {
    const parsed = parseACPError(link);
    if (parsed?.code === ACP_ERROR_CODES.RESOURCE_NOT_FOUND && !isAcpSessionNotFoundError(link)) {
      return true;
    }
  }
  return false;
};

/** One link of the chain says "this is an authentication failure". */
const isAcpAuthRequiredErrorShape = (error: unknown): boolean => {
  if (parseACPError(error)?.code === ACP_ERROR_CODES.AUTH_REQUIRED) {
    return true;
  }
  // Matched structurally rather than by `instanceof`: the error class lives in
  // `agent-client`, which this module must not import back into.
  return (
    !!error &&
    typeof error === 'object' &&
    (error as Error).name === 'AcpAuthenticationRequiredError'
  );
};

/**
 * Authentication evidence must survive wrapping. `AgentClient.startSession`
 * rewraps a failed `loadSession`/`resumeSession` as `[ACP_RESUME_FAILED] …`
 * with the provider error attached as `cause`, and the restore path decides
 * from this answer alone whether to ask the user to sign in or to throw the
 * resumable ACP session away. Reading only the outer error loses that.
 */
const walkErrorChain = function* (error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = (current as { cause?: unknown }).cause;
  }
};

const getACPAuthDiagnosticText = (error: unknown, parsedError?: ParsedACPError | null): string => {
  const direct = getACPDiagnosticText(error, parsedError);
  const withCauses = formatErrorWithCauses(error);
  return direct.includes(withCauses) ? direct : `${direct}\n${withCauses}`;
};

const matchesAuthenticationText = (text: string): boolean =>
  AUTHENTICATION_REQUIRED_PATTERNS.some((pattern) => pattern.test(text));

/**
 * Some provider runtimes still wrap expired OAuth credentials in an ACP
 * internal error instead of using ACP's dedicated auth-required code. Keep the
 * compatibility match narrow and limited to provider-owned text that names an
 * auth credential, so unrelated expiries are not read as a sign-in prompt.
 */
export const isAuthenticationRequiredACPError = (error: unknown): boolean => {
  for (const link of walkErrorChain(error)) {
    if (isAcpAuthRequiredErrorShape(link)) {
      return true;
    }
    // Matched per link, not once over the flattened chain: the SDK's
    // `RequestError` is an `Error`, and `formatErrorWithCauses` prints only its
    // message for a nested one — dropping the `data.details` that carries the
    // provider's expired-credential text. `getACPDiagnosticText` reads `data`.
    if (matchesAuthenticationText(getACPDiagnosticText(link))) {
      return true;
    }
  }
  // Covers a non-object error and anything the cause walk cannot reach, such as
  // an AggregateError's `errors` entries.
  return matchesAuthenticationText(getACPAuthDiagnosticText(error, parseACPError(error)));
};

const BILLING_EXHAUSTION_CODES = ['billing_exhausted'] as const;
const QUOTA_EXHAUSTION_CODES = ['quota_exhausted'] as const;

const readStructuredCode = (error: unknown): string | undefined => {
  const parsed = parseACPError(error);
  const code = parsed ? getStringField(parsed.data, 'code') : undefined;
  return code?.toLowerCase();
};

/**
 * Read a stable `ChatFailedCode` from structured ACP error data. The schema
 * allowlist is applied here because provider error payloads are untrusted.
 */
export const getACPErrorFailureCode = (error: unknown): ChatFailedCode | undefined => {
  for (const link of walkErrorChain(error)) {
    const code = readStructuredCode(link);
    if (code === 'git_executable_not_found' || code === 'antigravity_verification_required') {
      return code;
    }
  }
  return undefined;
};

const MODEL_REJECTION_PATTERN =
  /\b(invalid|unsupported|unknown|unavailable|not found|not offered|retired|deprecated|does not exist)\b/i;

/**
 * True when an agent rejected initial session model/config during establishment
 * (`session/new`, `session/resume`, `session/load`, or `session/fork`) so the
 * client may retry once without initial config to fall back to the agent default.
 * Never matches auth, verification, billing, quota, or non-RPC transport errors.
 */
export const isAcpInitialSessionConfigRejection = (error: unknown): boolean => {
  const parsed = parseACPError(error);
  if (!parsed) return false;
  if (
    isAuthenticationRequiredACPError(error) ||
    getACPErrorFailureCode(error) !== undefined ||
    isBillingExhaustedACPError(error) ||
    isQuotaExhaustedACPError(error)
  ) {
    return false;
  }
  if (parsed.code === ACP_ERROR_CODES.INVALID_PARAMS) {
    return true;
  }
  return [parsed.message, ...readStructuredErrorDataMessages(parsed.data)].some(
    (text) => /\bmodel\b/i.test(text) && MODEL_REJECTION_PATTERN.test(text)
  );
};

const BILLING_EXHAUSTION_PATTERNS = [
  /\b402\b[\s\S]{0,120}\b(?:payment|billing|balance|credits?|deposit)/i,
  /\b(?:payment|billing|balance|credits?)\b[\s\S]{0,120}\b402\b/i,
  /\binsufficient\b[\s\S]{0,40}\b(?:quota|credits?|balance|funds?)\b/i,
  /\b(?:available|current|remaining)\s+balance\b[\s\S]{0,120}\binsufficient\b/i,
  /\b(?:out of|exceeded?)\b[\s\S]{0,40}\bbudget\b/i,
  /\bbilling\b[\s\S]{0,80}\b(?:limit|required)\b/i,
] as const;

const QUOTA_EXHAUSTION_PATTERNS = [
  /\bquota\b[\s\S]{0,60}\b(?:exhausted|exceeded|depleted)\b/i,
  /\b(?:exhausted|exceeded|depleted)\b[\s\S]{0,60}\b(?:usage |monthly |daily )?quota\b/i,
  /\busage limit\b[\s\S]{0,80}\b(?:exceeded|reached)\b/i,
] as const;

const matchesAnyPattern = (text: string, patterns: readonly RegExp[]): boolean =>
  patterns.some((pattern) => pattern.test(text));

const walkErrorChainText = (error: unknown): string[] => {
  const texts: string[] = [];
  for (const link of walkErrorChain(error)) {
    const parsed = parseACPError(link);
    texts.push(parsed ? getACPDiagnosticText(link, parsed) : formatErrorMessage(link));
  }
  if (texts.length === 0) texts.push(formatErrorMessage(error));
  return texts;
};

/**
 * Provider balance/credit exhaustion. Structured codes win over copy because
 * upstream text changes freely; the text fallback exists because ACP adapters
 * forward the provider payload as `-32603 data:{code:'model_error'}` with the
 * original message. This check must run ahead of the auth/quota matchers:
 * providers (observed: DeepSeek) wrap an empty balance in generic 401/429
 * copy, and reading that as auth or rate-limit misdirects the user.
 */
export const isBillingExhaustedACPError = (error: unknown): boolean => {
  for (const link of walkErrorChain(error)) {
    const code = readStructuredCode(link);
    if (code && (BILLING_EXHAUSTION_CODES as readonly string[]).includes(code)) return true;
    if (
      matchesAnyPattern(
        getACPDiagnosticText(link, parseACPError(link) ?? undefined),
        BILLING_EXHAUSTION_PATTERNS
      )
    )
      return true;
  }
  return false;
};

/** Provider quota-window exhaustion: retrying inside the window cannot succeed. */
export const isQuotaExhaustedACPError = (error: unknown): boolean => {
  for (const link of walkErrorChain(error)) {
    const code = readStructuredCode(link);
    if (code && (QUOTA_EXHAUSTION_CODES as readonly string[]).includes(code)) return true;
    const parsed = parseACPError(link);
    if (parsed) {
      const codex = getStringField(parsed.data, 'codexErrorInfo');
      if (codex === 'usageLimitExceeded' || codex === 'usage_limit_exceeded') return true;
      const errorKind = getStringField(parsed.data, 'errorKind');
      if (errorKind === 'quota_exceeded') return true;
      if (errorKind === 'rate_limit' && hasStructuredCapacityReset(parsed.data)) return true;
    }
    if (
      matchesAnyPattern(getACPDiagnosticText(link, parsed ?? undefined), QUOTA_EXHAUSTION_PATTERNS)
    )
      return true;
  }
  return false;
};

const readPositiveNumberField = (value: unknown, field: string): number | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const fieldValue = (value as Record<string, unknown>)[field];
  return typeof fieldValue === 'number' && Number.isFinite(fieldValue) && fieldValue > 0
    ? fieldValue
    : undefined;
};

const readCapacityWaitMeta = (data: unknown): Record<string, unknown> | undefined => {
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const direct = record['sorbet.dev/capacityWait'];
  if (direct && typeof direct === 'object') return direct as Record<string, unknown>;
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') {
      const nested = (value as Record<string, unknown>)['sorbet.dev/capacityWait'];
      if (nested && typeof nested === 'object') return nested as Record<string, unknown>;
    }
  }
  return undefined;
};

const hasStructuredCapacityReset = (data: unknown): boolean => {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  if (
    readPositiveNumberField(record, 'resetAtEpochSeconds') !== undefined ||
    readPositiveNumberField(record, 'resetsAtEpochSeconds') !== undefined
  ) {
    return true;
  }
  const capacityWait = readCapacityWaitMeta(data);
  return capacityWait
    ? readPositiveNumberField(capacityWait, 'resumeAtEpochMs') !== undefined
    : false;
};

/**
 * Extract the quota-reset instant a provider names for a capacity failure.
 * Structured epoch fields win over free text; text parsing defers to the
 * shared parser, which only accepts ISO timestamps or explicit UTC wall-clock
 * copy rather than inventing a local-time guess.
 */
export const extractCapacityResetAt = (error: unknown): string | undefined => {
  for (const link of walkErrorChain(error)) {
    const parsed = parseACPError(link);
    if (!parsed?.data || typeof parsed.data !== 'object') continue;
    const data = parsed.data as Record<string, unknown>;
    const epochSeconds =
      readPositiveNumberField(data, 'resetAtEpochSeconds') ??
      readPositiveNumberField(data, 'resetsAtEpochSeconds');
    if (epochSeconds !== undefined) return new Date(epochSeconds * 1000).toISOString();
    const capacityWait = readCapacityWaitMeta(parsed.data);
    const resumeAtEpochMs = capacityWait
      ? readPositiveNumberField(capacityWait, 'resumeAtEpochMs')
      : undefined;
    if (resumeAtEpochMs !== undefined) return new Date(resumeAtEpochMs).toISOString();
  }
  const text = walkErrorChainText(error).join('\n');
  return parseFailureResetAt(text, Date.now());
};
export const mapACPErrorToFailureReason = (error: ParsedACPError): ChatFailedReason => {
  // Balance/quota evidence outranks the auth copy it is often wrapped in (DeepSeek reports
  // an empty balance through generic 401/429 text): signing in again cannot refill credits.
  if (isBillingExhaustedACPError(error)) {
    return 'acp_billing_exhausted';
  }
  if (isAuthenticationRequiredACPError(error)) {
    return 'acp_auth_required';
  }
  switch (error.code) {
    case ACP_ERROR_CODES.INTERNAL_ERROR:
      // Some adapters wrap a stale JSON-RPC transport as "-32603 Internal error"; treat
      // transport-disposal text as a recoverable disconnect, not a generic "Agent internal error".
      if (isAgentDisconnectedError(error) || isAcpSessionNotFoundError(error)) {
        return 'agent_disconnected';
      }
      if (isQuotaExhaustedACPError(error)) {
        return 'acp_quota_exhausted';
      }
      if (isProviderOverloadedACPError(error)) {
        return 'acp_provider_overloaded';
      }
      if (isUpstreamApiACPError(error)) {
        return 'acp_upstream_api_error';
      }
      if (isAcpSessionStorageIncompatibleError(error)) {
        return 'acp_session_storage_incompatible';
      }
      return 'acp_internal_error';
    case ACP_ERROR_CODES.RESOURCE_NOT_FOUND:
      if (isAcpSessionNotFoundError(error)) {
        return 'agent_disconnected';
      }
      return 'acp_resource_not_found';
    case ACP_ERROR_CODES.REQUEST_CANCELLED:
      return 'acp_request_cancelled';
    case ACP_ERROR_CODES.METHOD_NOT_FOUND:
      return 'acp_method_not_found';
    case ACP_ERROR_CODES.INVALID_PARAMS:
      return 'acp_invalid_params';
    case ACP_ERROR_CODES.INVALID_REQUEST:
      return 'acp_invalid_request';
    case ACP_ERROR_CODES.PARSE_ERROR:
      return 'acp_parse_error';
    default:
      return 'acp_unknown_error';
  }
};

const NON_TERMINATING_STRUCTURED_CODES: ReadonlySet<string> = new Set([
  'model_error',
  'model_aborted',
  'model_invalid_response',
  'quota_exhausted',
  'billing_exhausted',
  'no_model_available',
]);

export const shouldTerminateOnACPError = (
  error: ParsedACPError,
  failureReason: ChatFailedReason
): boolean => {
  if (failureReason === 'agent_disconnected') {
    return true;
  }
  const structuredCode = readStructuredCode(error);
  if (structuredCode !== undefined && NON_TERMINATING_STRUCTURED_CODES.has(structuredCode)) {
    return false;
  }
  if (failureReason === 'acp_auth_required') {
    return true;
  }
  if (failureReason === 'acp_upstream_api_error') {
    return false;
  }
  if (failureReason === 'acp_provider_overloaded') {
    return false;
  }
  if (failureReason === 'acp_quota_exhausted' || failureReason === 'acp_billing_exhausted') {
    // The process is healthy; the provider refused. After a top-up or quota reset the same
    // session continues, so killing the agent would only discard its context.
    return false;
  }
  return error.code === ACP_ERROR_CODES.INTERNAL_ERROR;
};

export const shouldRecoverStaleACPConnectionPrompt = (args: {
  error: unknown;
  alreadyAttempted: boolean;
  hasPromptOutput: boolean;
  isHandoverTurn?: boolean;
  submissionOutcome?: SubmissionOutcome;
}): boolean =>
  !args.isHandoverTurn &&
  args.submissionOutcome?.status !== 'transport_ambiguous' &&
  !args.alreadyAttempted &&
  !args.hasPromptOutput &&
  !isAuthenticationRequiredACPError(args.error) &&
  (isAgentDisconnectedError(args.error) || isAcpSessionNotFoundError(args.error));

export const isAcpResumeError = (error: unknown): boolean => {
  const lower = formatErrorMessage(error).toLowerCase();
  return lower.includes('acp_resume_unsupported') || lower.includes('acp_resume_failed');
};

export const isAcpForkError = (error: unknown): boolean => {
  const lower = formatErrorMessage(error).toLowerCase();
  return (
    lower.includes('acp_fork_unsupported') ||
    lower.includes('acp_fork_at_turn_unsupported') ||
    lower.includes('acp_fork_failed')
  );
};

/** Structured provider evidence only; neither generic 429 nor billing failure authorizes recovery. */
export function classifyCapacityFailure(
  error: unknown
): 'rate_limited' | 'quota_exhausted' | 'provider_overloaded' | undefined {
  const parsed = parseACPError(error);
  if (!parsed) return undefined;
  const codex = getStringField(parsed.data, 'codexErrorInfo');
  if (codex === 'serverOverloaded') return 'provider_overloaded';
  if (codex === 'usageLimitExceeded' || codex === 'usage_limit_exceeded') return 'quota_exhausted';
  if (getStringField(parsed.data, 'errorKind') === 'rate_limit') return 'rate_limited';
  // Claude's explicit session-limit failure may omit errorKind.
  if (/You've hit your session limit\s*·\s*resets\b/i.test(parsed.message))
    return 'quota_exhausted';
  return undefined;
}

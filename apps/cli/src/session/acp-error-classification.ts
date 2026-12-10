import {
  isAcpStartupProcessFailure,
  isAcpTransportDisconnectMessage,
} from '@/agent/acp-startup-monitor';
import type { ChatFailedReason } from '@lody/shared';
import type { SubmissionOutcome } from '@lody/shared/agent-domain';
import { formatErrorMessage, formatErrorWithCauses } from '@/utils/format-error';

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

const getACPErrorDataMessages = (data: unknown): string[] => {
  const messages: string[] = [];
  if (typeof data === 'string' && data.length > 0) {
    messages.push(data);
  }
  const details = getStringField(data, 'details');
  if (details) {
    messages.push(details);
  }
  const message = getStringField(data, 'message');
  if (message) {
    messages.push(message);
  }
  return messages;
};

const getACPDiagnosticText = (error: unknown, parsedError?: ParsedACPError | null): string => {
  const parsed = parsedError ?? parseACPError(error);
  if (parsed) {
    return [parsed.message, ...getACPErrorDataMessages(parsed.data)].join('\n');
  }
  return formatErrorMessage(error);
};

const AUTHENTICATION_REQUIRED_PATTERNS = [
  /\bnot logged in\b/i,
  /\bno configured acp provider\b/i,
  /\bauthentication required\b/i,
  /\bplease run\s+\/login\b/i,
  /\bsession expired\b[\s\S]{0,160}\b(?:log|sign) in again\b/i,
  /\brefresh token\b[\s\S]{0,160}\b(?:already used|expired|revoked|cannot be refreshed|could not be refreshed)\b/i,
  /\baccess token\b[\s\S]{0,160}\bcould not be refreshed\b[\s\S]{0,160}\brefresh token\b/i,
  // Providers that report an expired credential without naming the remedy.
  // Requiring an auth noun (oauth/token/credential/api key) next to "expired"
  // keeps unrelated expiries — TLS certificates, caches, trial periods — out.
  /\boauth\b[\s\S]{0,80}\b(?:session|token|credentials?|login)\b[\s\S]{0,80}\bexpired\b/i,
  /\b(?:oauth|access|refresh|bearer|api)[ _-]?(?:token|key)\b[\s\S]{0,80}\b(?:has |is |was )?expired\b/i,
  /\bexpired\b[\s\S]{0,80}\b(?:oauth|access|refresh|bearer)[ _-]?token\b/i,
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
  const [firstDataMessage] = getACPErrorDataMessages(error.data);
  return firstDataMessage ?? error.message;
};

export const isUpstreamApiACPError = (error: ParsedACPError): boolean =>
  /API Error:\s*(?:500|502|503|529)\b/.test(getACPDiagnosticText(error, error));

/**
 * Codex app-server exposes model-capacity failures as the stable
 * `serverOverloaded` error kind in RequestError.data. Match the structured
 * value only: provider copy changes, and a generic HTTP 503 may instead mean a
 * transport outage that should retain the ordinary upstream-error behavior.
 */
export const isProviderOverloadedACPError = (error: ParsedACPError): boolean =>
  getStringField(error.data, 'codexErrorInfo') === 'serverOverloaded';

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

export const isAcpSessionNotFoundError = (error: unknown): boolean => {
  const parsed = parseACPError(error);
  if (parsed?.code !== ACP_ERROR_CODES.INTERNAL_ERROR) {
    return false;
  }
  return /\bsession not found\b/i.test(getACPDiagnosticText(error, parsed));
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

export const mapACPErrorToFailureReason = (error: ParsedACPError): ChatFailedReason => {
  if (isAuthenticationRequiredACPError(error)) {
    return 'acp_auth_required';
  }
  switch (error.code) {
    case ACP_ERROR_CODES.INTERNAL_ERROR:
      // Some ACP adapters wrap a stale JSON-RPC transport as "-32603 Internal error".
      // Treat known transport-disposal text as a recoverable agent disconnect instead
      // of surfacing a generic "Agent internal error" to users.
      if (isAgentDisconnectedError(error) || isAcpSessionNotFoundError(error)) {
        return 'agent_disconnected';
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

export const shouldTerminateOnACPError = (
  error: ParsedACPError,
  failureReason: ChatFailedReason
): boolean => {
  if (failureReason === 'acp_auth_required') {
    return true;
  }
  if (failureReason === 'acp_upstream_api_error') {
    return false;
  }
  if (failureReason === 'acp_provider_overloaded') {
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

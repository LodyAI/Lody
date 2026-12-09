import { AcpStartupProcessError, AcpStartupProcessExitError } from '../agent/acp-startup-monitor';
import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  ACP_ERROR_CODES,
  classifyCapacityFailure,
  extractCapacityResetAt,
  getACPErrorFailureCode,
  getACPErrorUserMessage,
  isAcpInitialSessionConfigRejection,
  isAcpSessionStorageIncompatibleError,
  isAuthenticationRequiredACPError,
  isAgentDisconnectedError,
  isAcpSessionNotFoundError,
  isNonSessionResourceNotFoundACPError,
  isProviderOverloadedACPError,
  mapACPErrorToFailureReason,
  parseACPError,
  shouldRecoverStaleACPConnectionPrompt,
  shouldTerminateOnACPError,
} from './acp-error-classification';

describe('ACP error classification', () => {
  it('parses JSON-RPC ACP errors', () => {
    expect(
      parseACPError({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'Connection is disposed.' },
      })
    ).toEqual({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Connection is disposed.' },
    });
  });

  it('reads only schema-known failure codes from structured ACP error data', () => {
    const base = { code: ACP_ERROR_CODES.AUTH_REQUIRED, message: 'Verify your account' };
    expect(
      getACPErrorFailureCode({
        ...base,
        data: { code: 'antigravity_verification_required' },
      })
    ).toBe('antigravity_verification_required');
    expect(getACPErrorFailureCode({ ...base, data: { code: 'git_executable_not_found' } })).toBe(
      'git_executable_not_found'
    );
    expect(
      getACPErrorFailureCode({ ...base, data: { code: 'untrusted_provider_code' } })
    ).toBeUndefined();
    expect(getACPErrorFailureCode(base)).toBeUndefined();
  });

  it('keeps startup diagnostics out of generic disconnect classification', () => {
    const options = {
      sessionId: 'synthetic-startup',
      command: 'npx',
      args: [],
      stderrTail: 'npm error EBADDEVENGINES; ACP connection closed',
    };
    for (const error of [
      new AcpStartupProcessError({ ...options, cause: new Error('ACP connection closed') }),
      new AcpStartupProcessExitError({ ...options, exitCode: 1, signal: null }),
    ]) {
      expect(parseACPError(error)).toBeNull();
      expect(isAgentDisconnectedError(error)).toBe(false);
      expect(error.message).toContain('EBADDEVENGINES');
    }
  });

  it('maps disposed ACP connections to agent_disconnected', () => {
    const error = {
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Connection is disposed.' },
    };
    const parsed = parseACPError(error);

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAgentDisconnectedError(error)).toBe(true);
    expect(mapACPErrorToFailureReason(parsed)).toBe('agent_disconnected');
    expect(shouldTerminateOnACPError(parsed, 'agent_disconnected')).toBe(true);
  });

  it('maps missing ACP adapter sessions to agent_disconnected', () => {
    const error = {
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Session not found' },
    };
    const parsed = parseACPError(error);

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAcpSessionNotFoundError(error)).toBe(true);
    expect(mapACPErrorToFailureReason(parsed)).toBe('agent_disconnected');
    expect(shouldTerminateOnACPError(parsed, 'agent_disconnected')).toBe(true);
  });

  const missing = 'Session not found';
  const resource = (message: string) => new RequestError(-32002, message);
  const auth = (details: string) => ({ code: -32002, message: missing, data: { details } });
  const disconnected = 'agent_disconnected';
  const notFound = 'acp_resource_not_found';
  const signIn = 'acp_auth_required';
  it.each([
    [resource('Session not found: acp-old'), disconnected],
    [resource('Session not found: oauth-refactor'), disconnected],
    [
      { code: -32002, message: 'Resource not found', data: { details: missing + ': old' } },
      disconnected,
    ],
    [resource('Internal error: Session not found'), disconnected],
    [resource('ACP session not found'), disconnected],
    [resource('Resource not found: /missing/file'), notFound],
    [resource('Resource not found: /missing/Session not found.txt'), notFound],
    [resource('/missing/Session not found.txt'), notFound],
    [resource('Session not found.txt'), notFound],
    [auth('OAuth session expired'), signIn],
    [auth('OAuth expired'), signIn],
    [auth('Access token has expired'), signIn],
    [auth('Please sign in'), signIn],
    [auth('API key revoked'), signIn],
    [auth('Session expired. Log in'), signIn],
    [auth('Access token could not be refreshed'), signIn],
    [{ code: -32603, message: 'Session not found: Authentication required' }, signIn],
    [{ code: -32000, message: 'Authentication required. ACP connection closed' }, signIn],
  ] as const)('classifies %j as %s', (error, reason) => {
    const recover = (alreadyAttempted = false, hasPromptOutput = false) =>
      shouldRecoverStaleACPConnectionPrompt({ error, alreadyAttempted, hasPromptOutput });
    const parsed = parseACPError(error);
    if (!parsed) throw new Error('expected ACP error');
    expect(mapACPErrorToFailureReason(parsed)).toBe(reason);
    expect(shouldTerminateOnACPError(parsed, reason)).toBe(reason !== notFound);
    expect(isAuthenticationRequiredACPError(error)).toBe(reason === signIn);
    expect(isAcpSessionNotFoundError(error)).toBe(reason === disconnected);
    expect(recover()).toBe(reason === disconnected);
    expect(recover(true)).toBe(false);
    expect(recover(false, true)).toBe(false);
    if (reason !== signIn) {
      const wrapped = new Error('[ACP_RESUME_FAILED]', { cause: error });
      expect(isNonSessionResourceNotFoundACPError(error)).toBe(reason === notFound);
      expect(isNonSessionResourceNotFoundACPError(wrapped)).toBe(reason === notFound);
    }
  });

  it('keeps upstream API failures retryable without terminating the session', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'API Error: 500 {"error":{"message":"overloaded"}}' },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_upstream_api_error');
    expect(shouldTerminateOnACPError(parsed, 'acp_upstream_api_error')).toBe(false);
  });

  it.each([
    {
      name: 'API Error prefix in message',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'API Error: 502 Bad Gateway',
      },
    },
    {
      name: 'Internal error prefix before API Error in data.details',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: '  Internal error: API Error: 503 Service Unavailable' },
      },
    },
    {
      name: 'API Error prefix in string data',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: 'API Error: 529 {"type":"error"}',
      },
    },
    {
      name: 'API Error prefix in data.message',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { message: 'API Error: 500 {"error":{"message":"overloaded"}}' },
      },
    },
    {
      name: 'API Error 504 prefix in data.details',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'API Error: 504 Gateway Timeout' },
      },
    },
  ])('classifies prefixed upstream errors as acp_upstream_api_error: $name', ({ error }) => {
    const parsed = parseACPError(error);
    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_upstream_api_error');
    expect(shouldTerminateOnACPError(parsed, 'acp_upstream_api_error')).toBe(false);
  });

  it.each([
    {
      name: 'mid-sentence API Error: 502 in data.details',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'Previous log mentioned API Error: 502 during retry' },
      },
    },
    {
      name: 'multi-line reply quoting API Error: 502 on a later line',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'Summary:\nAPI Error: 502 was seen earlier' },
      },
    },
    {
      name: 'non-transient 400 API error',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'API Error: 400 prompt too long' },
      },
    },
    {
      name: '5000 status code prefix',
      error: {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'API Error: 5000 custom code' },
      },
    },
  ])(
    'does not misclassify non-upstream internal errors as acp_upstream_api_error: $name',
    ({ error }) => {
      const parsed = parseACPError(error);
      if (!parsed) {
        throw new Error('expected ACP error to parse');
      }
      expect(mapACPErrorToFailureReason(parsed)).toBe('acp_internal_error');
      expect(shouldTerminateOnACPError(parsed, 'acp_internal_error')).toBe(true);
    }
  );

  it('maps Codex model capacity to a resumable provider overload', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: {
        message: 'Selected model is at capacity. Please try a different model.',
        codexErrorInfo: 'serverOverloaded',
      },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isProviderOverloadedACPError(parsed)).toBe(true);
    expect(classifyCapacityFailure(parsed)).toBe('provider_overloaded');
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_provider_overloaded');
    expect(shouldTerminateOnACPError(parsed, 'acp_provider_overloaded')).toBe(false);
  });

  it('maps DeepSeek Harness compression conflicts to an actionable storage reason', () => {
    const details =
      'turn failed: session artifact "/Users/test/.dsh/sessions/project/session/session.jsonl.zstd" uses .jsonl.zstd, but this backend is configured for compression "none"; use a separate root or select the matching compression mode';
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAcpSessionStorageIncompatibleError(parsed)).toBe(true);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_session_storage_incompatible');
    expect(shouldTerminateOnACPError(parsed, 'acp_session_storage_incompatible')).toBe(true);
    expect(getACPErrorUserMessage(parsed)).toBe(details);
  });

  it('keeps ordinary internal errors classified as acp_internal_error', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Agent invariant failed' },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_internal_error');
  });

  it.each([
    'Not logged in · Please run /login',
    'Session expired. Please run /login to sign in again.',
    'refresh token cannot be refreshed',
    'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
  ])('maps provider reauthentication errors to acp_auth_required: %s', (details) => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAuthenticationRequiredACPError(parsed)).toBe(true);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_auth_required');
    expect(shouldTerminateOnACPError(parsed, 'acp_auth_required')).toBe(true);
  });

  it.each([
    'OAuth session expired',
    'Your OAuth token has expired.',
    'API key expired — reconnect the provider',
    'Request rejected: expired access token',
  ])('maps expired-credential errors without a remedy to acp_auth_required: %s', (details) => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAuthenticationRequiredACPError(parsed)).toBe(true);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_auth_required');
  });

  it.each([
    'The TLS certificate expired on 2026-01-01',
    'Your free trial expired',
    'Cache entry expired; refetching',
  ])('does not read unrelated expiries as a sign-in prompt: %s', (details) => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAuthenticationRequiredACPError(parsed)).toBe(false);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_internal_error');
  });

  // `AgentClient.startSession` rewraps a failed loadSession/resumeSession like
  // this. Reading only the outer error sends the restore path into the fallback
  // that replaces the resumable ACP session with a fresh one.
  const wrapResumeFailure = (cause: unknown): Error =>
    new Error('[ACP_RESUME_FAILED] loadSession: Internal error', { cause });

  // The SDK rejects with `RequestError`, an `Error` subclass; some adapters
  // surface the raw JSON-RPC object instead. Both shapes must classify the
  // same, and only the `Error` one hides `data.details` from a flattened cause
  // dump — which is exactly how a wrapped auth failure escaped detection.
  const acpErrorShapes = [
    {
      shape: 'SDK RequestError',
      build: (details: string): unknown =>
        new RequestError(ACP_ERROR_CODES.INTERNAL_ERROR, 'Internal error', { details }),
    },
    {
      shape: 'raw JSON-RPC object',
      build: (details: string): unknown => ({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details },
      }),
    },
  ] as const;

  it.each(acpErrorShapes)(
    'sees an expired credential through the resume wrapper: $shape',
    ({ build }) => {
      expect(
        isAuthenticationRequiredACPError(wrapResumeFailure(build('OAuth session expired')))
      ).toBe(true);
    }
  );

  it.each(acpErrorShapes)(
    'does not read an ordinary resume failure as an authentication failure: $shape',
    ({ build }) => {
      expect(
        isAuthenticationRequiredACPError(wrapResumeFailure(build('Session artifact is corrupt')))
      ).toBe(false);
    }
  );

  it('sees the dedicated auth-required code through the resume wrapper', () => {
    const wrapped = wrapResumeFailure(
      new RequestError(ACP_ERROR_CODES.AUTH_REQUIRED, 'Authentication required')
    );

    expect(isAuthenticationRequiredACPError(wrapped)).toBe(true);
  });

  it('does not treat unrelated token refresh errors as provider login failures', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Failed to refresh the model catalog cache token' },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAuthenticationRequiredACPError(parsed)).toBe(false);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_internal_error');
  });

  it('does not treat non-internal session-not-found errors as stale ACP sessions', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INVALID_PARAMS,
      message: 'Session not found',
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(isAcpSessionNotFoundError(parsed)).toBe(false);
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_invalid_params');
  });

  it('prefers ACP data details for user-facing diagnostics', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INVALID_PARAMS,
      message: 'Invalid params',
      data: { details: 'missing prompt' },
    });

    if (!parsed) {
      throw new Error('expected ACP error to parse');
    }
    expect(getACPErrorUserMessage(parsed)).toBe('missing prompt');
  });

  it('only retries stale prompt failures once and before prompt output', () => {
    const error = {
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Connection is disposed.' },
    };

    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: false,
        hasPromptOutput: false,
      })
    ).toBe(true);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: true,
        hasPromptOutput: false,
      })
    ).toBe(false);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: false,
        hasPromptOutput: true,
      })
    ).toBe(false);
  });

  it('retries missing ACP adapter sessions only once and before prompt output', () => {
    const error = {
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Session not found' },
    };

    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: false,
        hasPromptOutput: false,
      })
    ).toBe(true);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: true,
        hasPromptOutput: false,
      })
    ).toBe(false);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error,
        alreadyAttempted: false,
        hasPromptOutput: true,
      })
    ).toBe(false);
  });

  it('gates stale ACP prompt recovery on handover and submission outcome boundaries', () => {
    const disconnectError = {
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { details: 'Connection is disposed.' },
    };
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: disconnectError,
        alreadyAttempted: false,
        hasPromptOutput: false,
        submissionOutcome: { status: 'transport_ambiguous', message: 'Connection is disposed.' },
      })
    ).toBe(false);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: disconnectError,
        alreadyAttempted: false,
        hasPromptOutput: false,
        isHandoverTurn: true,
      })
    ).toBe(false);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: disconnectError,
        alreadyAttempted: false,
        hasPromptOutput: false,
        isHandoverTurn: true,
        submissionOutcome: {
          status: 'rejected_before_insert',
          code: 'not_inserted',
          message: 'stale',
        },
      })
    ).toBe(false);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: disconnectError,
        alreadyAttempted: false,
        hasPromptOutput: false,
        isHandoverTurn: false,
        submissionOutcome: {
          status: 'rejected_before_insert',
          code: 'not_inserted',
          message: 'stale',
        },
      })
    ).toBe(true);
  });

  it('classifies provider billing exhaustion before auth copy and never terminates the process', () => {
    // Sorbet forwards upstream billing failures as -32603 data:{code:'model_error'}
    // with the provider text intact; DeepSeek wraps an empty balance in generic 401 copy.
    const cases = [
      {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: {
          code: 'model_error',
          message: 'Insufficient Balance: your available balance is insufficient',
        },
      },
      {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'API Error: 402 payment required: credit balance too low',
      },
      {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'error code: 402 - insufficient balance',
      },
      {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'You exceeded your current quota: billing hard limit reached',
      },
    ];
    for (const error of cases) {
      const parsed = parseACPError(error);
      if (!parsed) throw new Error('expected ACP error to parse');
      expect(mapACPErrorToFailureReason(parsed)).toBe('acp_billing_exhausted');
      expect(shouldTerminateOnACPError(parsed, 'acp_billing_exhausted')).toBe(false);
    }
  });

  it('prefers structured billing_exhausted and quota_exhausted codes over text', () => {
    const billing = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { code: 'billing_exhausted', message: 'anything' },
    });
    const quota = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { code: 'quota_exhausted', message: 'anything' },
    });
    if (!billing || !quota) throw new Error('expected ACP errors to parse');
    expect(mapACPErrorToFailureReason(billing)).toBe('acp_billing_exhausted');
    expect(mapACPErrorToFailureReason(quota)).toBe('acp_quota_exhausted');
    expect(shouldTerminateOnACPError(quota, 'acp_quota_exhausted')).toBe(false);
  });

  it('maps codex usage-limit evidence to quota exhaustion', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { codexErrorInfo: 'usageLimitExceeded' },
    });
    if (!parsed) throw new Error('expected ACP error to parse');
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_quota_exhausted');
  });

  it('keeps overloaded capacity classified as overload rather than quota', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { codexErrorInfo: 'serverOverloaded' },
    });
    if (!parsed) throw new Error('expected ACP error to parse');
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_provider_overloaded');
  });

  it('does not read ordinary 429 rate-limit copy as billing or quota exhaustion', () => {
    const parsed = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'API Error: 429 rate limit reached, please slow down',
    });
    if (!parsed) throw new Error('expected ACP error to parse');
    expect(mapACPErrorToFailureReason(parsed)).toBe('acp_internal_error');
  });

  it('extracts structured quota reset instants ahead of provider copy', () => {
    const structured = extractCapacityResetAt({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { code: 'quota_exhausted', resetAtEpochSeconds: 1_900_000_000 },
    });
    expect(structured).toBe(new Date(1_900_000_000 * 1000).toISOString());

    const capacityWait = extractCapacityResetAt({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Internal error',
      data: { 'sorbet.dev/capacityWait': { resumeAtEpochMs: 1_900_000_000_000 } },
    });
    expect(capacityWait).toBe(new Date(1_900_000_000_000).toISOString());

    const isoCopy = extractCapacityResetAt({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'usage limit exceeded, resets at 2033-02-03T04:05:00Z',
    });
    expect(isoCopy).toBe('2033-02-03T04:05:00.000Z');

    const noReset = extractCapacityResetAt({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'quota exhausted, try again later',
    });
    expect(noReset).toBeUndefined();
  });

  it('classifies only initial model/config rejections for default-model fallback', () => {
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.INVALID_PARAMS,
        message: 'Invalid params',
      })
    ).toBe(true);
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { details: 'Unsupported model: retired-model' },
      })
    ).toBe(true);
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
      })
    ).toBe(false);
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.AUTH_REQUIRED,
        message: 'Authentication required',
      })
    ).toBe(false);
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Unsupported model',
        data: { code: 'antigravity_verification_required' },
      })
    ).toBe(false);
    expect(
      isAcpInitialSessionConfigRejection({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Model quota exhausted',
        data: { code: 'quota_exhausted' },
      })
    ).toBe(false);
    expect(isAcpInitialSessionConfigRejection(new Error('socket closed'))).toBe(false);
  });

  it('classifies HTTP 401 invalid API key failures as acp_auth_required and keeps Sorbet model_error processes alive', () => {
    for (const details of [
      '401 Incorrect API key provided: sk-test.',
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      'Invalid API key',
    ]) {
      const parsed = parseACPError({
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
        data: { code: 'model_error', details },
      });
      if (!parsed) throw new Error('expected ACP error to parse');
      expect(isAuthenticationRequiredACPError(parsed)).toBe(true);
      expect(mapACPErrorToFailureReason(parsed)).toBe('acp_auth_required');
      expect(shouldTerminateOnACPError(parsed, 'acp_auth_required')).toBe(false);
    }
  });

  it('classifies Sorbet structured rate_limit and model_error failures without terminating the daemon', () => {
    const quotaRateLimit = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Too Many Requests',
      data: {
        code: 'model_error',
        errorKind: 'rate_limit',
        resetsAtEpochSeconds: 1_900_000_500,
      },
    });
    const transientRateLimit = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: 'Too Many Requests',
      data: {
        code: 'model_error',
        errorKind: 'rate_limit',
      },
    });
    const upstream503 = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: '503 Service Unavailable',
      data: { code: 'model_error' },
    });
    const model400 = parseACPError({
      code: ACP_ERROR_CODES.INTERNAL_ERROR,
      message: '400 invalid tool schema',
      data: { code: 'model_error' },
    });
    if (!quotaRateLimit || !transientRateLimit || !upstream503 || !model400) {
      throw new Error('expected ACP errors to parse');
    }

    expect(mapACPErrorToFailureReason(quotaRateLimit)).toBe('acp_quota_exhausted');
    expect(extractCapacityResetAt(quotaRateLimit)).toBe(
      new Date(1_900_000_500 * 1000).toISOString()
    );
    expect(shouldTerminateOnACPError(quotaRateLimit, 'acp_quota_exhausted')).toBe(false);

    expect(mapACPErrorToFailureReason(transientRateLimit)).toBe('acp_provider_overloaded');
    expect(shouldTerminateOnACPError(transientRateLimit, 'acp_provider_overloaded')).toBe(false);

    expect(mapACPErrorToFailureReason(upstream503)).toBe('acp_upstream_api_error');
    expect(shouldTerminateOnACPError(upstream503, 'acp_upstream_api_error')).toBe(false);

    expect(mapACPErrorToFailureReason(model400)).toBe('acp_internal_error');
    expect(shouldTerminateOnACPError(model400, 'acp_internal_error')).toBe(false);
  });
});

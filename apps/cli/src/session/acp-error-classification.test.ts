import { AcpStartupProcessError, AcpStartupProcessExitError } from '../agent/acp-startup-monitor';
import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  ACP_ERROR_CODES,
  classifyCapacityFailure,
  getACPErrorUserMessage,
  isAcpSessionStorageIncompatibleError,
  isAuthenticationRequiredACPError,
  isAgentDisconnectedError,
  isAcpSessionNotFoundError,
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
});

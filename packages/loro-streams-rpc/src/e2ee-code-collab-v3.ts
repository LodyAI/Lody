import {
  CODE_COLLAB_V3_E2EE_CAPABILITIES,
  E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES,
  E2eeCodeCollabV3ContextSnapshotSchema,
  e2eeCodeCollabV3RequestEnvelopeBytes,
  e2eeCodeCollabV3ResponseEnvelopeBytes,
  isE2eeV3ListQuery,
  isE2eeV3ListDiff,
  resolveSupportedCodeCollabV3E2eeCapabilities,
  type CodeCollabV3E2eeCapabilityKey,
  type CodeCollabV3E2eeMethod,
  type E2eeCodeCollabV3ContextSnapshot,
} from '@lody/shared/e2ee-rpc';
import {
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3SaveRequestSchema,
  codeCollabV3Utf8ByteLength,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  safeParseCodeCollabV3SaveResponseForRequest,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3ErrorResponse,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3SaveResponse,
} from '@lody/shared/code-collab-v3';
import {
  LocalMachineRpcRequestSchema,
  LocalMachineRpcResponseSchema,
  type LocalMachineRpcRequest,
  type LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';

const DEFAULT_E2EE_V3_LIST_TIMEOUT_MS = 30_000;
const REQUEST_ID_RE = /^[0-9a-f]{32}$/u;

export type E2eeCodeCollabV3CallOptions = {
  readonly requestId?: string;
  readonly timeoutMs?: number;
  readonly ownerSessionId?: string;
  readonly signal?: AbortSignal;
};

export type E2eeCodeCollabV3ClientDeps = {
  readonly workspaceId: string;
  readonly requestEncryptedFeature: (
    request: LocalMachineRpcRequest,
    options?: { readonly requestId?: string; readonly signal?: AbortSignal }
  ) => Promise<LocalMachineRpcResponse>;
  /** Require authenticated target evidence. Never probe local IPC over a remote transport. */
  readonly getTrustedContext: (
    machineId: string
  ) => Promise<E2eeCodeCollabV3ContextSnapshot | null | undefined>;
  readonly onContextMismatch?: (
    machineId: string,
    updated: E2eeCodeCollabV3ContextSnapshot
  ) => void;
  readonly isSaveReady?: (machineId: string) => Promise<boolean>;
  readonly generateRequestId?: () => string;
};

type Parsed<T> = { success: true; data: T } | { success: false };

function defaultRequestId(): string {
  return globalThis.crypto.randomUUID().replaceAll('-', '');
}

function mapTransportFailureToV3Error(
  response: Extract<LocalMachineRpcResponse, { ok: false }>
): CodeCollabV3ErrorResponse {
  const code = response.code ?? '';
  if (
    code === 'permission_denied' ||
    code === 'e2ee_rpc_denied' ||
    code === 'e2ee_machine_not_owned' ||
    code === 'e2ee_machine_not_shared' ||
    code === 'e2ee_device_revoked' ||
    code === 'e2ee_member_removed' ||
    code === 'forbidden' ||
    code === 'unauthorized'
  ) {
    return { status: 'error', code: 'permission_denied', retryable: false };
  }
  if (code === 'e2ee_feature_size' || code === 'budget_too_small') {
    return { status: 'error', code: 'budget_too_small', retryable: false };
  }
  if (code === 'e2ee_feature_busy' || code === 'busy') {
    return { status: 'error', code: 'busy', retryable: true };
  }
  if (code === 'invalid_request' || code === 'invalid_input') {
    return { status: 'error', code: 'invalid_request', retryable: false };
  }
  return { status: 'error', code: 'unavailable', retryable: true };
}

function mapThrownErrorToV3Error(error: unknown): CodeCollabV3ErrorResponse {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes('e2ee_rpc_denied') ||
    message.includes('e2ee_machine_not_owned') ||
    message.includes('e2ee_machine_not_shared') ||
    message.includes('e2ee_device_revoked') ||
    message.includes('e2ee_member_removed')
  ) {
    return { status: 'error', code: 'permission_denied', retryable: false };
  }
  if (message.includes('e2ee_feature_size')) {
    return { status: 'error', code: 'budget_too_small', retryable: false };
  }
  if (message.includes('e2ee_feature_busy')) {
    return { status: 'error', code: 'busy', retryable: true };
  }
  return { status: 'error', code: 'unavailable', retryable: true };
}

function extractContextMismatchSnapshot(raw: unknown): E2eeCodeCollabV3ContextSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.status !== 'error' || record.code !== 'context_mismatch') return null;
  const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse({
    hostInstance: record.hostInstance,
    capabilityGeneration: record.capabilityGeneration,
    capabilities: record.capabilities,
  });
  return parsed.success ? parsed.data : null;
}

export function createE2eeCodeCollabV3Client(deps: E2eeCodeCollabV3ClientDeps) {
  // Bind each method to its capability and codecs here. Callers cannot select a weaker grant.
  const bind =
    <P extends { hostInstance: string; capabilityGeneration: number }, R>(
      method: CodeCollabV3E2eeMethod,
      schema: { safeParse(raw: unknown): Parsed<P> },
      capabilityFor: (params: P) => CodeCollabV3E2eeCapabilityKey | null,
      parseResponse: (params: P, raw: unknown) => Parsed<R>
    ) =>
    async (
      machineId: string,
      params: P,
      options?: E2eeCodeCollabV3CallOptions
    ): Promise<R | CodeCollabV3ErrorResponse | null> => {
      const parsed = schema.safeParse(params);
      const capability = parsed.success && capabilityFor(parsed.data);
      if (!parsed.success || !capability)
        return { status: 'error', code: 'invalid_request', retryable: false };
      const parsedParams = parsed.data;
      const snapshot = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(
        await deps.getTrustedContext(machineId)
      );
      if (!snapshot.success) return null;
      const context = snapshot.data;
      const saveExecutionReady =
        capability === CODE_COLLAB_V3_E2EE_CAPABILITIES.save &&
        (await deps.isSaveReady?.(machineId)) === true;
      const supported = resolveSupportedCodeCollabV3E2eeCapabilities(context.capabilities, {
        saveExecutionReady,
      });
      if (!supported[capability]) return null;

      if (
        parsedParams.hostInstance !== context.hostInstance ||
        parsedParams.capabilityGeneration !== context.capabilityGeneration
      ) {
        return {
          status: 'error',
          code: 'context_mismatch',
          hostInstance: context.hostInstance,
          capabilityGeneration: context.capabilityGeneration,
          capabilities: context.capabilities,
        };
      }

      const requestId = options?.requestId ?? (deps.generateRequestId ?? defaultRequestId)();
      if (!REQUEST_ID_RE.test(requestId)) {
        return { status: 'error', code: 'invalid_request', retryable: false };
      }

      const parsedRequest = LocalMachineRpcRequestSchema.safeParse({
        workspaceId: deps.workspaceId,
        machineId,
        method,
        params: parsedParams,
        ...(options?.ownerSessionId ? { ownerSessionId: options.ownerSessionId } : {}),
        timeoutMs: options?.timeoutMs ?? DEFAULT_E2EE_V3_LIST_TIMEOUT_MS,
      });
      if (!parsedRequest.success) {
        return { status: 'error', code: 'invalid_request', retryable: false };
      }

      const featureInputJson = JSON.stringify({ requestId, request: parsedRequest.data });
      const requestEnvelopeBytes = e2eeCodeCollabV3RequestEnvelopeBytes(
        method,
        codeCollabV3Utf8ByteLength(featureInputJson)
      );
      if (requestEnvelopeBytes > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES) {
        return { status: 'error', code: 'invalid_request', retryable: false };
      }

      try {
        const rawResponse = await deps.requestEncryptedFeature(parsedRequest.data, {
          requestId,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        const parsedEnvelope = LocalMachineRpcResponseSchema.safeParse(rawResponse);
        if (!parsedEnvelope.success) {
          return { status: 'error', code: 'unavailable', retryable: true };
        }

        const outcomeJson = JSON.stringify(parsedEnvelope.data);
        const responseEnvelopeBytes = e2eeCodeCollabV3ResponseEnvelopeBytes(
          codeCollabV3Utf8ByteLength(outcomeJson)
        );
        if (responseEnvelopeBytes > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES) {
          return { status: 'error', code: 'unavailable', retryable: false };
        }

        if (!parsedEnvelope.data.ok) {
          return mapTransportFailureToV3Error(parsedEnvelope.data);
        }

        const parsedResponse = parseResponse(parsedParams, parsedEnvelope.data.result);
        if (!parsedResponse.success) {
          return { status: 'error', code: 'unavailable', retryable: false };
        }

        const refreshedContext = extractContextMismatchSnapshot(parsedResponse.data);
        if (refreshedContext) {
          deps.onContextMismatch?.(machineId, refreshedContext);
        }

        return parsedResponse.data;
      } catch (error) {
        return mapThrownErrorToV3Error(error);
      }
    };

  const caps = CODE_COLLAB_V3_E2EE_CAPABILITIES;
  return {
    query: bind<CodeCollabV3QueryRequest, CodeCollabV3QueryResponse>(
      'code-collab/v3-query',
      CodeCollabV3QueryRequestSchema,
      (p) => (p.kind === 'file' ? caps.files : isE2eeV3ListQuery(p) ? caps.browse : null),
      safeParseCodeCollabV3QueryResponseForRequest
    ),
    read: bind<CodeCollabV3ReadRequest, CodeCollabV3ReadResponse>(
      'code-collab/v3-read',
      CodeCollabV3ReadRequestSchema,
      () => caps.files,
      safeParseCodeCollabV3ReadResponseForRequest
    ),
    save: bind<CodeCollabV3SaveRequest, CodeCollabV3SaveResponse>(
      'code-collab/v3-save',
      CodeCollabV3SaveRequestSchema,
      () => caps.save,
      safeParseCodeCollabV3SaveResponseForRequest
    ),
    diff: bind<CodeCollabV3DiffRequest, CodeCollabV3DiffResponse>(
      'code-collab/v3-diff',
      CodeCollabV3DiffRequestSchema,
      (p) => (isE2eeV3ListDiff(p) ? caps.diffList : caps.diff),
      safeParseCodeCollabV3DiffResponseForRequest
    ),
    diffRead: bind<CodeCollabV3DiffReadRequest, CodeCollabV3DiffReadResponse>(
      'code-collab/v3-diff-read',
      CodeCollabV3DiffReadRequestSchema,
      () => caps.diff,
      safeParseCodeCollabV3DiffReadResponseForRequest
    ),
  };
}

export type E2eeCodeCollabV3Client = ReturnType<typeof createE2eeCodeCollabV3Client>;

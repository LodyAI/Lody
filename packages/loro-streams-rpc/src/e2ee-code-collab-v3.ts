import {
  CODE_COLLAB_V3_E2EE_CAPABILITIES,
  E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES,
  E2eeCodeCollabV3ContextSnapshotSchema,
  e2eeCodeCollabV3RequestEnvelopeBytes,
  e2eeCodeCollabV3ResponseEnvelopeBytes,
  isCodeCollabV3E2eeMethod,
  isE2eeFeatureMethod,
  isE2eeV3ListQuery,
  isE2eeV3ListDiff,
  supportsCodeCollabV3E2eeCapability,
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

export type E2eeCodeCollabV3ContextResolution =
  | { readonly ok: true; readonly context: E2eeCodeCollabV3ContextSnapshot }
  | {
      readonly ok: false;
      readonly reason: 'missing_context' | 'unsupported_capability' | 'save_not_ready';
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

export type E2eeCodeCollabV3MethodSpec<
  TParams extends { hostInstance: string; capabilityGeneration: number },
  TResponse,
> = {
  readonly method: CodeCollabV3E2eeMethod;
  readonly requiredCapability: CodeCollabV3E2eeCapabilityKey;
  readonly parseParams: (raw: unknown) => TParams | null;
  readonly parseResponse: (raw: unknown, params: TParams) => TResponse | null;
  readonly defaultTimeoutMs?: number;
};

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
  const resolveTrustedContext = async (
    machineId: string,
    capability: CodeCollabV3E2eeCapabilityKey
  ): Promise<E2eeCodeCollabV3ContextResolution> => {
    const raw = await deps.getTrustedContext(machineId);
    const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: 'missing_context' };
    }
    const saveExecutionReady =
      capability === CODE_COLLAB_V3_E2EE_CAPABILITIES.save
        ? (await deps.isSaveReady?.(machineId)) === true
        : false;
    if (capability === CODE_COLLAB_V3_E2EE_CAPABILITIES.save && !saveExecutionReady) {
      return { ok: false, reason: 'save_not_ready' };
    }
    if (
      !supportsCodeCollabV3E2eeCapability(parsed.data, capability, {
        saveExecutionReady,
      })
    ) {
      return { ok: false, reason: 'unsupported_capability' };
    }
    return { ok: true, context: parsed.data };
  };

  /** Only absent capability evidence returns null. A failed delivery never permits fallback. */
  const callMethod = async <
    TParams extends { hostInstance: string; capabilityGeneration: number },
    TResponse,
  >(
    machineId: string,
    spec: E2eeCodeCollabV3MethodSpec<TParams, TResponse>,
    params: TParams,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<TResponse | CodeCollabV3ErrorResponse | null> => {
    if (!isCodeCollabV3E2eeMethod(spec.method) || !isE2eeFeatureMethod(spec.method)) {
      return { status: 'error', code: 'invalid_request', retryable: false };
    }
    const resolved = await resolveTrustedContext(
      machineId,
      spec.method === 'code-collab/v3-save'
        ? CODE_COLLAB_V3_E2EE_CAPABILITIES.save
        : spec.requiredCapability
    );
    if (!resolved.ok) {
      return null;
    }

    const parsedParams = spec.parseParams(params);
    if (!parsedParams) {
      return { status: 'error', code: 'invalid_request', retryable: false };
    }

    if (
      parsedParams.hostInstance !== resolved.context.hostInstance ||
      parsedParams.capabilityGeneration !== resolved.context.capabilityGeneration
    ) {
      return {
        status: 'error',
        code: 'context_mismatch',
        hostInstance: resolved.context.hostInstance,
        capabilityGeneration: resolved.context.capabilityGeneration,
        capabilities: resolved.context.capabilities,
      };
    }

    const requestId = options?.requestId ?? (deps.generateRequestId ?? defaultRequestId)();
    if (!REQUEST_ID_RE.test(requestId)) {
      return { status: 'error', code: 'invalid_request', retryable: false };
    }

    const parsedRequest = LocalMachineRpcRequestSchema.safeParse({
      workspaceId: deps.workspaceId,
      machineId,
      method: spec.method,
      params: parsedParams,
      ...(options?.ownerSessionId ? { ownerSessionId: options.ownerSessionId } : {}),
      timeoutMs: options?.timeoutMs ?? spec.defaultTimeoutMs ?? DEFAULT_E2EE_V3_LIST_TIMEOUT_MS,
    });
    if (!parsedRequest.success) {
      return { status: 'error', code: 'invalid_request', retryable: false };
    }

    const featureInputJson = JSON.stringify({ requestId, request: parsedRequest.data });
    const requestEnvelopeBytes = e2eeCodeCollabV3RequestEnvelopeBytes(
      spec.method,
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

      const parsedResponse = spec.parseResponse(parsedEnvelope.data.result, parsedParams);
      if (parsedResponse === null) {
        return { status: 'error', code: 'unavailable', retryable: false };
      }

      const refreshedContext = extractContextMismatchSnapshot(parsedResponse);
      if (refreshedContext) {
        deps.onContextMismatch?.(machineId, refreshedContext);
      }

      return parsedResponse;
    } catch (error) {
      return mapThrownErrorToV3Error(error);
    }
  };

  const query = (
    machineId: string,
    params: CodeCollabV3QueryRequest,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<CodeCollabV3QueryResponse | null> => {
    const isFileQuery =
      typeof params === 'object' &&
      params !== null &&
      (params as { kind?: unknown }).kind === 'file';
    return callMethod(
      machineId,
      {
        method: 'code-collab/v3-query',
        requiredCapability: isFileQuery
          ? CODE_COLLAB_V3_E2EE_CAPABILITIES.files
          : CODE_COLLAB_V3_E2EE_CAPABILITIES.browse,
        parseParams: (raw) => {
          if (!isFileQuery && !isE2eeV3ListQuery(raw)) return null;
          const parsed = CodeCollabV3QueryRequestSchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseResponse: (raw, parsedParams) => {
          const parsed = safeParseCodeCollabV3QueryResponseForRequest(parsedParams, raw);
          return parsed.success ? parsed.data : null;
        },
      },
      params,
      options
    );
  };

  const read = (
    machineId: string,
    params: CodeCollabV3ReadRequest,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<CodeCollabV3ReadResponse | null> =>
    callMethod(
      machineId,
      {
        method: 'code-collab/v3-read',
        requiredCapability: CODE_COLLAB_V3_E2EE_CAPABILITIES.files,
        parseParams: (raw) => {
          const parsed = CodeCollabV3ReadRequestSchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseResponse: (raw, parsedParams) => {
          const parsed = safeParseCodeCollabV3ReadResponseForRequest(parsedParams, raw);
          return parsed.success ? parsed.data : null;
        },
      },
      params,
      options
    );

  const save = (
    machineId: string,
    params: CodeCollabV3SaveRequest,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<CodeCollabV3SaveResponse | null> =>
    callMethod(
      machineId,
      {
        method: 'code-collab/v3-save',
        requiredCapability: CODE_COLLAB_V3_E2EE_CAPABILITIES.save,
        parseParams: (raw) => {
          const parsed = CodeCollabV3SaveRequestSchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseResponse: (raw, parsedParams) => {
          const parsed = safeParseCodeCollabV3SaveResponseForRequest(parsedParams, raw);
          return parsed.success ? parsed.data : null;
        },
      },
      params,
      options
    );

  const diff = (
    machineId: string,
    params: CodeCollabV3DiffRequest,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<CodeCollabV3DiffResponse | null> => {
    const isListOnly = isE2eeV3ListDiff(params);
    return callMethod(
      machineId,
      {
        method: 'code-collab/v3-diff',
        requiredCapability: isListOnly
          ? CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList
          : CODE_COLLAB_V3_E2EE_CAPABILITIES.diff,
        parseParams: (raw) => {
          const parsed = CodeCollabV3DiffRequestSchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseResponse: (raw, parsedParams) => {
          const parsed = safeParseCodeCollabV3DiffResponseForRequest(parsedParams, raw);
          return parsed.success ? parsed.data : null;
        },
      },
      params,
      options
    );
  };

  const diffRead = (
    machineId: string,
    params: CodeCollabV3DiffReadRequest,
    options?: E2eeCodeCollabV3CallOptions
  ): Promise<CodeCollabV3DiffReadResponse | null> =>
    callMethod(
      machineId,
      {
        method: 'code-collab/v3-diff-read',
        requiredCapability: CODE_COLLAB_V3_E2EE_CAPABILITIES.diff,
        parseParams: (raw) => {
          const parsed = CodeCollabV3DiffReadRequestSchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseResponse: (raw, parsedParams) => {
          const parsed = safeParseCodeCollabV3DiffReadResponseForRequest(parsedParams, raw);
          return parsed.success ? parsed.data : null;
        },
      },
      params,
      options
    );

  return {
    resolveTrustedContext,
    callMethod,
    query,
    read,
    save,
    diff,
    diffRead,
  };
}

export type E2eeCodeCollabV3Client = ReturnType<typeof createE2eeCodeCollabV3Client>;

import {
  pluginControlEnvelope,
  type PluginControlEnvelope,
} from '../plugins/plugin-control-approval';
import {
  LOCAL_E2EE_PAIRING_PATH,
  LOCAL_E2EE_RESET_PATH,
  LocalE2eeResetRequestSchema,
  LocalE2eeResetResponseSchema,
  LocalE2eePairingFailureSchema,
  LocalE2eeRecoveryFailureSchema,
  type LocalE2eeResetRequest,
  type LocalE2eeResetResponse,
  LocalE2eePairingRequestV2Schema,
  LocalE2eePrepareReplyV2Schema,
  LocalE2eeActivateResponseSchema,
  type LocalE2eePairingRequestV2,
  type LocalE2eePrepareReplyV2,
  type LocalE2eeActivateResponse,
} from '@lody/shared/e2ee-local-pairing';
import {
  LOCAL_WORKSPACE_BUNDLE_PATH,
  WorkspaceBundleControlRequestSchema,
  type WorkspaceBundleControlRequest,
  type WorkspaceBundleControlResponse,
  LOCAL_SCHEDULE_CONTROL_PATH,
  ScheduleControlRequestSchema,
  type ScheduleControlRequest,
  type ScheduleControlResponse,
  LOCAL_SESSION_INBOX_DELIVER_PATH,
  SessionInboxDeliverRequestSchema,
  type SessionInboxDeliverRequest,
  type SessionInboxDeliverResponse,
} from '@lody/shared';
import {
  AUTOMATION_CONTROL_PATH,
  automationControlRequestSchema,
  type AutomationControlRequest,
  type AutomationControlResponse,
} from '@lody/shared/automations';
import {
  LOCAL_MACHINE_RPC_PATH,
  LOCAL_MACHINE_RPC_PROXY_PATH,
  LocalMachineRpcResponseSchema,
  LocalProjectControlRequestSchema,
  LocalProjectControlResponseSchema,
  LocalSessionControlResponseSchema,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  isCodeCollabV3Method,
  safeParseLocalMachineRpcProxyRequest,
  safeParseLocalMachineRpcRequest,
  safeParseLocalProjectControlRequest,
  safeParseLocalSessionControlRequest,
  type LocalMachineRpcProxyRequestValidated,
  type LocalMachineRpcRequestValidated,
  type LocalMachineRpcResponse,
  type LocalProjectControlRequestValidated,
  type LocalProjectControlResponse,
  type LocalSessionControlRequestValidated,
  type LocalSessionControlResponse,
  type MachineId,
  type SessionChatAck,
  type SessionCreateAck,
} from '@lody/shared';
import { LOCAL_PROJECT_CONTROL_PATH } from '@lody/shared/node/local-project-control';
import { LOCAL_SESSION_CONTROL_PATH } from '@lody/shared/node/local-ipc';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';

// Derive the accepted project-control tags from the canonical discriminated
// union so this list can never drift from the schema it mirrors.
const PROJECT_CONTROL_TYPES: ReadonlyArray<LocalProjectControlRequestValidated['type']> =
  LocalProjectControlRequestSchema.options.map((option) => option.shape.type.value);

export interface LocalSessionControlConfig {
  approvePluginAction?: (request: object, signal?: AbortSignal) => Promise<boolean>;
  dispatchPlugin?: (message: PluginControlEnvelope) => Promise<Record<string, unknown>>;
  dispatchAutomation?: (message: AutomationControlRequest) => Promise<AutomationControlResponse>;
  dispatchSessionInboxDeliver?: (
    message: SessionInboxDeliverRequest
  ) => Promise<SessionInboxDeliverResponse>;
  dispatchE2eeReset?: (message: LocalE2eeResetRequest) => Promise<LocalE2eeResetResponse>;
  dispatchE2eePairing?: (
    message: LocalE2eePairingRequestV2
  ) => Promise<LocalE2eePrepareReplyV2 | LocalE2eeActivateResponse>;
  dispatchSchedule?: (message: ScheduleControlRequest) => Promise<ScheduleControlResponse>;
  dispatchWorkspaceBundle?: (
    message: WorkspaceBundleControlRequest
  ) => Promise<WorkspaceBundleControlResponse>;
  machineId: MachineId;
  logger: Logger;
  dispatchSession: (
    message: LocalSessionControlRequestValidated,
    options?: LocalSessionControlDispatchOptions
  ) => Promise<LocalSessionControlResponse[]>;
  dispatchProject: (
    message: LocalProjectControlRequestValidated
  ) => Promise<LocalProjectControlResponse>;
  dispatchMachineRpc?: (
    message: LocalMachineRpcRequestValidated,
    signal?: AbortSignal
  ) => Promise<LocalMachineRpcResponse>;
  dispatchMachineRpcProxy?: (
    message: LocalMachineRpcProxyRequestValidated,
    signal?: AbortSignal
  ) => Promise<LocalMachineRpcResponse>;
}

export type LocalSessionControlDispatchOptions = {
  onResponse?: (response: LocalSessionControlResponse) => void;
};

export type LocalControlHandlerResponse = {
  status: number;
  payload: Record<string, unknown>;
};

function handlerResponse(
  status: number,
  payload: Record<string, unknown>
): LocalControlHandlerResponse {
  return { status, payload };
}

function isKnownProjectControlType(
  type: string
): type is LocalProjectControlRequestValidated['type'] {
  return PROJECT_CONTROL_TYPES.includes(type as LocalProjectControlRequestValidated['type']);
}

function inferProjectControlType(raw: string): LocalProjectControlRequestValidated['type'] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'local-project/add';
    }
    const type = (parsed as { type?: unknown }).type;
    if (typeof type === 'string' && isKnownProjectControlType(type)) {
      return type;
    }
  } catch {
    // ignore invalid JSON payload
  }
  return 'local-project/add';
}

function buildImmediateResponses(
  message: LocalSessionControlRequestValidated
): LocalSessionControlResponse[] {
  if (message.type === 'session/create') {
    const ack: SessionCreateAck = {
      type: 'session/create_ack',
      sessionId: message.sessionId,
    };
    return [ack];
  }

  if (message.type === 'session/chat') {
    const ack: SessionChatAck = {
      type: 'session/chat_ack',
      sessionId: message.sessionId,
      userTurnId: message.userTurnId,
    };
    return [ack];
  }

  return [];
}

async function handleSessionControlRequest(
  config: LocalSessionControlConfig,
  raw: string,
  requestId: number,
  options: LocalSessionControlDispatchOptions = {}
): Promise<LocalControlHandlerResponse> {
  const parsed = safeParseLocalSessionControlRequest(raw);
  if (!parsed.success) {
    config.logger.debug(
      `[local-control:${requestId}] session request parse failed: ${parsed.error.issues.length} issue(s)`
    );
    return handlerResponse(400, {
      ok: false,
      error: 'invalid_request',
      details: parsed.error.flatten(),
    });
  }

  const message = parsed.data;
  // The parse step has no record of its own: a request that gets past it is
  // described by the completion record below, and one that does not is reported
  // by the parse-failure, machine-mismatch or dispatch-failure branches.
  const startedAtMs = Date.now();
  if (message.machineId !== config.machineId) {
    config.logger.debug(
      `[local-control:${requestId}] session machine mismatch: expected=${config.machineId} actual=${message.machineId}`
    );
    return handlerResponse(403, { ok: false, error: 'machine_mismatch' });
  }

  try {
    const immediateResponses = buildImmediateResponses(message);
    for (const response of immediateResponses) {
      options.onResponse?.(response);
    }
    const dispatchResponses = await config.dispatchSession(message, options);
    const responses = [...immediateResponses, ...dispatchResponses];
    const validated = responses.every(
      (item) => LocalSessionControlResponseSchema.safeParse(item).success
    );

    if (!validated) {
      config.logger.error('Local session control produced invalid response payload');
      return handlerResponse(500, { ok: false, error: 'invalid_response' });
    }

    config.logger.debug(
      `[local-control:${requestId}] session request completed: type=${message.type} workspaceId=${'workspaceId' in message ? message.workspaceId : '-'} responses=${responses.length} duration=${Date.now() - startedAtMs}ms`
    );
    return handlerResponse(200, { ok: true, responses });
  } catch (error) {
    const errorMessage = formatErrorMessage(error);
    config.logger.debug(`Local session control dispatch failed: ${errorMessage}`);
    return handlerResponse(500, { ok: false, error: errorMessage });
  }
}

async function handleProjectControlRequest(
  config: LocalSessionControlConfig,
  raw: string,
  requestId: number
): Promise<LocalControlHandlerResponse> {
  const parsed = safeParseLocalProjectControlRequest(raw);
  if (!parsed.success) {
    const inferredType = inferProjectControlType(raw);
    config.logger.debug(
      `[local-control:${requestId}] project request parse failed: type=${inferredType} issues=${parsed.error.issues.length}`
    );
    const invalidResponse: LocalProjectControlResponse = {
      ok: false,
      type: inferredType,
      error: 'invalid_request',
      message: `Invalid project control request: ${parsed.error.issues.length} issue(s)`,
      data: { details: parsed.error.flatten() },
    };
    return handlerResponse(400, invalidResponse as unknown as Record<string, unknown>);
  }

  const message = parsed.data;
  config.logger.debug(`[local-control:${requestId}] project request parsed: type=${message.type}`);
  if (message.machineId !== config.machineId) {
    config.logger.debug(
      `[local-control:${requestId}] project machine mismatch: expected=${config.machineId} actual=${message.machineId}`
    );
    const mismatchResponse: LocalProjectControlResponse = {
      ok: false,
      type: message.type,
      error: 'machine_mismatch',
      message: `Machine mismatch: expected ${config.machineId}`,
    };
    return handlerResponse(403, mismatchResponse);
  }

  try {
    const response = await config.dispatchProject(message);
    const validated = LocalProjectControlResponseSchema.safeParse(response).success;
    if (!validated) {
      config.logger.error('Local project control produced invalid response payload');
      const invalidResponse: LocalProjectControlResponse = {
        ok: false,
        type: message.type,
        error: 'invalid_response',
        message: 'Invalid project control response payload',
      };
      return handlerResponse(500, invalidResponse);
    }

    if (response.ok) {
      config.logger.debug(
        `[local-control:${requestId}] project request completed: type=${response.type} ok=true`
      );
    } else {
      config.logger.debug(
        `[local-control:${requestId}] project request completed: type=${response.type} ok=false error=${response.error}`
      );
    }
    return handlerResponse(200, response as unknown as Record<string, unknown>);
  } catch (error) {
    const failureMessage = formatErrorMessage(error);
    config.logger.debug(`Local project control dispatch failed: ${failureMessage}`);
    const failureResponse: LocalProjectControlResponse = {
      ok: false,
      type: message.type,
      error: 'execution_failed',
      message: failureMessage,
    };
    return handlerResponse(500, failureResponse);
  }
}

async function handleMachineRpcRequest(
  config: LocalSessionControlConfig,
  raw: string,
  requestId: number,
  signal?: AbortSignal
): Promise<LocalControlHandlerResponse> {
  const parsed = safeParseLocalMachineRpcRequest(raw);
  if (!parsed.success) {
    config.logger.debug(
      `[local-control:${requestId}] machine rpc parse failed: ${parsed.error.issues.length} issue(s)`
    );
    return handlerResponse(400, {
      ok: false,
      error: 'invalid_request',
      details: parsed.error.flatten(),
    });
  }

  const message = parsed.data;
  config.logger.debug(
    `[local-control:${requestId}] machine rpc parsed: method=${message.method} workspaceId=${message.workspaceId}`
  );
  if (message.machineId !== config.machineId) {
    config.logger.debug(
      `[local-control:${requestId}] machine rpc machine mismatch: expected=${config.machineId} actual=${message.machineId}`
    );
    return handlerResponse(403, { ok: false, error: 'machine_mismatch' });
  }
  if (
    isCodeCollabV3Method(message.method) &&
    Buffer.byteLength(raw) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
  )
    return handlerResponse(413, { ok: false, error: 'too_large' });
  if (
    isCodeCollabV3Method(message.method) &&
    (message.method === 'code-collab/v3-save' ||
      process.env.LODY_CODE_COLLAB_V3_STREAMS_READ !== '1')
  ) {
    return handlerResponse(501, {
      ok: false,
      code: 'method_unavailable',
      error: 'method_unavailable',
    });
  }
  if (!config.dispatchMachineRpc) {
    return handlerResponse(501, { ok: false, error: 'method_unavailable' });
  }

  try {
    if (message.method === 'plugin/control' && message.params.action !== 'inspect') {
      if (!(await config.approvePluginAction?.(message, signal)) || signal?.aborted)
        return handlerResponse(403, { ok: false, error: 'plugin_approval_required' });
    }
    const response = await config.dispatchMachineRpc(message, signal);
    if (
      isCodeCollabV3Method(message.method) &&
      Buffer.byteLength(JSON.stringify(response)) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
    )
      return handlerResponse(200, { ok: true, result: { status: 'error', code: 'too_large' } });
    const validated = LocalMachineRpcResponseSchema.safeParse(response).success;
    if (!validated) {
      config.logger.error('Local machine RPC produced invalid response payload');
      return handlerResponse(500, { ok: false, error: 'invalid_response' });
    }
    return handlerResponse(200, response as unknown as Record<string, unknown>);
  } catch (error) {
    const failureMessage = formatErrorMessage(error);
    config.logger.debug(`Local machine RPC dispatch failed: ${failureMessage}`);
    return handlerResponse(500, { ok: false, error: failureMessage });
  }
}

async function handleMachineRpcProxyRequest(
  config: LocalSessionControlConfig,
  rawBody: string,
  requestId: number,
  signal?: AbortSignal
): Promise<LocalControlHandlerResponse> {
  const parsed = safeParseLocalMachineRpcProxyRequest(rawBody);
  if (!parsed.success) {
    config.logger.debug(`[local-control:${requestId}] machine rpc proxy rejected: invalid_request`);
    return handlerResponse(400, { ok: false, error: 'invalid_request' });
  }
  const message = parsed.data;
  if (message.requesterMachineId !== config.machineId) {
    config.logger.debug(
      `[local-control:${requestId}] machine rpc proxy requester mismatch: expected=${config.machineId} actual=${message.requesterMachineId}`
    );
    return handlerResponse(200, {
      ok: false,
      code: 'daemon_identity_mismatch',
      error: 'Daemon identity mismatch',
    });
  }
  if (isCodeCollabV3Method(message.request.method)) {
    return handlerResponse(501, {
      ok: false,
      code: 'method_unavailable',
      error: 'method_unavailable',
    });
  }
  if (!config.dispatchMachineRpcProxy) {
    return handlerResponse(501, { ok: false, error: 'method_unavailable' });
  }
  try {
    const response = await config.dispatchMachineRpcProxy(message, signal);
    const validated = LocalMachineRpcResponseSchema.safeParse(response).success;
    if (!validated) {
      config.logger.error('Local machine RPC proxy produced invalid response payload');
      return handlerResponse(500, { ok: false, error: 'invalid_response' });
    }
    return handlerResponse(200, response as unknown as Record<string, unknown>);
  } catch (error) {
    const failureMessage = formatErrorMessage(error);
    config.logger.debug(`Local machine RPC proxy dispatch failed: ${failureMessage}`);
    return handlerResponse(500, { ok: false, error: failureMessage });
  }
}

/**
 * A control route whose request names this machine: invalid JSON or schema is 400,
 * another machine 403, an absent dispatcher 501 and a thrown dispatcher 500.
 */
async function handleMachineScopedControl<T extends { machineId: string }>(
  machineId: MachineId,
  rawBody: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  dispatch: ((message: T) => Promise<Record<string, unknown>>) | undefined,
  errors: { unsupported: string; failed: string }
): Promise<LocalControlHandlerResponse> {
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody);
  } catch {
    return handlerResponse(400, { ok: false, error: 'invalid_request' });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return handlerResponse(400, { ok: false, error: 'invalid_request' });
  if (parsed.data.machineId !== machineId)
    return handlerResponse(403, { ok: false, error: 'machine_mismatch' });
  if (!dispatch) return handlerResponse(501, { ok: false, error: errors.unsupported });
  try {
    return handlerResponse(200, await dispatch(parsed.data));
  } catch {
    return handlerResponse(500, { ok: false, error: errors.failed });
  }
}

export class LocalControlHandler {
  constructor(private readonly config: LocalSessionControlConfig) {}

  handle(request: {
    path: string;
    rawBody: string;
    requestId: number;
    onSessionResponse?: (response: LocalSessionControlResponse) => void;
    signal?: AbortSignal;
  }): Promise<LocalControlHandlerResponse> {
    if (request.path === '/plugin/control')
      return (async () => {
        if (!this.config.dispatchPlugin)
          return handlerResponse(503, { ok: false, error: 'plugin_host_unavailable' });
        try {
          const parsed = pluginControlEnvelope.safeParse(JSON.parse(request.rawBody));
          if (!parsed.success) return handlerResponse(400, { ok: false, error: 'invalid_request' });
          const body = parsed.data;
          if (
            body.command.action !== 'logs' &&
            body.command.action !== 'inspect' &&
            (!(await this.config.approvePluginAction?.(
              { machineId: this.config.machineId, ...body },
              request.signal
            )) ||
              request.signal?.aborted)
          )
            return handlerResponse(403, { ok: false, error: 'plugin_approval_required' });
          return handlerResponse(200, {
            ok: true,
            ...(await this.config.dispatchPlugin(body)),
          });
        } catch {
          return handlerResponse(400, { ok: false, error: 'plugin_control_failed' });
        }
      })();
    if (request.path === AUTOMATION_CONTROL_PATH) {
      return (async () => {
        let raw: unknown;
        try {
          raw = JSON.parse(request.rawBody);
        } catch {
          return handlerResponse(400, { ok: false, error: 'invalid_request' });
        }
        const parsed = automationControlRequestSchema.safeParse(raw);
        if (!parsed.success) return handlerResponse(400, { ok: false, error: 'invalid_request' });
        if (parsed.data.machineId !== this.config.machineId)
          return handlerResponse(403, { ok: false, error: 'machine_mismatch' });
        if (!this.config.dispatchAutomation)
          return handlerResponse(501, { ok: false, error: 'automations_unsupported' });
        try {
          return handlerResponse(200, await this.config.dispatchAutomation(parsed.data));
        } catch {
          return handlerResponse(500, { ok: false, error: 'automation_control_failed' });
        }
      })();
    }
    if (request.path === LOCAL_E2EE_RESET_PATH) {
      return (async () => {
        const parsed = LocalE2eeResetRequestSchema.safeParse(
          (() => {
            try {
              return JSON.parse(request.rawBody);
            } catch {
              return null;
            }
          })()
        );
        if (!parsed.success)
          return handlerResponse(400, { ok: false, error: 'e2ee_invalid_input' });
        if (parsed.data.machineId !== this.config.machineId)
          return handlerResponse(403, { ok: false, error: 'e2ee_machine_mismatch' });
        if (!this.config.dispatchE2eeReset)
          return handlerResponse(501, { ok: false, error: 'e2ee_reset_unavailable' });
        try {
          const result = LocalE2eeResetResponseSchema.parse(
            await this.config.dispatchE2eeReset(parsed.data)
          );
          return handlerResponse(200, result);
        } catch {
          return handlerResponse(503, { ok: false, error: 'e2ee_reset_unavailable' });
        }
      })();
    }
    if (request.path === LOCAL_E2EE_PAIRING_PATH) {
      return (async () => {
        let raw: unknown;
        try {
          raw = JSON.parse(request.rawBody);
        } catch {
          return handlerResponse(400, { ok: false, error: 'e2ee_invalid_input' });
        }
        const parsed = LocalE2eePairingRequestV2Schema.safeParse(raw);
        if (!parsed.success)
          return handlerResponse(400, { ok: false, error: 'e2ee_invalid_input' });
        if (parsed.data.machineId !== this.config.machineId)
          return handlerResponse(403, { ok: false, error: 'e2ee_machine_mismatch' });
        if (!this.config.dispatchE2eePairing)
          return handlerResponse(501, { ok: false, error: 'e2ee_pairing_unavailable' });
        try {
          const response = await this.config.dispatchE2eePairing(parsed.data);
          const valid =
            parsed.data.type === 'prepare'
              ? LocalE2eePrepareReplyV2Schema.safeParse(response)
              : LocalE2eeActivateResponseSchema.safeParse(response);
          if (!valid.success)
            return handlerResponse(500, { ok: false, error: 'e2ee_invalid_response' });
          return handlerResponse(200, valid.data);
        } catch (error) {
          const code =
            error && typeof error === 'object' && 'code' in error ? error.code : undefined;
          const recovery = LocalE2eeRecoveryFailureSchema.safeParse({
            ok: false,
            error: `e2ee_${code}`,
          });
          if (recovery.success) return handlerResponse(503, recovery.data);
          // Fixed pairing refusals are thrown as their exact code; nothing else crosses IPC.
          const refusal = LocalE2eePairingFailureSchema.safeParse({
            ok: false,
            error: error instanceof Error ? error.message : undefined,
          });
          return handlerResponse(
            503,
            refusal.success ? refusal.data : { ok: false, error: 'e2ee_pairing_unavailable' }
          );
        }
      })();
    }
    if (request.path === LOCAL_WORKSPACE_BUNDLE_PATH)
      return handleMachineScopedControl(
        this.config.machineId,
        request.rawBody,
        WorkspaceBundleControlRequestSchema,
        this.config.dispatchWorkspaceBundle,
        { unsupported: 'workspace_bundle_unsupported', failed: 'workspace_bundle_failed' }
      );
    if (request.path === LOCAL_SCHEDULE_CONTROL_PATH)
      return handleMachineScopedControl(
        this.config.machineId,
        request.rawBody,
        ScheduleControlRequestSchema,
        this.config.dispatchSchedule,
        { unsupported: 'schedules_unsupported', failed: 'schedule_control_failed' }
      );
    if (request.path === LOCAL_SESSION_INBOX_DELIVER_PATH) {
      return (async () => {
        let raw: unknown;
        try {
          raw = JSON.parse(request.rawBody);
        } catch {
          return handlerResponse(400, { status: 'retry', reason: 'invalid_json' });
        }
        const parsed = SessionInboxDeliverRequestSchema.safeParse(raw);
        if (!parsed.success) {
          return handlerResponse(400, { status: 'retry', reason: 'invalid_request' });
        }
        if (!this.config.dispatchSessionInboxDeliver) {
          return handlerResponse(501, { status: 'retry', reason: 'session_inbox_unsupported' });
        }
        try {
          return handlerResponse(200, await this.config.dispatchSessionInboxDeliver(parsed.data));
        } catch (error) {
          this.config.logger.debug(
            `Local session inbox deliver failed: ${formatErrorMessage(error)}`
          );
          return handlerResponse(500, { status: 'retry', reason: 'session_inbox_deliver_failed' });
        }
      })();
    }
    if (request.path === LOCAL_SESSION_CONTROL_PATH) {
      return handleSessionControlRequest(this.config, request.rawBody, request.requestId, {
        onResponse: request.onSessionResponse,
      });
    }
    if (request.path === LOCAL_MACHINE_RPC_PATH) {
      return handleMachineRpcRequest(
        this.config,
        request.rawBody,
        request.requestId,
        request.signal
      );
    }
    if (request.path === LOCAL_MACHINE_RPC_PROXY_PATH) {
      return handleMachineRpcProxyRequest(
        this.config,
        request.rawBody,
        request.requestId,
        request.signal
      );
    }
    if (request.path === LOCAL_PROJECT_CONTROL_PATH) {
      return handleProjectControlRequest(this.config, request.rawBody, request.requestId);
    }
    return Promise.resolve(handlerResponse(404, { ok: false, error: 'not_found' }));
  }
}

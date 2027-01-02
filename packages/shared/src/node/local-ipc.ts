import {
  LOCAL_E2EE_PAIRING_PATH,
  LOCAL_E2EE_RESET_PATH,
  LocalE2eeResetResponseSchema,
  LocalE2eePairingFailureSchema,
  type LocalE2eeResetRequest,
  type LocalE2eeResetResponse,
  LocalE2eePrepareReplyV2Schema,
  LocalE2eeActivateResponseSchema,
  type LocalE2eePrepareRequestV2,
  type LocalE2eeActivateRequestV2,
  type LocalE2eePrepareReplyV2,
  type LocalE2eeActivateResponse,
} from '../e2ee-local-pairing';
import {
  LOCAL_SCHEDULE_CONTROL_PATH,
  ScheduleControlResponseSchema,
  type ScheduleControlRequest,
  type ScheduleControlResponse,
} from '../schedule-control';
import {
  LOCAL_WORKSPACE_BUNDLE_PATH,
  WorkspaceBundleControlResponseSchema,
  type WorkspaceBundleControlRequest,
  type WorkspaceBundleControlResponse,
} from '../workspace-bundle-control';
import {
  LOCAL_WORKSPACE_CONTROL_PATH,
  LocalWorkspaceControlResponseSchema,
  type LocalWorkspaceControlRequest,
  type LocalWorkspaceControlResponse,
} from '../local-workspaces';
import {
  LOCAL_SESSION_INBOX_DELIVER_PATH,
  SessionInboxDeliverResponseSchema,
  type SessionInboxDeliverRequest,
  type SessionInboxDeliverResponse,
} from '../session-inbox-deliver';
import crypto from 'node:crypto';
import {
  AUTOMATION_CONTROL_PATH,
  automationControlResponseSchema,
  type AutomationControlRequest,
  type AutomationControlResponse,
} from '../automations/control';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import type { CliRuntimeState } from '../electron-ipc';
import { CliRuntimeStateSchema } from '../electron-ipc';
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  LOCAL_MACHINE_RPC_PATH,
  LOCAL_MACHINE_RPC_PROXY_PATH,
  LocalMachineRpcResponseSchema,
  isCodeCollabV3Method,
  type LocalMachineRpcProxyRequest,
  type LocalMachineRpcRequest,
  type LocalMachineRpcResponse,
} from '../local-machine-rpc';
import type {
  LocalProjectControlRequest,
  LocalProjectControlResponse,
  LocalSessionControlRequest,
  LocalSessionControlResponse,
} from '../message';
import {
  LocalProjectControlResponseSchema,
  LocalSessionControlResponseSchema,
} from '../message-schemas';
import { LOCAL_PROJECT_CONTROL_PATH } from './local-project-control';
import {
  getInstallationProfile,
  getLodyDataDir,
  getLocalDaemonRunDir,
  ensureLocalDaemonRunDir,
} from './installation-profile';
export { getLocalDaemonRunDir, ensureLocalDaemonRunDir } from './installation-profile';
import { resolveUnixSocketPath } from './local-socket-paths';
import type { PlatformKind } from '../platform-kind';

import { LOCAL_IPC_TOKEN_HEADER, makeWindowsLocalPipePath } from './local-ipc-auth';
import {
  LocalDaemonRunFileSchema,
  tryReadLocalDaemonRunFile,
  type LocalDaemonRunFile,
} from './local-daemon-run-file';
export { LocalDaemonRunFileSchema, tryReadLocalDaemonRunFile, type LocalDaemonRunFile };

export const LOCAL_CONTROL_HEADER = 'x-lody-local-control';
export const LOCAL_SESSION_CONTROL_PATH = '/session-control';
export const LOCAL_SESSION_CONTROL_STREAM_MEDIA_TYPE = 'application/x-ndjson';
export const LOCAL_PROBE_HEALTH_PATH = '/healthz';
export const LOCAL_PROBE_STATE_PATH = '/state';

const DEFAULT_LOCAL_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 2_000;
// Mirrors the server-side MAX_REQUEST_BODY_BYTES (apps/cli local-session-control):
// the client must not buffer an unbounded response either. Exported for tests.
export const LOCAL_IPC_MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const LOCAL_CONTROL_SOCKET_SUFFIX = 'control';
const LOCAL_PROBE_SOCKET_SUFFIX = 'probe';
const LOCAL_LORO_DATA_PLANE_SOCKET_SUFFIX = 'loro-data-plane';

function getSocketBasename(suffix: string, platform?: PlatformKind): string {
  return `${getInstallationProfile(platform).namespace}-${suffix}`;
}

type HttpResponseLike = {
  ok: boolean;
  status: number;
};

// Not `.strict()`: the probe is consumed across CLI/daemon version boundaries
// (e.g. a newer client probing an older daemon during a rolling upgrade). A
// daemon that adds a forward-compatible health field must still validate, so we
// only require the fields we read and allow unknown extras.
const LocalProbeHealthResponseSchema = z.object({
  ok: z.literal(true),
  machineId: z.string().min(1),
  pid: z.number().int().positive(),
  cliVersion: z.string().min(1),
  homeDir: z.string().min(1),
});

export type LocalProbeHealthResponse = z.infer<typeof LocalProbeHealthResponseSchema>;

// Not `.strict()`: matches the original (pre-abstraction) non-strict envelope
// schemas in command-runtime/mcp, so a daemon adding a forward-compatible
// top-level field to a control response keeps validating across versions.
const LocalControlHttpResponseSchema = z.object({
  ok: z.boolean().optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  details: z.unknown().optional(),
  responses: z.array(z.unknown()).optional(),
});

const LocalSessionControlStreamFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('response'), response: z.unknown() }).strict(),
  z.object({ kind: z.literal('complete') }).strict(),
  z
    .object({
      kind: z.literal('error'),
      error: z.string().min(1),
      status: z.number().int().optional(),
      details: z.unknown().optional(),
    })
    .strict(),
]);

type LocalControlHttpResponse = z.infer<typeof LocalControlHttpResponseSchema>;

export class IpcConnectError extends Data.TaggedError('IpcConnectError')<{
  message: string;
  /** True only when the HTTP socket never established a connection. */
  beforeConnect?: boolean;
  cause?: unknown;
}> {}

export class IpcTimeoutError extends Data.TaggedError('IpcTimeoutError')<{
  message: string;
  timeoutMs: number;
  cause?: unknown;
}> {}

export class IpcProtocolError extends Data.TaggedError('IpcProtocolError')<{
  message: string;
  status?: number;
  errorCode?: string;
  responseBody?: unknown;
  cause?: unknown;
}> {}

export type IpcError = IpcConnectError | IpcTimeoutError | IpcProtocolError;

export class LocalDaemonRunFileMissingError extends Data.TaggedError(
  'LocalDaemonRunFileMissingError'
)<{
  path: string;
}> {}

export class LocalDaemonRunFileCorruptError extends Data.TaggedError(
  'LocalDaemonRunFileCorruptError'
)<{
  path: string;
  cause?: unknown;
}> {}

export class LocalDaemonRunFilePermissionError extends Data.TaggedError(
  'LocalDaemonRunFilePermissionError'
)<{
  path: string;
  cause?: unknown;
}> {}

export type LocalDaemonRunFileError =
  | LocalDaemonRunFileMissingError
  | LocalDaemonRunFileCorruptError
  | LocalDaemonRunFilePermissionError;

export type LocalIpcRequestOptions = {
  timeoutMs?: number;
};

export type LocalSessionControlRequestOptions = LocalIpcRequestOptions & {
  /** Receives validated control messages as the daemon produces them. */
  onResponse?: (response: LocalSessionControlResponse) => void;
};

export type LocalProbeClientService = {
  health: (options?: LocalIpcRequestOptions) => Effect.Effect<LocalProbeHealthResponse, IpcError>;
  state: (options?: LocalIpcRequestOptions) => Effect.Effect<CliRuntimeState, IpcError>;
};

export type LocalControlClientService = {
  automationControl: (
    message: AutomationControlRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<AutomationControlResponse, IpcError>;
  sessionInboxDeliver: (
    message: SessionInboxDeliverRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<SessionInboxDeliverResponse, IpcError>;
  e2eeReset: (
    message: LocalE2eeResetRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalE2eeResetResponse, IpcError>;
  e2eePrepare: (
    message: LocalE2eePrepareRequestV2,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalE2eePrepareReplyV2, IpcError>;
  e2eeActivate: (
    message: LocalE2eeActivateRequestV2,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalE2eeActivateResponse, IpcError>;
  scheduleControl: (
    message: ScheduleControlRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<ScheduleControlResponse, IpcError>;
  workspaceBundleControl: (
    message: WorkspaceBundleControlRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<WorkspaceBundleControlResponse, IpcError>;
  localWorkspaceControl: (
    message: LocalWorkspaceControlRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalWorkspaceControlResponse, IpcError>;
  sessionControl: (
    message: LocalSessionControlRequest,
    options?: LocalSessionControlRequestOptions
  ) => Effect.Effect<LocalSessionControlResponse[], IpcError>;
  projectControl: (
    message: LocalProjectControlRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalProjectControlResponse, IpcError>;
  machineRpc: (
    message: LocalMachineRpcRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalMachineRpcResponse, IpcError>;
  machineRpcProxy: (
    message: LocalMachineRpcProxyRequest,
    options?: LocalIpcRequestOptions
  ) => Effect.Effect<LocalMachineRpcResponse, IpcError>;
};

export type LocalProbeClientSocketOptions = {
  token?: string;
  socketPath?: string;
  runFilePath?: string;
};

export type LocalControlClientSocketOptions = {
  token?: string;
  socketPath?: string;
  runFilePath?: string;
};

export type LocalProbeClientAutoOptions = LocalProbeClientSocketOptions;

export type LocalControlClientAutoOptions = LocalControlClientSocketOptions;

/**
 * Build the per-user local daemon socket path for a channel basename: a named
 * pipe on Windows, otherwise `<run dir>/<basename>.sock` when it fits within
 * the 103-byte `sun_path` limit, falling back to `<run dir>/<shortFilename>`
 * and then a deterministic, user-private (`0700`) short directory matching
 * Rust `lody_entry::resolve_private_short_socket_dir` (never a world-writable
 * shared `/tmp`, S1). Throws `local_ipc_socket_path_too_long` if no safe
 * private path fits.
 */
export function getLocalDaemonSocketPath(
  basename: string,
  platform?: PlatformKind,
  pipeSuffix?: string,
  shortFilename?: string
): string {
  if (process.platform === 'win32') {
    if (pipeSuffix) return makeWindowsLocalPipePath(basename, pipeSuffix);
    // Legacy terminal endpoint has a separate protocol and CJS client.
    const user = os.userInfo();
    const suffix = crypto
      .createHash('sha256')
      .update(`${user.uid}:${user.username}:${os.homedir()}`)
      .digest('hex')
      .slice(0, 16);
    return `\\\\.\\pipe\\${basename}-${suffix}`;
  }

  return resolveUnixSocketPath(
    getLodyDataDir(platform),
    `${basename}.sock`,
    shortFilename ?? `${basename}.sock`
  );
}

export function getLocalControlSocketPath(platform?: PlatformKind, pipeSuffix?: string): string {
  if (process.platform === 'win32' && !pipeSuffix)
    return readLocalDaemonRunFile(getLocalDaemonRunFilePath(platform)).controlSocketPath;
  return getLocalDaemonSocketPath(
    getSocketBasename(LOCAL_CONTROL_SOCKET_SUFFIX, platform),
    platform,
    pipeSuffix,
    'c.sock'
  );
}

export function getLocalProbeSocketPath(platform?: PlatformKind, pipeSuffix?: string): string {
  if (process.platform === 'win32' && !pipeSuffix)
    return readLocalDaemonRunFile(getLocalDaemonRunFilePath(platform)).socketPath;
  return getLocalDaemonSocketPath(
    getSocketBasename(LOCAL_PROBE_SOCKET_SUFFIX, platform),
    platform,
    pipeSuffix,
    'p.sock'
  );
}

export function getLocalLoroDataPlaneSocketPath(
  platform?: PlatformKind,
  pipeSuffix?: string
): string {
  if (process.platform === 'win32' && !pipeSuffix) {
    const endpoint = readLocalDaemonRunFile(
      getLocalDaemonRunFilePath(platform)
    ).dataPlaneSocketPath;
    if (!endpoint) throw new Error('local_data_plane_endpoint_missing');
    return endpoint;
  }
  return getLocalDaemonSocketPath(
    getSocketBasename(LOCAL_LORO_DATA_PLANE_SOCKET_SUFFIX, platform),
    platform,
    pipeSuffix,
    'dp.sock'
  );
}

export function getLocalDaemonRunFilePath(platform?: PlatformKind): string {
  return path.join(getLocalDaemonRunDir(platform), 'daemon.json');
}

export function getLocalDaemonLockFilePath(platform?: PlatformKind): string {
  return path.join(getLocalDaemonRunDir(platform), 'daemon.lock');
}

function mapRunFileReadError(filePath: string, error: unknown): LocalDaemonRunFileError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') {
    return new LocalDaemonRunFileMissingError({ path: filePath });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new LocalDaemonRunFilePermissionError({ path: filePath, cause: error });
  }
  return new LocalDaemonRunFileCorruptError({ path: filePath, cause: error });
}

export function readLocalDaemonRunFile(
  runFilePath: string = getLocalDaemonRunFilePath()
): LocalDaemonRunFile {
  let raw: string;
  try {
    raw = fs.readFileSync(runFilePath, 'utf8');
  } catch (error) {
    throw mapRunFileReadError(runFilePath, error);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    throw new LocalDaemonRunFileCorruptError({ path: runFilePath, cause: error });
  }

  const parsed = LocalDaemonRunFileSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new LocalDaemonRunFileCorruptError({ path: runFilePath, cause: parsed.error });
  }
  return parsed.data;
}

export function writeLocalDaemonRunFile(
  runFile: LocalDaemonRunFile,
  runFilePath: string = getLocalDaemonRunFilePath()
): void {
  const parsed = LocalDaemonRunFileSchema.parse(runFile);
  ensureLocalDaemonRunDir(path.dirname(runFilePath));
  const tempPath = `${runFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(tempPath, 0o600);
  }
  fs.renameSync(tempPath, runFilePath);
  if (process.platform !== 'win32') {
    fs.chmodSync(runFilePath, 0o600);
  }
}

export function removeLocalDaemonRunFile(runFilePath: string = getLocalDaemonRunFilePath()): void {
  try {
    fs.unlinkSync(runFilePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      error.message.toLowerCase().includes('aborted'))
  );
}

function isIpcError(error: unknown): error is IpcError {
  return (
    !!error &&
    typeof error === 'object' &&
    '_tag' in error &&
    (error._tag === 'IpcConnectError' ||
      error._tag === 'IpcTimeoutError' ||
      error._tag === 'IpcProtocolError')
  );
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mapRequestError(error: unknown, timeoutMs: number, beforeConnect = false): IpcError {
  if (isIpcError(error)) {
    return error;
  }
  if (isAbortLikeError(error)) {
    return new IpcTimeoutError({
      message: `Local IPC request timed out after ${timeoutMs}ms`,
      timeoutMs,
      cause: error,
    });
  }
  return new IpcConnectError({
    message: formatUnknownError(error),
    cause: error,
    beforeConnect,
  });
}

function requestJsonOverSocket(
  socketPath: string,
  requestPath: string,
  init: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
  },
  timeoutMs: number,
  maxResponseBodyBytes = LOCAL_IPC_MAX_RESPONSE_BODY_BYTES
): Effect.Effect<{ response: HttpResponseLike; payload: unknown }, IpcError> {
  // A status deadline interrupts its own GET, including a pending connection.
  // A caller giving up on a control request must not cancel a dispatched write.
  const stateProbe = init.method === 'GET' && requestPath === LOCAL_PROBE_STATE_PATH;
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<{ response: HttpResponseLike; payload: unknown }>((resolve, reject) => {
        let settled = false;
        let connected = false;
        const settleWith = (settle: () => void): void => {
          if (settled) return;
          settled = true;
          settle();
        };
        const request = http.request(
          {
            socketPath,
            path: requestPath,
            method: init.method,
            headers: init.headers,
            signal: stateProbe ? signal : undefined,
          },
          (response) => {
            const chunks: Buffer[] = [];
            let receivedBytes = 0;
            response.on('data', (chunk: Buffer | string) => {
              if (settled) return;
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              receivedBytes += buffer.length;
              if (receivedBytes > maxResponseBodyBytes) {
                settleWith(() =>
                  reject(
                    new IpcProtocolError({
                      message: `Local IPC response exceeded ${maxResponseBodyBytes} bytes`,
                      status: response.statusCode ?? 0,
                    })
                  )
                );
                request.destroy();
                return;
              }
              chunks.push(buffer);
            });
            // A reset mid-body can error only on the response. Node calls it
            // "aborted", so classify it before the generic abort/timeout map.
            response.on('error', (cause) => {
              const error = stateProbe
                ? new IpcConnectError({
                    message: 'Probe response interrupted',
                    beforeConnect: false,
                    cause,
                  })
                : cause;
              settleWith(() => reject(error));
            });
            response.on('end', () => {
              const status = response.statusCode ?? 0;
              settleWith(() => {
                try {
                  const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                  // Classify transport authentication inside the endpoint runner,
                  // before endpoint-specific parsers can accept it as a business reply.
                  if (
                    status === 401 &&
                    payload &&
                    typeof payload === 'object' &&
                    'error' in payload &&
                    payload.error === 'local_ipc_unauthorized'
                  ) {
                    reject(
                      new IpcProtocolError({
                        message: 'Local IPC unauthorized',
                        status,
                        errorCode: 'local_ipc_unauthorized',
                        responseBody: payload,
                      })
                    );
                    return;
                  }
                  resolve({
                    response: {
                      ok: status >= 200 && status < 300,
                      status,
                    },
                    payload,
                  });
                } catch (error) {
                  reject(
                    new IpcProtocolError({
                      message: `Invalid JSON response from local IPC (HTTP ${status})`,
                      status,
                      cause: error,
                    })
                  );
                }
              });
            });
          }
        );

        // Reject before destroy(): once headers have arrived, destroy() only
        // surfaces on the (possibly unhandled) response stream, so relying on
        // the request 'error' event would leave the timeout ineffective.
        request.setTimeout(timeoutMs, () => {
          settleWith(() =>
            reject(
              new IpcTimeoutError({
                message: `Local IPC request timed out after ${timeoutMs}ms`,
                timeoutMs,
              })
            )
          );
          request.destroy();
        });
        request.on('socket', (socket) => {
          if (!socket.connecting) connected = true;
          else
            socket.once('connect', () => {
              connected = true;
            });
        });
        request.on('error', (error) =>
          settleWith(() => reject(mapRequestError(error, timeoutMs, !connected)))
        );
        if (init.body !== undefined) {
          request.write(init.body);
        }
        request.end();
      }),
    catch: (error) => mapRequestError(error, timeoutMs),
  });
}

function getJsonOverSocket(
  socketPath: string,
  requestPath: string,
  timeoutMs: number,
  token?: string
): Effect.Effect<{ response: HttpResponseLike; payload: unknown }, IpcError> {
  return requestJsonOverSocket(
    socketPath,
    requestPath,
    { method: 'GET', headers: token ? { [LOCAL_IPC_TOKEN_HEADER]: token } : {} },
    timeoutMs
  );
}

type PostJsonOptions = {
  maxRequestBodyBytes?: number;
  maxResponseBodyBytes?: number;
};

function postJsonOverSocket(
  socketPath: string,
  requestPath: string,
  body: unknown,
  timeoutMs: number,
  token?: string,
  options?: PostJsonOptions
): Effect.Effect<{ response: HttpResponseLike; payload: unknown }, IpcError> {
  const encoded = JSON.stringify(body);
  const contentLength = Buffer.byteLength(encoded, 'utf8');
  if (options?.maxRequestBodyBytes !== undefined && contentLength > options.maxRequestBodyBytes) {
    return Effect.fail(
      new IpcProtocolError({
        message: `Local IPC request exceeded ${options.maxRequestBodyBytes} bytes`,
        status: 0,
      })
    );
  }
  return requestJsonOverSocket(
    socketPath,
    requestPath,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(contentLength),
        [LOCAL_CONTROL_HEADER]: '1',
        ...(token ? { [LOCAL_IPC_TOKEN_HEADER]: token } : {}),
      },
      body: encoded,
    },
    timeoutMs,
    options?.maxResponseBodyBytes
  );
}

function postSessionControlOverSocket(
  socketPath: string,
  message: LocalSessionControlRequest,
  options: LocalSessionControlRequestOptions,
  token?: string
): Effect.Effect<LocalSessionControlResponse[], IpcError> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS;
  const encoded = JSON.stringify(message);
  return Effect.tryPromise({
    try: () =>
      new Promise<LocalSessionControlResponse[]>((resolve, reject) => {
        let settled = false;
        let connected = false;
        const responses: LocalSessionControlResponse[] = [];
        const settleWith = (settle: () => void): void => {
          if (settled) return;
          settled = true;
          settle();
        };
        const request = http.request(
          {
            socketPath,
            path: LOCAL_SESSION_CONTROL_PATH,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(encoded, 'utf8')),
              accept: LOCAL_SESSION_CONTROL_STREAM_MEDIA_TYPE,
              [LOCAL_CONTROL_HEADER]: '1',
              ...(token ? { [LOCAL_IPC_TOKEN_HEADER]: token } : {}),
            },
          },
          (response) => {
            const status = response.statusCode ?? 0;
            const contentType = response.headers['content-type'] ?? '';

            // Older daemons ignore Accept and return the legacy JSON envelope.
            if (!contentType.startsWith(LOCAL_SESSION_CONTROL_STREAM_MEDIA_TYPE)) {
              const chunks: Buffer[] = [];
              let receivedBytes = 0;
              response.on('data', (chunk: Buffer | string) => {
                if (settled) return;
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                receivedBytes += buffer.length;
                if (receivedBytes > LOCAL_IPC_MAX_RESPONSE_BODY_BYTES) {
                  settleWith(() =>
                    reject(
                      new IpcProtocolError({
                        message: `Local IPC response exceeded ${LOCAL_IPC_MAX_RESPONSE_BODY_BYTES} bytes`,
                        status,
                      })
                    )
                  );
                  response.destroy();
                  return;
                }
                chunks.push(buffer);
              });
              response.on('error', (error) => settleWith(() => reject(error)));
              response.on('end', () => {
                if (settled) return;
                try {
                  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
                  void Effect.runPromise(
                    parseSessionControlEnvelope(
                      { ok: status >= 200 && status < 300, status },
                      payload
                    ).pipe(
                      Effect.match({
                        onFailure: (error) => ({ ok: false as const, error }),
                        onSuccess: (legacyResponses) => ({
                          ok: true as const,
                          responses: legacyResponses,
                        }),
                      })
                    )
                  ).then(
                    (result) => {
                      if (!result.ok) {
                        settleWith(() => reject(result.error));
                        return;
                      }
                      for (const controlResponse of result.responses) {
                        try {
                          options.onResponse?.(controlResponse);
                        } catch {
                          // Observers cannot break the request transport.
                        }
                      }
                      settleWith(() => resolve(result.responses));
                    },
                    (error) => settleWith(() => reject(error))
                  );
                } catch (error) {
                  settleWith(() =>
                    reject(
                      new IpcProtocolError({
                        message: `Invalid JSON response from local IPC (HTTP ${status})`,
                        status,
                        cause: error,
                      })
                    )
                  );
                }
              });
              return;
            }

            const decoder = new StringDecoder('utf8');
            let buffered = '';
            let receivedBytes = 0;
            let complete = false;
            const parseLine = (line: string): void => {
              if (!line.trim() || settled) return;
              let decoded: unknown;
              try {
                decoded = JSON.parse(line);
              } catch (error) {
                throw new IpcProtocolError({
                  message: 'Local session control stream returned invalid JSON',
                  status,
                  cause: error,
                });
              }
              const frame = LocalSessionControlStreamFrameSchema.safeParse(decoded);
              if (!frame.success) {
                throw new IpcProtocolError({
                  message: 'Local session control stream returned an invalid frame',
                  status,
                  responseBody: decoded,
                  cause: frame.error,
                });
              }
              if (frame.data.kind === 'error') {
                throw new IpcProtocolError({
                  message: frame.data.error,
                  status: frame.data.status ?? status,
                  errorCode: frame.data.error,
                  responseBody: frame.data.details,
                });
              }
              if (frame.data.kind === 'complete') {
                complete = true;
                return;
              }
              const parsed = LocalSessionControlResponseSchema.safeParse(frame.data.response);
              if (!parsed.success) {
                throw new IpcProtocolError({
                  message: 'Local session control stream returned an invalid response payload',
                  status,
                  responseBody: frame.data.response,
                  cause: parsed.error,
                });
              }
              const controlResponse = parsed.data as LocalSessionControlResponse;
              responses.push(controlResponse);
              try {
                options.onResponse?.(controlResponse);
              } catch {
                // Observers cannot break the request transport.
              }
            };

            response.on('data', (chunk: Buffer | string) => {
              if (settled) return;
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              receivedBytes += buffer.length;
              if (receivedBytes > LOCAL_IPC_MAX_RESPONSE_BODY_BYTES) {
                settleWith(() =>
                  reject(
                    new IpcProtocolError({
                      message: `Local IPC response exceeded ${LOCAL_IPC_MAX_RESPONSE_BODY_BYTES} bytes`,
                      status,
                    })
                  )
                );
                response.destroy();
                return;
              }
              buffered += decoder.write(buffer);
              try {
                let newlineIndex = buffered.indexOf('\n');
                while (newlineIndex >= 0) {
                  const line = buffered.slice(0, newlineIndex);
                  buffered = buffered.slice(newlineIndex + 1);
                  parseLine(line);
                  newlineIndex = buffered.indexOf('\n');
                }
              } catch (error) {
                settleWith(() => reject(error));
                response.destroy();
              }
            });
            response.on('error', (error) => settleWith(() => reject(error)));
            response.on('end', () => {
              if (settled) return;
              try {
                buffered += decoder.end();
                parseLine(buffered);
                if (!complete) {
                  throw new IpcProtocolError({
                    message: 'Local session control stream ended before its completion frame',
                    status,
                  });
                }
                settleWith(() => resolve(responses));
              } catch (error) {
                settleWith(() => reject(error));
              }
            });
          }
        );

        request.setTimeout(timeoutMs, () => {
          settleWith(() =>
            reject(
              new IpcTimeoutError({
                message: `Local IPC request timed out after ${timeoutMs}ms`,
                timeoutMs,
              })
            )
          );
          request.destroy();
        });
        request.on('socket', (socket) => {
          if (!socket.connecting) connected = true;
          else
            socket.once('connect', () => {
              connected = true;
            });
        });
        request.on('error', (error) =>
          settleWith(() => reject(mapRequestError(error, timeoutMs, !connected)))
        );
        request.write(encoded);
        request.end();
      }),
    catch: (error) => mapRequestError(error, timeoutMs),
  });
}

function parseProbeHealth(
  response: HttpResponseLike,
  payload: unknown
): Effect.Effect<LocalProbeHealthResponse, IpcProtocolError> {
  if (!response.ok) {
    return Effect.fail(
      new IpcProtocolError({
        message: `Local probe returned HTTP ${response.status}`,
        status: response.status,
        responseBody: payload,
      })
    );
  }
  const parsed = LocalProbeHealthResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return Effect.fail(
      new IpcProtocolError({
        message: 'Invalid local probe health response',
        status: response.status,
        responseBody: payload,
        cause: parsed.error,
      })
    );
  }
  return Effect.succeed(parsed.data);
}

function parseProbeState(
  response: HttpResponseLike,
  payload: unknown
): Effect.Effect<CliRuntimeState, IpcProtocolError> {
  if (!response.ok) {
    return Effect.fail(
      new IpcProtocolError({
        message: `Local probe returned HTTP ${response.status}`,
        status: response.status,
        responseBody: payload,
      })
    );
  }
  const parsed = CliRuntimeStateSchema.safeParse(payload);
  if (!parsed.success) {
    return Effect.fail(
      new IpcProtocolError({
        message: 'Invalid local probe state response',
        status: response.status,
        responseBody: payload,
        cause: parsed.error,
      })
    );
  }
  return Effect.succeed(parsed.data);
}

function formatLocalControlFailure(body: LocalControlHttpResponse, status: number): string {
  const parts = [body.error ?? `local control returned HTTP ${status}`];
  if (body.message !== undefined && body.message.length > 0) {
    parts.push(body.message);
  }
  if (body.details !== undefined) {
    parts.push(`details: ${JSON.stringify(body.details)}`);
  }
  return parts.join(': ');
}

function parseSessionControlEnvelope(
  response: HttpResponseLike,
  payload: unknown
): Effect.Effect<LocalSessionControlResponse[], IpcProtocolError> {
  const envelope = LocalControlHttpResponseSchema.safeParse(payload);
  if (!envelope.success) {
    return Effect.fail(
      new IpcProtocolError({
        message: `Invalid response from local CLI daemon (HTTP ${response.status}).`,
        status: response.status,
        responseBody: payload,
        cause: envelope.error,
      })
    );
  }

  const body = envelope.data;
  if (!response.ok || body.ok === false) {
    const errorCode = body.error ?? `http_${response.status}`;
    return Effect.fail(
      new IpcProtocolError({
        message: formatLocalControlFailure(body, response.status),
        status: response.status,
        errorCode,
        responseBody: body,
      })
    );
  }

  if (!body.responses) {
    return Effect.fail(
      new IpcProtocolError({
        message: 'Local CLI daemon response did not include any control messages.',
        status: response.status,
        responseBody: body,
      })
    );
  }

  const responses: LocalSessionControlResponse[] = [];
  for (const item of body.responses) {
    const parsed = LocalSessionControlResponseSchema.safeParse(item);
    if (!parsed.success) {
      return Effect.fail(
        new IpcProtocolError({
          message: 'local control returned an invalid response payload',
          status: response.status,
          responseBody: item,
          cause: parsed.error,
        })
      );
    }
    responses.push(parsed.data as LocalSessionControlResponse);
  }
  return Effect.succeed(responses);
}

function parseJsonBody<T>(
  // `data` is intentionally untyped: some response types carry branded ids the
  // zod schema cannot infer, so the callers pin T and we cast like the
  // per-endpoint parsers this replaced.
  schema: { safeParse: (input: unknown) => { success: boolean; data?: unknown; error?: unknown } },
  buildMessage: (status: number) => string
): (response: HttpResponseLike, payload: unknown) => Effect.Effect<T, IpcProtocolError> {
  return (response, payload) => {
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      return Effect.fail(
        new IpcProtocolError({
          message: buildMessage(response.status),
          status: response.status,
          responseBody: payload,
          cause: parsed.error,
        })
      );
    }
    return Effect.succeed(parsed.data as T);
  };
}

const parseProjectControlResponse = parseJsonBody<LocalProjectControlResponse>(
  LocalProjectControlResponseSchema,
  (status) => `Invalid project control response (HTTP ${status})`
);

const parseMachineRpcResponse = parseJsonBody<LocalMachineRpcResponse>(
  LocalMachineRpcResponseSchema,
  (status) => `invalid_response:http_${status}`
);

const LegacyMachineRpcInvalidRequestResponseSchema = z
  .object({
    ok: z.literal(false),
    error: z.literal('invalid_request'),
    details: z
      .object({
        formErrors: z.tuple([]),
        fieldErrors: z.object({ method: z.array(z.string().min(1)).min(1) }).strict(),
      })
      .strict(),
  })
  .strict();

type PostJsonFn = (
  requestPath: string,
  body: unknown,
  timeoutMs: number,
  options?: PostJsonOptions
) => Effect.Effect<{ response: HttpResponseLike; payload: unknown }, IpcError>;

type PostSessionControlFn = (
  message: LocalSessionControlRequest,
  options: LocalSessionControlRequestOptions
) => Effect.Effect<LocalSessionControlResponse[], IpcError>;

// Single endpoint enumeration for every local control method. P8 made the auto
// client socket-only; keeping this centralized prevents per-method path drift.
function makeControlClient(
  post: PostJsonFn,
  postSessionControl?: PostSessionControlFn
): LocalControlClientService {
  return {
    e2eeReset: (message, options) =>
      Effect.flatMap(
        post(
          LOCAL_E2EE_RESET_PATH,
          message,
          options?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<LocalE2eeResetResponse>(
            LocalE2eeResetResponseSchema,
            () => 'e2ee_reset_unavailable'
          )(response, payload)
      ),
    e2eePrepare: (message, options) =>
      Effect.flatMap(
        post(
          LOCAL_E2EE_PAIRING_PATH,
          message,
          options?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<LocalE2eePrepareReplyV2>(LocalE2eePrepareReplyV2Schema, () => {
            const safe = LocalE2eePairingFailureSchema.safeParse(payload);
            return safe.success ? safe.data.error : 'e2ee_pairing_unavailable';
          })(response, payload)
      ),
    e2eeActivate: (message, options) =>
      Effect.flatMap(
        post(
          LOCAL_E2EE_PAIRING_PATH,
          message,
          options?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<LocalE2eeActivateResponse>(LocalE2eeActivateResponseSchema, () => {
            const safe = LocalE2eePairingFailureSchema.safeParse(payload);
            return safe.success ? safe.data.error : 'e2ee_pairing_unavailable';
          })(response, payload)
      ),
    sessionControl: (message, requestOptions) =>
      postSessionControl
        ? postSessionControl(message, requestOptions ?? {})
        : Effect.flatMap(
            post(
              LOCAL_SESSION_CONTROL_PATH,
              message,
              requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
            ),
            ({ response, payload }) => parseSessionControlEnvelope(response, payload)
          ),
    scheduleControl: (message, requestOptions) =>
      Effect.flatMap(
        post(
          LOCAL_SCHEDULE_CONTROL_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<ScheduleControlResponse>(
            ScheduleControlResponseSchema,
            (status) => `Invalid Schedule response (HTTP ${status})`
          )(response, payload)
      ),
    workspaceBundleControl: (message, requestOptions) =>
      Effect.flatMap(
        post(
          LOCAL_WORKSPACE_BUNDLE_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<WorkspaceBundleControlResponse>(
            WorkspaceBundleControlResponseSchema,
            (status) => `Invalid workspace bundle response (HTTP ${status})`
          )(response, payload)
      ),
    localWorkspaceControl: (message, requestOptions) =>
      Effect.flatMap(
        post(
          LOCAL_WORKSPACE_CONTROL_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<LocalWorkspaceControlResponse>(
            LocalWorkspaceControlResponseSchema,
            (status) => `Invalid local workspace response (HTTP ${status})`
          )(response, payload)
      ),
    automationControl: (message, requestOptions) =>
      Effect.flatMap(
        post(
          AUTOMATION_CONTROL_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<AutomationControlResponse>(
            automationControlResponseSchema,
            (status) => `Invalid Automation response (HTTP ${status})`
          )(response, payload)
      ),
    sessionInboxDeliver: (message, requestOptions) =>
      Effect.flatMap(
        post(
          LOCAL_SESSION_INBOX_DELIVER_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) =>
          parseJsonBody<SessionInboxDeliverResponse>(
            SessionInboxDeliverResponseSchema,
            (status) => `Invalid session inbox deliver response (HTTP ${status})`
          )(response, payload)
      ),
    projectControl: (message, requestOptions) =>
      Effect.flatMap(
        post(
          LOCAL_PROJECT_CONTROL_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) => parseProjectControlResponse(response, payload)
      ),
    machineRpc: (message, requestOptions) => {
      const v3Method = isCodeCollabV3Method(message.method);
      const v3Limits: PostJsonOptions | undefined = v3Method
        ? {
            maxRequestBodyBytes: CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
            maxResponseBodyBytes: CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
          }
        : undefined;
      if (v3Limits) {
        const encoded = JSON.stringify(message);
        if (Buffer.byteLength(encoded, 'utf8') > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
          return Effect.fail(
            new IpcProtocolError({
              message: `Local IPC request exceeded ${CODE_COLLAB_V3_MAX_MESSAGE_BYTES} bytes`,
              status: 0,
            })
          );
        }
      }
      return Effect.flatMap(
        post(
          LOCAL_MACHINE_RPC_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS,
          v3Limits
        ),
        ({ response, payload }) => {
          if (
            message.method === 'code-collab/v3-context' &&
            response.status === 400 &&
            LegacyMachineRpcInvalidRequestResponseSchema.safeParse(payload).success
          ) {
            return Effect.succeed<LocalMachineRpcResponse>({
              ok: false,
              code: 'method_unavailable',
              error: 'invalid_request',
            });
          }
          return parseMachineRpcResponse(response, payload);
        }
      );
    },
    machineRpcProxy: (message, requestOptions) => {
      if (isCodeCollabV3Method(message.request.method)) {
        return Effect.fail(
          new IpcProtocolError({
            message: `Local machine RPC proxy does not forward Code Collab v3 method '${message.request.method}'`,
            status: 501,
            errorCode: 'method_unavailable',
          })
        );
      }
      return Effect.flatMap(
        post(
          LOCAL_MACHINE_RPC_PROXY_PATH,
          message,
          requestOptions?.timeoutMs ?? DEFAULT_LOCAL_CONTROL_TIMEOUT_MS
        ),
        ({ response, payload }) => {
          if (response.status === 404 || response.status === 501) {
            return Effect.fail(
              new IpcProtocolError({
                message: `Local daemon machine RPC proxy unavailable (HTTP ${response.status})`,
                status: response.status,
                responseBody: payload,
              })
            );
          }
          if (
            response.status === 400 &&
            typeof payload === 'object' &&
            payload !== null &&
            (payload as { ok?: unknown }).ok === false &&
            (payload as { error?: unknown }).error === 'invalid_request' &&
            (payload as { code?: unknown }).code === undefined
          ) {
            return Effect.fail(
              new IpcProtocolError({
                message: 'Local daemon machine RPC proxy rejected request (HTTP 400)',
                status: 400,
                errorCode: 'invalid_request',
                responseBody: payload,
              })
            );
          }
          return parseMachineRpcResponse(response, payload);
        }
      );
    },
  };
}

function runFileToConnectError(error: unknown): IpcConnectError {
  if (
    error instanceof LocalDaemonRunFileMissingError ||
    error instanceof LocalDaemonRunFileCorruptError ||
    error instanceof LocalDaemonRunFilePermissionError
  ) {
    return new IpcConnectError({
      message: `Local daemon run-file unavailable: ${error.path}`,
      beforeConnect: true,
      cause: error,
    });
  }
  return new IpcConnectError({
    message: formatUnknownError(error),
    beforeConnect: true,
    cause: error,
  });
}

type LocalEndpoint = { socketPath: string; token?: string; runFilePath?: string };
function resolveLocalEndpoint(
  options: LocalControlClientSocketOptions,
  channel: 'socketPath' | 'controlSocketPath'
): Effect.Effect<LocalEndpoint, IpcConnectError> {
  return Effect.try({
    try: () => {
      if (options.socketPath && options.token !== undefined)
        return { socketPath: options.socketPath, token: options.token };
      // Never send a daemon secret to an unrelated caller-supplied socket.
      if (options.socketPath && !options.runFilePath) {
        const file = getLocalDaemonRunFilePath();
        if (!fs.existsSync(file)) return { socketPath: options.socketPath };
        try {
          const run = readLocalDaemonRunFile(file);
          return {
            socketPath: options.socketPath,
            token: run[channel] === options.socketPath ? run.token : undefined,
            runFilePath: run[channel] === options.socketPath ? file : undefined,
          };
        } catch {
          // An explicit endpoint is independent of optional default discovery.
          return { socketPath: options.socketPath };
        }
      }
      const run = readLocalDaemonRunFile(options.runFilePath);
      if (options.socketPath && options.socketPath !== run[channel])
        throw new Error('local_ipc_endpoint_mismatch');
      return {
        socketPath: run[channel],
        token: run.token,
        runFilePath: options.runFilePath ?? getLocalDaemonRunFilePath(),
      };
    },
    catch: runFileToConnectError,
  });
}
// Retry only a stale cached generation that was refused before dispatch. Never
// replay timeouts, disconnects after connection, or ordinary business failures.
function canRefreshEndpoint(error: IpcError): boolean {
  if (error._tag === 'IpcProtocolError') {
    const body = error.responseBody;
    return (
      error.status === 401 &&
      !!body &&
      typeof body === 'object' &&
      'error' in body &&
      body.error === 'local_ipc_unauthorized'
    );
  }
  if (error._tag !== 'IpcConnectError' || !error.beforeConnect) return false;
  const cause = error.cause as NodeJS.ErrnoException | undefined;
  return cause?.code === 'ENOENT' || cause?.code === 'ECONNREFUSED';
}

function makeEndpointRunner(
  options: LocalControlClientSocketOptions,
  channel: 'socketPath' | 'controlSocketPath'
) {
  let cached: LocalEndpoint | null = null;
  let discoveryOptions = options;
  const remember = (endpoint: LocalEndpoint): void => {
    cached = endpoint;
    if (endpoint.runFilePath) discoveryOptions = { runFilePath: endpoint.runFilePath };
  };
  return <A>(
    run: (endpoint: LocalEndpoint) => Effect.Effect<A, IpcError>
  ): Effect.Effect<A, IpcError> =>
    Effect.suspend(() => {
      const usedCached = cached !== null;
      return (
        cached
          ? Effect.succeed(cached)
          : Effect.tap(resolveLocalEndpoint(discoveryOptions, channel), (endpoint) =>
              Effect.sync(() => remember(endpoint))
            )
      ).pipe(
        Effect.flatMap((endpoint) =>
          run(endpoint).pipe(
            Effect.catch((error) => {
              if (error._tag === 'IpcConnectError' || canRefreshEndpoint(error)) cached = null;
              if (!usedCached || !canRefreshEndpoint(error)) return Effect.fail(error);
              return resolveLocalEndpoint(discoveryOptions, channel).pipe(
                Effect.flatMap((fresh) => {
                  remember(fresh);
                  if (fresh.socketPath === endpoint.socketPath && fresh.token === endpoint.token)
                    return Effect.fail(error);
                  // One retry only; its failure does not recurse through this catch.
                  return run(fresh).pipe(
                    Effect.tapError(() =>
                      Effect.sync(() => {
                        cached = null;
                      })
                    )
                  );
                })
              );
            })
          )
        )
      );
    });
}

export function makeLocalProbeClientSocket(
  options: LocalProbeClientSocketOptions = {}
): LocalProbeClientService {
  const withSocketPath = makeEndpointRunner(options, 'socketPath');
  return {
    health: (requestOptions) =>
      withSocketPath(({ socketPath, token }) =>
        Effect.flatMap(
          getJsonOverSocket(
            socketPath,
            LOCAL_PROBE_HEALTH_PATH,
            requestOptions?.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
            token
          ),
          ({ response, payload }) => parseProbeHealth(response, payload)
        )
      ),
    state: (requestOptions) =>
      withSocketPath(({ socketPath, token }) =>
        Effect.flatMap(
          getJsonOverSocket(
            socketPath,
            LOCAL_PROBE_STATE_PATH,
            requestOptions?.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
            token
          ),
          ({ response, payload }) => parseProbeState(response, payload)
        )
      ),
  };
}

export function makeLocalControlClientSocket(
  options: LocalControlClientSocketOptions = {}
): LocalControlClientService {
  const withSocketPath = makeEndpointRunner(options, 'controlSocketPath');
  return makeControlClient(
    (requestPath, body, timeoutMs, postOptions) =>
      withSocketPath(({ socketPath, token }) =>
        postJsonOverSocket(socketPath, requestPath, body, timeoutMs, token, postOptions)
      ),
    (message, requestOptions) =>
      withSocketPath(({ socketPath, token }) =>
        postSessionControlOverSocket(socketPath, message, requestOptions, token)
      )
  );
}

export function makeLocalProbeClientAuto(
  options: LocalProbeClientAutoOptions = {}
): LocalProbeClientService {
  return makeLocalProbeClientSocket(options);
}

export function makeLocalControlClientAuto(
  options: LocalControlClientAutoOptions = {}
): LocalControlClientService {
  return makeLocalControlClientSocket(options);
}

export function requestLocalPluginControl(
  body: unknown,
  options: LocalControlClientSocketOptions = {}
) {
  return makeEndpointRunner(
    options,
    'controlSocketPath'
  )(({ socketPath, token }) =>
    postJsonOverSocket(socketPath, '/plugin/control', body, 60_000, token)
  );
}

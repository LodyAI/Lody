import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * InstaBox REST adapter for the internal sandbox extension.
 *
 * Facts this file depends on (https://instabox.sh/docs/api):
 * - A sandbox is a "machine" (`/v1/machines`, IDs `m_<26 base32>`); pause is
 *   `suspend`, resume is `resume` (works for both manual and idle suspends), and
 *   `wake` only resumes idle-suspended machines and returns a Machine.
 * - Lifecycle calls carry an `Idempotency-Key`; `exec`, `wake` and reads do not.
 * - Deleting a machine additionally requires `X-Confirm-Delete: <id or name>`.
 * - Operations report terminal completion via `state: 'succeeded' | 'failed'`.
 * - `GET /v1/templates` returns every historical version as its own entry with the
 *   same `id`; `latest: true` marks the current creatable version for that `id`.
 * - `exec` needs a `running` and `runtime.ready` machine, blocks until exit (10
 *   minute ceiling) and is not idempotent.
 * - `/data` (HOME `/data/home`) survives stop, suspend and start, so the Lody
 *   machine identity written there keeps its `machineId` across wakes.
 */

export const INSTABOX_API_BASE_URL = 'https://api.instabox.sh';

export const InstaboxMachineStateSchema = z.enum([
  'creating',
  'starting',
  'running',
  'stopping',
  'stopped',
  'suspending',
  'suspended',
  'resuming',
  'deleting',
  'deleted',
  'error',
]);
export type InstaboxMachineState = z.infer<typeof InstaboxMachineStateSchema>;

/**
 * `processesPreserved` is the field that decides whether a wake left the Lody
 * daemon alive: false means the paused programs could not be brought back and the
 * box booted fresh (files kept), so the daemon has to be started again.
 */
export const InstaboxRuntimeSchema = z.object({
  ready: z.boolean().optional(),
  hostUnreachable: z.boolean().optional(),
  processesPreserved: z.boolean().optional(),
});
export type InstaboxRuntime = z.infer<typeof InstaboxRuntimeSchema>;

export const InstaboxMachineSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  state: InstaboxMachineStateSchema,
  runtime: InstaboxRuntimeSchema.optional(),
  autoSuspendAfterSeconds: z.number().int().nullable().optional(),
  deleteAt: z.string().nullable().optional(),
});
export type InstaboxMachine = z.infer<typeof InstaboxMachineSchema>;

const InstaboxTemplateSpecSchema = z.object({
  vcpus: z.number().int().optional(),
  memMiB: z.number().int().optional(),
});

export const InstaboxTemplateSchema = z.object({
  id: z.string().min(1),
  version: z.string().optional(),
  description: z.string().optional(),
  default: z.boolean().optional(),
  latest: z.boolean().optional(),
  creatable: z.boolean().optional(),
  hidden: z.boolean().optional(),
  staged: z.boolean().optional(),
  os: z.enum(['linux', 'macos', 'windows']).optional(),
  gpu: z.boolean().optional(),
  minimumLease: z.unknown().optional(),
  defaultSpec: InstaboxTemplateSpecSchema.optional(),
  spec: InstaboxTemplateSpecSchema.optional(),
});
export type InstaboxTemplate = z.infer<typeof InstaboxTemplateSchema>;

const InstaboxTemplateListSchema = z.object({ templates: z.array(InstaboxTemplateSchema) });

const InstaboxMachineListSchema = z.object({
  machines: z.array(InstaboxMachineSchema),
  nextCursor: z.string().nullable().optional(),
});

export const InstaboxOperationStateSchema = z.enum(['queued', 'running', 'succeeded', 'failed']);
export type InstaboxOperationState = z.infer<typeof InstaboxOperationStateSchema>;

export const InstaboxOperationSchema = z.object({
  id: z.string().min(1),
  /** Present on the answer to `POST /v1/machines`: the sandbox the operation creates. */
  machineId: z.string().optional(),
  type: z.string().optional(),
  /** Documented operation lifecycle state (`succeeded` and `failed` are terminal). */
  state: InstaboxOperationStateSchema.optional(),
  phase: z.string().optional(),
  status: z.string().optional(),
  succeeded: z.boolean().optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).nullish(),
  machine: InstaboxMachineSchema.optional(),
});
export type InstaboxOperation = z.infer<typeof InstaboxOperationSchema>;

export const InstaboxExecResultSchema = z.object({
  exitCode: z.number().int().optional(),
  signal: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  timedOut: z.boolean().optional(),
  truncated: z.boolean().optional(),
  invalidUtf8: z.boolean().optional(),
});
export type InstaboxExecResult = z.infer<typeof InstaboxExecResultSchema>;

const InstaboxErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      retryable: z.boolean().optional(),
    })
    .optional(),
});

export type InstaboxError = {
  status: number;
  code?: string;
  message: string;
  retryable: boolean;
};

/**
 * A refused request. `code` is the documented branch key (`not_found`,
 * `operation_conflict`, `machine_not_running`, `quota_exceeded`, ...), never the
 * English message.
 */
export class InstaboxApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean;

  constructor(details: InstaboxError) {
    super(details.message);
    this.name = 'InstaboxApiError';
    this.status = details.status;
    this.code = details.code;
    this.retryable = details.retryable;
  }
}

export type InstaboxCreateMachineRequest = {
  name?: string;
  templateId?: string;
  snapshotId?: string;
  autoSuspendAfterSeconds?: number;
  deleteAfterSeconds?: number;
  desiredState?: 'running' | 'stopped';
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type InstaboxClientOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: FetchLike;
  /** Default abort signal applied to requests and polling loops. */
  signal?: AbortSignal;
  /** Injected so retries and deadline tests do not depend on wall-clock luck. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type InstaboxWaitOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

function abortableSleep(
  ms: number,
  sleepImpl: (ms: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (!signal) return sleepImpl(ms);
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    sleepImpl(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isOperationSucceeded(operation: InstaboxOperation): boolean {
  return operation.state === 'succeeded' || operation.succeeded === true;
}

function isOperationFailed(operation: InstaboxOperation): boolean {
  return operation.state === 'failed' || Boolean(operation.error);
}

export class InstaboxClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly signal: AbortSignal | undefined;
  private readonly now: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: InstaboxClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) throw new Error('InstaBox API key is required');
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? INSTABOX_API_BASE_URL).replace(/\/+$/u, '');
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.signal = options.signal;
    this.now = options.now ?? (() => Date.now());
    this.sleepImpl = options.sleep ?? defaultSleep;
  }

  async listTemplates(): Promise<InstaboxTemplate[]> {
    const response = await this.request('GET', '/v1/templates', {
      schema: InstaboxTemplateListSchema,
    });
    return response.templates;
  }

  /** One page of the org's sandboxes; `nextCursor` is null on the last page. */
  async listMachines(
    options: { cursor?: string; limit?: number } = {}
  ): Promise<{ machines: InstaboxMachine[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.limit) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? '?' + query.toString() : '';
    const response = await this.request('GET', '/v1/machines' + suffix, {
      schema: InstaboxMachineListSchema,
    });
    return { machines: response.machines, nextCursor: response.nextCursor ?? null };
  }

  getMachine(machineId: string): Promise<InstaboxMachine> {
    return this.request('GET', `/v1/machines/${encodeURIComponent(machineId)}`, {
      schema: InstaboxMachineSchema,
    });
  }

  createMachine(input: InstaboxCreateMachineRequest): Promise<InstaboxOperation> {
    return this.request('POST', '/v1/machines', {
      schema: InstaboxOperationSchema,
      body: input,
      idempotent: true,
    });
  }

  /**
   * Resume an idle-suspended machine (or record activity on a running one).
   * Manual suspends are not undone by `/wake`; use `resume()` for explicit wakes.
   */
  wake(machineId: string): Promise<InstaboxMachine | InstaboxOperation | null> {
    return this.requestOptional('POST', `/v1/machines/${encodeURIComponent(machineId)}/wake`, {
      schema: z.union([InstaboxMachineSchema, InstaboxOperationSchema]),
    });
  }

  /** Resume a paused sandbox (both manually suspended and idle-suspended). */
  resume(machineId: string): Promise<InstaboxOperation> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/resume`, {
      schema: InstaboxOperationSchema,
      body: {},
      idempotent: true,
    });
  }

  start(machineId: string): Promise<InstaboxOperation> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/start`, {
      schema: InstaboxOperationSchema,
      body: {},
      idempotent: true,
    });
  }

  stop(machineId: string): Promise<InstaboxOperation> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/stop`, {
      schema: InstaboxOperationSchema,
      body: {},
      idempotent: true,
    });
  }

  suspend(machineId: string): Promise<InstaboxOperation> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/suspend`, {
      schema: InstaboxOperationSchema,
      body: {},
      idempotent: true,
    });
  }

  deleteMachine(machineId: string): Promise<InstaboxOperation | null> {
    return this.requestOptional('DELETE', `/v1/machines/${encodeURIComponent(machineId)}`, {
      schema: InstaboxOperationSchema,
      idempotent: true,
      headers: { 'X-Confirm-Delete': machineId },
    });
  }

  exec(
    machineId: string,
    request: {
      cmd?: string;
      argv?: readonly string[];
      timeoutSeconds?: number;
      cwd?: string;
      envs?: Readonly<Record<string, string>>;
    }
  ): Promise<InstaboxExecResult> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/exec`, {
      schema: InstaboxExecResultSchema,
      body: request,
    });
  }

  /**
   * Poll a lifecycle operation until it settles. The API answers with `state:
   * 'succeeded' | 'failed'` (and includes the machine once succeeded).
   */
  async waitOperation(
    operationId: string,
    timeoutOrOptions: number | InstaboxWaitOptions = 180_000
  ): Promise<InstaboxOperation> {
    const timeoutMs =
      typeof timeoutOrOptions === 'number'
        ? timeoutOrOptions
        : (timeoutOrOptions.timeoutMs ?? 180_000);
    const signal = combineSignals(
      this.signal,
      typeof timeoutOrOptions === 'number' ? undefined : timeoutOrOptions.signal
    );
    const deadline = this.now() + timeoutMs;
    let backoffMs = 500;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const operation = await this.request<InstaboxOperation>(
        'GET',
        `/v1/operations/${encodeURIComponent(operationId)}`,
        { schema: InstaboxOperationSchema, signal }
      );
      if (isOperationSucceeded(operation)) return operation;
      if (isOperationFailed(operation)) {
        throw new InstaboxApiError({
          status: 0,
          code: operation.error?.code ?? 'operation_failed',
          message: operation.error?.message ?? `InstaBox operation ${operationId} failed`,
          retryable: false,
        });
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new InstaboxApiError({
          status: 0,
          code: 'operation_timeout',
          message: `InstaBox operation ${operationId} did not settle in time`,
          retryable: true,
        });
      }
      await abortableSleep(Math.min(backoffMs, remaining), this.sleepImpl, signal);
      backoffMs = Math.min(backoffMs * 2, 4_000);
    }
  }

  /** Wait until a create/wake/start leaves the machine `running`, reachable and ready for exec. */
  async waitRunning(
    machineId: string,
    timeoutOrOptions: number | InstaboxWaitOptions = 180_000
  ): Promise<InstaboxMachine> {
    const timeoutMs =
      typeof timeoutOrOptions === 'number'
        ? timeoutOrOptions
        : (timeoutOrOptions.timeoutMs ?? 180_000);
    const signal = combineSignals(
      this.signal,
      typeof timeoutOrOptions === 'number' ? undefined : timeoutOrOptions.signal
    );
    const deadline = this.now() + timeoutMs;
    let backoffMs = 500;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const machine = await this.request<InstaboxMachine>(
        'GET',
        `/v1/machines/${encodeURIComponent(machineId)}`,
        { schema: InstaboxMachineSchema, signal }
      );
      if (
        machine.state === 'running' &&
        machine.runtime?.hostUnreachable !== true &&
        machine.runtime?.ready !== false
      ) {
        return machine;
      }
      if (machine.state === 'stopped' || machine.state === 'error' || machine.state === 'deleted') {
        throw new InstaboxApiError({
          status: 0,
          code: machine.state === 'stopped' ? 'machine_not_running' : `machine_${machine.state}`,
          message: `InstaBox machine ${machineId} is ${machine.state}`,
          retryable: machine.state === 'error',
        });
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new InstaboxApiError({
          status: 0,
          code: 'machine_timeout',
          message: `InstaBox machine ${machineId} did not reach running in time`,
          retryable: true,
        });
      }
      await abortableSleep(Math.min(backoffMs, remaining), this.sleepImpl, signal);
      backoffMs = Math.min(backoffMs * 2, 4_000);
    }
  }

  /** A 204 has no operation body; a 202 still carries the one the caller waits on. */
  private async requestOptional<T>(
    method: 'POST' | 'DELETE',
    path: string,
    options: {
      schema: z.ZodType<T>;
      body?: unknown;
      idempotent?: boolean;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    }
  ): Promise<T | null> {
    const response = await this.send(method, path, options);
    if (response.status === 204) return null;
    const text = await response.text();
    if (!response.ok) throw this.apiError(response.status, text);
    if (!text.trim()) return null;
    return parse(response.status, text, options.schema);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: {
      schema: z.ZodType<T>;
      body?: unknown;
      idempotent?: boolean;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    }
  ): Promise<T> {
    const response = await this.send(method, path, options);
    const text = await response.text();
    if (!response.ok) throw this.apiError(response.status, text);
    if (!text.trim()) {
      throw new InstaboxApiError({
        status: response.status,
        code: 'empty_response',
        message: `InstaBox ${method} ${path} returned an empty body`,
        retryable: true,
      });
    }
    return parse(response.status, text, options.schema);
  }

  private async send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: {
      body?: unknown;
      idempotent?: boolean;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    }
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'X-API-Key': this.apiKey,
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotent) headers['Idempotency-Key'] ??= randomUUID();
    const signal = combineSignals(this.signal, options.signal);
    return await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(signal ? { signal } : {}),
    });
  }

  private apiError(status: number, text: string): InstaboxApiError {
    let code: string | undefined;
    let message = `InstaBox request failed with status ${status}`;
    let retryable = status === 429 || status >= 500;
    const parsed = InstaboxErrorBodySchema.safeParse(safeJson(text));
    if (parsed.success && parsed.data.error) {
      code = parsed.data.error.code;
      message = parsed.data.error.message ?? message;
      retryable = parsed.data.error.retryable ?? retryable;
    }
    return new InstaboxApiError({ status, code, message, retryable });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parse<T>(status: number, text: string, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(safeJson(text));
  if (!parsed.success) {
    throw new InstaboxApiError({
      status,
      code: 'invalid_response',
      message: `InstaBox returned a body this client cannot read: ${parsed.error.message}`,
      retryable: false,
    });
  }
  return parsed.data;
}

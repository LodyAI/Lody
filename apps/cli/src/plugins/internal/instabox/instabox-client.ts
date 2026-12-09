import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * InstaBox REST adapter for the internal sandbox extension.
 *
 * Facts this file depends on (https://instabox.sh/docs/api):
 * - A sandbox is a "machine" (`/v1/machines`); pause is `suspend`, wake/resume is
 *   `resume` or `wake`.
 * - Lifecycle calls carry an `Idempotency-Key`; `exec` and reads do not.
 * - Deleting a machine additionally requires `X-Confirm-Delete: <id or name>`.
 * - `exec` needs a `running` machine, blocks until exit (10 minute ceiling) and is
 *   not idempotent.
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

export const InstaboxTemplateSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  default: z.boolean().optional(),
  creatable: z.boolean().optional(),
  hidden: z.boolean().optional(),
  spec: z
    .object({ vcpus: z.number().int().optional(), memMiB: z.number().int().optional() })
    .optional(),
});
export type InstaboxTemplate = z.infer<typeof InstaboxTemplateSchema>;

const InstaboxTemplateListSchema = z.object({ templates: z.array(InstaboxTemplateSchema) });

const InstaboxMachineListSchema = z.object({
  machines: z.array(InstaboxMachineSchema),
  nextCursor: z.string().nullable().optional(),
});

export const InstaboxOperationSchema = z.object({
  id: z.string().min(1),
  /** Present on the answer to `POST /v1/machines`: the sandbox the operation creates. */
  machineId: z.string().optional(),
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
  /** Injected so retries and deadline tests do not depend on wall-clock luck. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class InstaboxClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: InstaboxClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) throw new Error('InstaBox API key is required');
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? INSTABOX_API_BASE_URL).replace(/\/+$/u, '');
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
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

  /** Resume a paused machine; on an already-running one this only records activity. */
  wake(machineId: string): Promise<InstaboxOperation | null> {
    return this.requestOptional('POST', `/v1/machines/${encodeURIComponent(machineId)}/wake`, {
      schema: InstaboxOperationSchema,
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
    request: { cmd?: string; argv?: readonly string[]; timeoutSeconds?: number; cwd?: string }
  ): Promise<InstaboxExecResult> {
    return this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/exec`, {
      schema: InstaboxExecResultSchema,
      body: request,
    });
  }

  /**
   * Poll a lifecycle operation until it settles. The API answers with the machine
   * state once it succeeded, so callers read `machine` instead of guessing.
   */
  async waitOperation(operationId: string, timeoutMs = 180_000): Promise<InstaboxOperation> {
    const deadline = Date.now() + timeoutMs;
    let backoffMs = 500;
    for (;;) {
      const operation = await this.request<InstaboxOperation>(
        'GET',
        `/v1/operations/${encodeURIComponent(operationId)}`,
        { schema: InstaboxOperationSchema }
      );
      if (operation.succeeded === true) return operation;
      if (operation.error) {
        throw new InstaboxApiError({
          status: 0,
          code: operation.error.code,
          message: operation.error.message ?? `InstaBox operation ${operationId} failed`,
          retryable: false,
        });
      }
      if (Date.now() >= deadline) {
        throw new InstaboxApiError({
          status: 0,
          code: 'operation_timeout',
          message: `InstaBox operation ${operationId} did not settle in time`,
          retryable: true,
        });
      }
      await this.sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 4_000);
    }
  }

  /** Wait until a wake/start leaves the machine `running` and reachable. */
  async waitRunning(machineId: string, timeoutMs = 180_000): Promise<InstaboxMachine> {
    const deadline = Date.now() + timeoutMs;
    let backoffMs = 500;
    for (;;) {
      const machine = await this.getMachine(machineId);
      if (machine.state === 'running' && machine.runtime?.hostUnreachable !== true) {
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
      if (Date.now() >= deadline) {
        throw new InstaboxApiError({
          status: 0,
          code: 'machine_timeout',
          message: `InstaBox machine ${machineId} did not reach running in time`,
          retryable: true,
        });
      }
      await this.sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 4_000);
    }
  }

  private async requestOptional<T>(
    method: 'POST' | 'DELETE',
    path: string,
    options: {
      schema: z.ZodType<T>;
      body?: unknown;
      idempotent?: boolean;
      headers?: Record<string, string>;
    }
  ): Promise<T | null> {
    const response = await this.send(method, path, options);
    // 204 means the server finished without an operation body; a 202 still carries
    // the operation the caller has to wait on, so it is parsed like a 200.
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text.trim()) return null;
    if (!response.ok) throw this.apiError(response.status, text);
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
    }
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'X-API-Key': this.apiKey,
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotent) headers['Idempotency-Key'] ??= randomUUID();
    return await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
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

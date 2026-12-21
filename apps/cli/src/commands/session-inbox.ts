import { createHash } from 'node:crypto';
import { Command } from 'commander';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  DEFAULT_SESSION_INBOX_DELIVER_SOURCE,
  SESSION_INBOX_UNSUBSCRIBE_EXIT_CODE,
  SessionInboxDeliverRequestSchema,
  SessionInboxDeliverSourceSchema,
  sortedJson,
  type SessionInboxDeliverRequest,
  type SessionInboxDeliverResponse,
  type SessionInboxDeliverSource,
} from '@lody/shared';
import { makeLocalControlClientAuto, type IpcError } from '@lody/shared/node/local-ipc';

/** Leave headroom inside external custom-host 15s command timeouts for a clean retry receipt. */
const DEFAULT_INBOX_DELIVER_IPC_TIMEOUT_MS = 12_000;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;

const ExternalDeliveryPayloadSchema = z
  .object({
    protocol: z.number().optional(),
    session: z.string().optional(),
    label: z.string().optional(),
    artifact: z.string().optional(),
    type: z.string().optional(),
    wakeMessage: z.string().optional(),
    message: z.string().optional(),
    event: z.unknown().optional(),
  })
  .passthrough();

type SessionInboxDeliverCliOptions = {
  source?: string;
  label?: string;
  session?: string;
  socket?: string;
  timeoutMs?: number;
};

type SessionInboxDeliverCliResult = {
  exitCode: number;
  stdout?: string;
  stderr?: string;
};

type SessionInboxDeliverCliDeps = {
  readStdin?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
};

function trimNonEmpty(value: string | undefined, maxLength?: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return maxLength !== undefined ? trimmed.slice(0, maxLength) : trimmed;
}

function buildExternalDeliveryDedupeKey(input: {
  source: SessionInboxDeliverSource;
  sessionId: string;
  artifact?: string;
  eventType?: string;
  wakeMessage: string;
  event: unknown;
}): string {
  const canonical = JSON.stringify(
    sortedJson({
      source: input.source,
      sessionId: input.sessionId,
      artifact: input.artifact ?? null,
      eventType: input.eventType ?? null,
      wakeMessage: input.wakeMessage,
      event: input.event,
    })
  );
  return createHash('sha256').update(canonical).digest('hex');
}

function parseExternalDeliveryPayload(
  rawStdin: string,
  options: {
    source: SessionInboxDeliverSource;
    label?: string;
    session?: string;
    env?: NodeJS.ProcessEnv;
  }
): { ok: true; request: SessionInboxDeliverRequest } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawStdin);
  } catch {
    return { ok: false, error: 'Invalid JSON payload on stdin.' };
  }
  const parsed = ExternalDeliveryPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: 'Invalid external delivery payload.' };
  }
  const payload = parsed.data;
  const env = options.env ?? process.env;
  const sessionId =
    trimNonEmpty(options.session) ??
    trimNonEmpty(payload.session) ??
    trimNonEmpty(env.LODY_SESSION_ID);
  if (!sessionId) {
    return {
      ok: false,
      error: 'Missing session ID in --session, payload.session, or LODY_SESSION_ID.',
    };
  }

  const wakeMessage = payload.wakeMessage ?? payload.message;
  if (typeof wakeMessage !== 'string' || wakeMessage.trim().length === 0) {
    return { ok: false, error: 'Missing non-empty wakeMessage or message in delivery payload.' };
  }

  const label = trimNonEmpty(options.label, 256) ?? trimNonEmpty(payload.label, 256);
  const artifact = trimNonEmpty(payload.artifact, 256);
  const eventType = trimNonEmpty(payload.type, 256);
  const dedupeKey =
    payload.event !== undefined
      ? buildExternalDeliveryDedupeKey({
          source: options.source,
          sessionId,
          artifact,
          eventType,
          wakeMessage,
          event: payload.event,
        })
      : undefined;

  const metadata =
    label || artifact || eventType
      ? {
          ...(label ? { label } : {}),
          ...(artifact ? { artifact } : {}),
          ...(eventType ? { eventType } : {}),
        }
      : undefined;

  const validated = SessionInboxDeliverRequestSchema.safeParse({
    source: options.source,
    sessionId,
    message: wakeMessage,
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(metadata ? { metadata } : {}),
  });
  if (!validated.success) {
    return { ok: false, error: validated.error.issues[0]?.message ?? 'Invalid delivery request.' };
  }
  return { ok: true, request: validated.data };
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      throw new Error(`Delivery payload exceeds ${MAX_STDIN_BYTES} bytes.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function classifyIpcFailureReason(error: IpcError): string {
  switch (error._tag) {
    case 'IpcConnectError':
      return 'daemon_unavailable';
    case 'IpcTimeoutError':
      return 'daemon_busy';
    case 'IpcProtocolError':
      return error.status !== undefined && error.status >= 500
        ? 'daemon_busy'
        : 'daemon_ipc_failed';
  }
}

/**
 * Deliver an external host event over the local control Unix socket without modifying
 * the host's wake message. Exits 0 on `queued` (including deduplicated retries), 1 on
 * transient `retry` or invalid input, and 10 (`SESSION_INBOX_UNSUBSCRIBE_EXIT_CODE`) on `unsubscribe`.
 */
export async function executeSessionInboxDeliver(
  options: SessionInboxDeliverCliOptions,
  deps: SessionInboxDeliverCliDeps = {}
): Promise<SessionInboxDeliverCliResult> {
  const rawSource = trimNonEmpty(options.source) ?? DEFAULT_SESSION_INBOX_DELIVER_SOURCE;
  const parsedSource = SessionInboxDeliverSourceSchema.safeParse(rawSource);
  if (!parsedSource.success) {
    return {
      exitCode: 1,
      stderr: `Invalid delivery source: ${rawSource}. Expected a lowercase slug (e.g. external).\n`,
    };
  }

  let rawStdin: string;
  try {
    rawStdin = await (deps.readStdin ?? readProcessStdin)();
  } catch (error) {
    return {
      exitCode: 1,
      stderr: `${error instanceof Error ? error.message : String(error)}\n`,
    };
  }

  const parsed = parseExternalDeliveryPayload(rawStdin, {
    source: parsedSource.data,
    label: options.label,
    session: options.session,
    env: deps.env,
  });
  if (!parsed.ok) {
    return { exitCode: 1, stderr: `${parsed.error}\n` };
  }

  const ipcResult = await Effect.runPromise(
    makeLocalControlClientAuto({ socketPath: trimNonEmpty(options.socket) })
      .sessionInboxDeliver(parsed.request, {
        timeoutMs: options.timeoutMs ?? DEFAULT_INBOX_DELIVER_IPC_TIMEOUT_MS,
      })
      .pipe(Effect.result)
  );
  if (ipcResult._tag === 'Failure') {
    const reason = classifyIpcFailureReason(ipcResult.failure);
    return { exitCode: 1, stdout: `${JSON.stringify({ status: 'retry', reason })}\n` };
  }

  const response: SessionInboxDeliverResponse = ipcResult.success;
  const exitCode =
    response.status === 'queued'
      ? 0
      : response.status === 'unsubscribe'
        ? SESSION_INBOX_UNSUBSCRIBE_EXIT_CODE
        : 1;
  return { exitCode, stdout: `${JSON.stringify(response)}\n` };
}

const sessionInboxDeliverCommand = new Command('deliver')
  .description('Deliver an external host event into a Session Inbox as queued input')
  .option(
    '--source <source>',
    'External source identifier (lowercase slug)',
    DEFAULT_SESSION_INBOX_DELIVER_SOURCE
  )
  .option('--label <label>', 'Optional display label for the external sender')
  .option(
    '--session <sessionId>',
    'Target Session ID (defaults to payload.session or LODY_SESSION_ID)'
  )
  .option('--socket <path>', 'Local daemon control socket path')
  .action(async (options: SessionInboxDeliverCliOptions) => {
    const result = await executeSessionInboxDeliver(options);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  });

export const sessionInboxCommand = new Command('inbox')
  .description('Deliver external input to a Session Inbox')
  .addCommand(sessionInboxDeliverCommand);

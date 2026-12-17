import { z } from 'zod';

/**
 * The native engine diagnostics a desktop attaches to a bug report
 * (`POST /api/bug-reports/native-diagnostics`). Encrypted workspaces accept this
 * attachment and no other, so the shape admits only counts, whole minutes since
 * the report, enumerated states and short codes: no IDs, URLs, paths, absolute
 * times or free text. Unknown fields are rejected.
 */
const count = z.number().int().min(0).max(1_000_000_000);
const minutesAgo = z.number().int().min(0).max(10_000_000);
const code = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[a-z0-9_.:-]+$/i);

export const NATIVE_ENGINE_EVENT_KINDS = [
  'hostLaunch',
  'hostTakeover',
  'hostDisconnect',
  'hostReconnect',
  'hostStall',
  'migrationFailure',
  'writeBackFailure',
] as const;

const event = z.strictObject({ count, minutesAgo: z.array(minutesAgo).max(5) });

/**
 * The class of a remote's last error, classified on the device from the
 * engine's text, which is never sent: an untrusted TLS certificate, a network
 * failure, a refused credential, a server failure, or anything else.
 */
export const NATIVE_REMOTE_ERROR_CLASSES = [
  'tls_untrusted',
  'network',
  'auth',
  'server',
  'other',
] as const;

export const NativeEngineDiagnosticsSchema = z.strictObject({
  version: z.literal(1),
  switch: z.strictObject({
    workspaceMeta: z.boolean(),
    encrypted: z.boolean(),
    source: z.enum(['remote', 'environment', 'setting', 'default']),
  }),
  engine: z.strictObject({ version: code(64), build: code(64), protocolVersion: count }).optional(),
  connection: z.enum(['connected', 'reconnecting', 'closed']).optional(),
  events: z.strictObject(
    Object.fromEntries(NATIVE_ENGINE_EVENT_KINDS.map((kind) => [kind, event.optional()])) as Record<
      (typeof NATIVE_ENGINE_EVENT_KINDS)[number],
      z.ZodOptional<typeof event>
    >
  ),
  workspace: z.strictObject({
    attached: z.boolean(),
    liveTransport: z.enum(['sse', 'engine-default', 'none']).optional(),
    remotes: z
      .array(
        z.strictObject({
          health: z.enum([
            'idle',
            'catching_up',
            'current',
            'paused',
            'auth_required',
            'write_denied',
            'protection_blocked',
            'retrying',
          ]),
          pendingOutbox: count,
          unsealedOutbox: count,
          sealedOutbox: count,
          blockedRooms: count,
          blockedOpen: count,
          blockedSeal: count,
          openFailures: count,
          lastErrorClass: z.enum(NATIVE_REMOTE_ERROR_CLASSES).optional(),
          /** Rooms reading this remote live, by the transport each uses. */
          liveRooms: z.strictObject({ websocket: count, sse: count, longPoll: count }).optional(),
          websocketFallbacks: count.optional(),
          websocketReconnects: count.optional(),
          /** Null when the engine has not pulled from or pushed to the remote since it started. */
          lastPullMinutesAgo: minutesAgo.nullable().optional(),
          lastPushMinutesAgo: minutesAgo.nullable().optional(),
        })
      )
      .max(8),
    statusUnavailable: z.literal(true).optional(),
    /** Failed opens of pulled encrypted content since the engine started, by reason. */
    openFailures: z
      .strictObject({
        decryptFailed: count,
        badSignature: count,
        unadmittedWriter: count,
        missingKey: count,
        noProvider: count,
      })
      .optional(),
  }),
  hostLog: z
    .array(
      z.strictObject({
        minutesAgo: minutesAgo.nullable(),
        event: code(32).nullable(),
        closedDescriptors: count.nullable(),
        hardening: z
          .strictObject({
            coreDumpsDisabled: z.boolean().optional(),
            dumpableCleared: z.boolean().optional(),
            platform: code(16).optional(),
            limitations: z.array(code(64)).max(8).optional(),
          })
          .optional(),
      })
    )
    .max(20),
});

export type NativeEngineDiagnostics = z.infer<typeof NativeEngineDiagnosticsSchema>;

/** The serialized attachment is bounded; the server rejects anything larger. */
export const NATIVE_ENGINE_DIAGNOSTICS_MAX_BYTES = 16 * 1024;

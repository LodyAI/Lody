import { setTimeout as pause } from 'node:timers/promises';
import { Data, Effect, Result } from 'effect';
import {
  RemoteMachineDescribeResponseSchema,
  RemoteMachineStatusV2Schema,
  remoteMachineClaimMacV1,
  remoteMachineSummaryV2,
  verifyRemoteMachineCommandV2,
  type RemoteMachineCommandV2,
  type RemoteMachineDescribeResponse,
  type RemoteMachineLocationV2,
} from '@lody/shared/e2ee-remote-pairing';
import { LocalE2eePrepareResponseV2Schema } from '@lody/shared/e2ee-local-pairing';
import { isTransientHttpStatus, isTransportInterruption } from '../cloud-e2ee-errors';
import {
  prepareCliE2eeMachineLegacy,
  activateCliE2eeWorkspaceLegacy,
  retainCliE2eeMachineBootstrapLegacy,
  type CliE2eeRemoteActivation,
} from './workspace-legacy';
import type { CloudE2eePort } from '@lody/platform';

const POLL_MS = 1500;
const KEY_RETRY_MAX_MS = 15_000;
// The approving device sends the key right after approval, so the terminal waits only
// briefly; the managed daemon keeps waiting after that.
const FOREGROUND_KEY_WAIT_MS = 30_000;
const BACKGROUND_KEY_ROUND_MS = 2 * 60_000;
const BACKGROUND_RETRY_BASE_MS = 1_000;
const BACKGROUND_RETRY_MAX_MS = 5 * 60_000;
const FINAL_ACTIVATION_CODES = new Set([
  'e2ee_binding_conflict',
  'e2ee_member_removed',
  'e2ee_device_revoked',
  'e2ee_upgrade_required',
]);
const CLAIM_RETRY_BASE_MS = 1500;
const CLAIM_RETRY_MAX_MS = 15_000;
const CLAIM_RETRY_BUDGET_MS = 60_000;
const CLAIM_RETRY_MAX_ATTEMPTS = 8;

export type FatalPairingCode =
  | 'e2ee_pairing_claimed_by_another_machine'
  | 'e2ee_pairing_expired_create_new_command'
  | 'e2ee_pairing_cancelled_create_new_command'
  | 'e2ee_pairing_conflict_create_new_command'
  | 'e2ee_pairing_conflict'
  | 'e2ee_pairing_superseded_create_new_command'
  | 'e2ee_pairing_invalid_command'
  | 'e2ee_binding_conflict'
  | 'e2ee_member_removed';

export type RetryablePairingCode =
  | 'e2ee_waiting_for_key'
  | 'e2ee_pairing_unavailable_retry_same_command';

export class FatalPairingError extends Data.TaggedError('FatalPairingError')<{
  readonly code: FatalPairingCode;
  readonly cause?: unknown;
}> {
  override get message() {
    return this.code;
  }
}

export class RetryablePairingError extends Data.TaggedError('RetryablePairingError')<{
  readonly code: RetryablePairingCode;
  readonly cause?: unknown;
}> {
  override get message() {
    return this.code;
  }
}

function classifyClaimError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return error;
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') {
      return isTransientHttpStatus(status)
        ? new RetryablePairingError({
            code: 'e2ee_pairing_unavailable_retry_same_command',
            cause: error,
          })
        : error;
    }
  }
  if (error instanceof TypeError || (error instanceof Error && isTransportInterruption(error))) {
    return new RetryablePairingError({
      code: 'e2ee_pairing_unavailable_retry_same_command',
      cause: error,
    });
  }
  return error;
}

const retryBounded = <A>(
  work: (remainingMs: number) => Effect.Effect<A, unknown>,
  opts: {
    baseMs: number;
    maxMs: number;
    budgetMs: number;
    maxAttempts?: number;
    timeoutCode: RetryablePairingCode;
    now: () => number;
    signal: AbortSignal;
    wait: (signal: AbortSignal, delayMs: number) => Promise<void>;
    onRetry?: (error: RetryablePairingError) => void;
  }
): Effect.Effect<A, unknown> =>
  Effect.gen(function* () {
    const deadline = opts.now() + opts.budgetMs;
    let delayMs = opts.baseMs;
    let attempts = 0;
    let lastError: unknown;
    for (;;) {
      opts.signal.throwIfAborted();
      const remainingBefore = deadline - opts.now();
      if (remainingBefore <= 0) {
        return yield* Effect.fail(
          lastError ?? new RetryablePairingError({ code: opts.timeoutCode })
        );
      }
      const attempt = yield* Effect.result(work(remainingBefore));
      if (Result.isSuccess(attempt)) return attempt.success;
      const error = attempt.failure;
      opts.signal.throwIfAborted();
      if (!(error instanceof RetryablePairingError)) return yield* Effect.fail(error);
      lastError = error.cause ?? error;
      attempts += 1;
      const remainingAfter = deadline - opts.now();
      if (remainingAfter <= 0 || (opts.maxAttempts !== undefined && attempts >= opts.maxAttempts)) {
        return yield* Effect.fail(lastError);
      }
      opts.onRetry?.(error);
      yield* Effect.tryPromise({
        try: () => opts.wait(opts.signal, Math.min(delayMs, remainingAfter)),
        catch: (cause) => cause,
      });
      delayMs = Math.min(delayMs * 2, opts.maxMs);
    }
  });

/**
 * Verify the executable command (formats-v1 §16.1, `version: 2`) before any custody access or
 * network operation: its approver's P-384 signature over the pins. Whether that deviceId and key
 * are a current personal device of the member, and the checkpoint pin, are checked against the
 * history this machine verifies from the genesis hash once it is admitted.
 */
export async function decodeRemoteMachineOffer(encoded: string): Promise<RemoteMachineCommandV2> {
  if (encoded.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(encoded))
    throw new FatalPairingError({ code: 'e2ee_pairing_invalid_command' });
  let input: unknown;
  try {
    input = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch (cause) {
    throw new FatalPairingError({ code: 'e2ee_pairing_invalid_command', cause });
  }
  const offer = await Effect.runPromise(verifyRemoteMachineCommandV2(input));
  if (!offer) throw new FatalPairingError({ code: 'e2ee_pairing_invalid_command' });
  return offer;
}

/** Command-owned facade over the existing custody and activation owners. No account login/key is created. */
export async function pairRemoteMachineLegacy(options: {
  encodedOffer: string;
  machineId: string;
  cloud: CloudE2eePort;
  signal: AbortSignal;
  claim: (originalBody: string, signal: AbortSignal) => Promise<unknown>;
  describe?: (body: string, signal: AbortSignal) => Promise<RemoteMachineDescribeResponse | null>;
  show: (value: {
    summary: string;
    protection: 'os-keystore' | 'file';
    workspaceName?: string | null;
    accountEmail?: string | null;
    expiresAt?: number;
    location?: RemoteMachineLocationV2 | null;
    status: string;
  }) => void;
  wait?: (signal: AbortSignal, delayMs: number) => Promise<void>;
  now?: () => number;
}) {
  const wait = options.wait ?? ((signal, delayMs) => pause(delayMs, undefined, { signal }));
  const now = options.now ?? Date.now;
  const offer = await decodeRemoteMachineOffer(options.encodedOffer);
  let workspaceName: string | null = null;
  let accountEmail: string | null = null;
  if (options.describe) {
    try {
      const described = await options.describe(
        JSON.stringify({
          workspaceId: offer.workspaceId,
          pairingSessionId: offer.pairingSessionId,
          token: offer.token,
        }),
        options.signal
      );
      const checked = RemoteMachineDescribeResponseSchema.safeParse(described);
      if (checked.success && checked.data.pairingSessionId === offer.pairingSessionId) {
        workspaceName = checked.data.workspaceName;
        accountEmail = checked.data.accountEmail;
      }
    } catch {
      // Best-effort display metadata only; claim remains authoritative.
    }
  }
  options.signal.throwIfAborted();
  const prepared = await prepareCliE2eeMachineLegacy({
    machineId: options.machineId,
    accountId: offer.accountId,
    workspaceId: offer.workspaceId,
    genesisHash: offer.genesisHash,
    approverDeviceId: offer.approverDeviceId,
    approverSigningPublicKey: offer.approverSigningPublicKey,
    checkpointPosition: offer.checkpointPosition,
    checkpointHash: offer.checkpointHash,
    membershipId: offer.membershipId,
    pairingSessionId: offer.pairingSessionId,
    cloud: options.cloud,
  });
  if ('superseded' in prepared)
    throw new FatalPairingError({ code: 'e2ee_pairing_superseded_create_new_command' });
  const material = LocalE2eePrepareResponseV2Schema.parse({
    ...prepared,
    machineId: options.machineId,
    ok: true,
    type: 'prepare',
  });
  const summary = await remoteMachineSummaryV2(offer, material);
  const claimMac = offer.claimSecret
    ? await remoteMachineClaimMacV1({
        claimSecret: offer.claimSecret,
        pairingSessionId: offer.pairingSessionId,
        genesisHash: offer.genesisHash,
        material,
      })
    : undefined;
  const displayMeta = {
    summary,
    protection: material.protection,
    workspaceName,
    accountEmail,
    expiresAt: offer.expiresAt,
  };
  options.show({ ...displayMeta, status: 'connecting' });
  const body = JSON.stringify({
    workspaceId: offer.workspaceId,
    pairingSessionId: offer.pairingSessionId,
    token: offer.token,
    material,
    includeDetails: true,
    ...(claimMac ? { claimMac } : {}),
  });

  return Effect.runPromise(
    Effect.gen(function* () {
      for (;;) {
        options.signal.throwIfAborted();
        const rawStatus = yield* retryBounded(
          () =>
            Effect.tryPromise({
              try: () => options.claim(body, options.signal),
              catch: (error) => classifyClaimError(error, options.signal),
            }),
          {
            baseMs: CLAIM_RETRY_BASE_MS,
            maxMs: CLAIM_RETRY_MAX_MS,
            budgetMs: CLAIM_RETRY_BUDGET_MS,
            maxAttempts: CLAIM_RETRY_MAX_ATTEMPTS,
            timeoutCode: 'e2ee_pairing_unavailable_retry_same_command',
            now,
            signal: options.signal,
            wait,
            onRetry: () => options.show({ ...displayMeta, status: 'retrying' }),
          }
        );
        const status = RemoteMachineStatusV2Schema.parse(rawStatus);
        if (status.pairingSessionId !== offer.pairingSessionId)
          return yield* Effect.fail(new FatalPairingError({ code: 'e2ee_pairing_conflict' }));
        // Another machine's claim on the same command, before or after ours; never admit it.
        if (
          (status.material && JSON.stringify(status.material) !== JSON.stringify(material)) ||
          (status.status === 'conflict' && status.noAdmissionReserved === true)
        )
          return yield* Effect.fail(
            new FatalPairingError({ code: 'e2ee_pairing_claimed_by_another_machine' })
          );
        options.show({
          ...displayMeta,
          expiresAt: status.expiresAt,
          location: status.location,
          status: status.status,
        });
        if (
          status.status === 'cancelled' ||
          status.status === 'expired' ||
          status.status === 'conflict'
        )
          return yield* Effect.fail(
            new FatalPairingError({
              code: `e2ee_pairing_${status.status}_create_new_command`,
            })
          );
        if (status.status === 'admitted' || status.status === 'ready') {
          yield* Effect.tryPromise({
            try: () =>
              retainCliE2eeMachineBootstrapLegacy(
                {
                  accountId: offer.accountId,
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  deviceId: material.deviceId,
                  machineId: options.machineId,
                  deploymentUrl: offer.deploymentUrl,
                  ingressUrl: offer.ingressUrl,
                },
                { pendingPairingSessionId: offer.pairingSessionId }
              ),
            catch: (cause) => cause,
          });
          options.signal.throwIfAborted();
          const activation = yield* Effect.result(
            retryBounded(
              (remainingMs) =>
                Effect.tryPromise({
                  try: () =>
                    activateCliE2eeWorkspaceLegacy({
                      accountId: offer.accountId,
                      workspaceId: offer.workspaceId,
                      genesisHash: offer.genesisHash,
                      pairingSessionId: offer.pairingSessionId,
                      approverDeviceId: offer.approverDeviceId,
                      approverSigningPublicKey: offer.approverSigningPublicKey,
                      expectedDeviceId: material.deviceId,
                      checkpointPosition: offer.checkpointPosition,
                      checkpointHash: offer.checkpointHash,
                      cloud: options.cloud,
                      onUnavailable: () => undefined,
                      signal: options.signal,
                      timeoutMs: remainingMs,
                      now,
                    }),
                  catch: (error) =>
                    error instanceof Error && error.message === 'e2ee_waiting_for_key'
                      ? new RetryablePairingError({ code: 'e2ee_waiting_for_key', cause: error })
                      : error,
                }),
              {
                baseMs: POLL_MS,
                maxMs: KEY_RETRY_MAX_MS,
                budgetMs: FOREGROUND_KEY_WAIT_MS,
                timeoutCode: 'e2ee_waiting_for_key',
                now,
                signal: options.signal,
                wait,
                onRetry: () =>
                  options.show({
                    ...displayMeta,
                    expiresAt: status.expiresAt,
                    location: status.location,
                    status: 'waiting-for-key',
                  }),
              }
            )
          );
          options.signal.throwIfAborted();
          const failureCode = Result.isFailure(activation)
            ? activation.failure instanceof Error
              ? activation.failure.message
              : 'unknown'
            : null;
          if (Result.isFailure(activation) && FINAL_ACTIVATION_CODES.has(failureCode ?? ''))
            return yield* Effect.fail(activation.failure);
          return {
            reference: `${offer.accountId}/${offer.workspaceId}`,
            workspaceId: offer.workspaceId,
            workspaceName,
            accountEmail,
            machineId: options.machineId,
            summary,
            keyInstalled: failureCode === null,
            retryingAfterError: failureCode !== null && failureCode !== 'e2ee_waiting_for_key',
          };
        }
        yield* Effect.tryPromise({
          try: () => wait(options.signal, POLL_MS),
          catch: (cause) => cause,
        });
      }
    })
  );
}

/**
 * The daemon's side of an admitted remote pairing: repeat bounded activation rounds until
 * the approving device (or any approved desktop holding the key) delivers the current
 * key. A missing key or a transient failure never ends the wait; only `signal` does.
 * Returns `stopped` with the code when activation can never succeed for this identity.
 */
export async function finishRemoteMachineActivation(options: {
  activation: CliE2eeRemoteActivation;
  cloud: CloudE2eePort;
  signal: AbortSignal;
  onRetry?: (code: string, delayMs: number) => void;
  wait?: (signal: AbortSignal, delayMs: number) => Promise<void>;
  now?: () => number;
}): Promise<{ status: 'installed' } | { status: 'stopped'; code: string }> {
  const wait = options.wait ?? ((signal, delayMs) => pause(delayMs, undefined, { signal }));
  let delayMs = BACKGROUND_RETRY_BASE_MS;
  for (;;) {
    options.signal.throwIfAborted();
    try {
      await activateCliE2eeWorkspaceLegacy({
        ...options.activation,
        cloud: options.cloud,
        onUnavailable: () => undefined,
        signal: options.signal,
        timeoutMs: BACKGROUND_KEY_ROUND_MS,
        ...(options.now ? { now: options.now } : {}),
      });
      return { status: 'installed' };
    } catch (error) {
      options.signal.throwIfAborted();
      const code = error instanceof Error ? error.message : '';
      if (FINAL_ACTIVATION_CODES.has(code)) return { status: 'stopped', code };
      options.onRetry?.(code || 'unknown', delayMs);
    }
    await wait(options.signal, delayMs);
    delayMs = Math.min(delayMs * 2, BACKGROUND_RETRY_MAX_MS);
  }
}

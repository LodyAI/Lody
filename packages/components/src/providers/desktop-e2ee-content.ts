import { e2eeAccessLoss, type E2eeAccessLoss } from '../lib/e2ee-member-removal';
import { clientLossEffects } from '../lib/e2ee-client-loss-effects';
import { personalHostFailureCode } from '../lib/e2ee-control-failure';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import type { E2eeContentRoom, E2eeRuntimeStatus, E2eeWorkspaceRuntime } from '@lody/platform';
import {
  createLoroStreamsTokenProviderLegacy,
  getLoroSessionHistoryStreamId,
  LoroStreamsTokenRequestSchema,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionGcEncryptedTokenResult } from '@lody/shared/session-stream-gc';
import {
  encryptedRoostHistoryRoom,
  encryptedWorkspaceNamespace,
  encryptedWorkspaceResolver,
  createWorkspaceEpochTransitionLegacy,
  type WorkspaceEpochPhase,
  type WorkspaceStreamsContent,
} from '@lody/shared/workspace-streams-content';

const NO_TOKEN_STORAGE = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

/**
 * Settles with `work`, or rejects with the first abort reason. The caller abandons
 * an uncancellable host call; its late result or rejection is handled and dropped.
 */
function untilAborted<A>(
  work: Promise<A>,
  signals: ReadonlyArray<AbortSignal | null | undefined>
): Promise<A> {
  const owned = signals.filter((signal): signal is AbortSignal => signal != null);
  return new Promise<A>((resolve, reject) => {
    const detach = () => {
      for (const signal of owned) signal.removeEventListener('abort', onAbort);
    };
    function onAbort(this: AbortSignal) {
      detach();
      reject(this.reason);
    }
    const aborted = owned.find((signal) => signal.aborted);
    if (aborted) {
      work.catch(() => {});
      reject(aborted.reason);
      return;
    }
    for (const signal of owned) signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        detach();
        resolve(value);
      },
      (error) => {
        detach();
        reject(error);
      }
    );
  });
}

/**
 * Upper bound on waiting for this device's key to an epoch its verified ledger already
 * holds (a rotation not received yet). One reception, then one retry of the open.
 */
export const KEY_PENDING_WAIT_MS = 30_000;
/**
 * Minimum spacing between pending-key receptions of one workspace content. A frame the
 * ledger has not caught up with (Streams ahead of the ledger feed) also reads as pending,
 * so a peer streaming unverifiable frames could otherwise drive a refresh per frame; with
 * this spacing it costs at most one ledger/key refresh per interval. Waiting reads join the
 * next reception, still inside {@link KEY_PENDING_WAIT_MS}.
 */
export const KEY_PENDING_REFRESH_INTERVAL_MS = 3_000;
const keyPending = (error: unknown) =>
  // A portable host reports its typed failure; the desktop its exact IPC result.
  personalHostFailureCode(error) === 'key-pending' ||
  (error instanceof Error &&
    /^(?:Error invoking remote method 'e2ee[.:]openContent': Error: )?e2ee_key-pending$/.test(
      error.message
    ));

/** Shared purpose-bound providers. Keys and credentials stay inside the injected host runtime. */
export function createE2eeContent(input: {
  runtime: E2eeWorkspaceRuntime;
  workspaceId: string;
  genesisHash: string;
  epoch: number;
  authToken: () => string | null | undefined;
  rotationRequired?: boolean;
  /** `seal` marks an explicit exhausted/unavailable-grace failure with verified missing-current-key status. */
  onKeyUpdateRequired?: (source?: 'seal' | 'seal-complete') => void;
  /** Credential-authenticated member removal or revocation of this device. */
  onMemberRemoved?: (reason: E2eeAccessLoss) => void;
  onPhase?: (phase: WorkspaceEpochPhase) => void;
  /** A timed-out key installation settled; the owner runs a fresh refresh/transition. */
  onLateInstallation?: () => void;
  /** Optional token prefetched in parallel with native.open; still validated here after open. */
  prefetchedStreamsToken?: Promise<Awaited<
    ReturnType<E2eeWorkspaceRuntime['contentStreamsToken']>
  > | null>;
}) {
  if (!/^[0-9a-f]{64}$/.test(input.genesisHash)) throw new Error('e2ee_invalid_genesis');
  let prefetchedToken = input.prefetchedStreamsToken;
  let bucketId: string | null = null;
  let statusEpoch = input.epoch;
  let statusRotationRequired = Boolean(input.rotationRequired);
  let currentKeyMissing = false;
  let pendingSealKeyUpdate = false;
  let metaOpenFailureSeq = 0;
  let metaOpenClearedSeq = 0;
  let lost: E2eeAccessLoss | null = null,
    closed = false;
  // Close and access loss abort a pending key wait; the room never outlives its owner.
  const stopped = new AbortController();
  const assertOpen = () => {
    if (closed || lost) throw new Error('e2ee_closed');
  };
  const withinContent = async <A>(work: () => Promise<A>): Promise<A> => {
    assertOpen();
    const value = await work();
    assertOpen();
    return value;
  };
  const observeRemoval = (error: unknown) => {
    const reason = e2eeAccessLoss(error);
    if (!reason) return false;
    if (!lost) {
      lost = reason;
      stopped.abort(new Error('e2ee_closed'));
      setMemberRole(null);
      try {
        input.onMemberRemoved?.(reason);
      } catch {
        /* Retirement never holds the token request. */
      }
    }
    return true;
  };
  // E2E-only: absent outside an automation window whose main registered the probe.
  const effects = clientLossEffects(input.workspaceId);
  // One shared reception for every open waiting on a not-yet-received key.
  let reception: Promise<void> | undefined;
  let lastReception: number | undefined;
  const receiveKey = () =>
    (reception ??= (async () => {
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new Error('e2ee_key_pending_timeout')),
        KEY_PENDING_WAIT_MS
      );
      let spacing: ReturnType<typeof setTimeout> | undefined;
      try {
        // Clamped: a wall clock moved backwards never stretches the spacing.
        const wait =
          lastReception === undefined
            ? 0
            : Math.min(
                KEY_PENDING_REFRESH_INTERVAL_MS,
                lastReception + KEY_PENDING_REFRESH_INTERVAL_MS - Date.now()
              );
        if (wait > 0)
          await untilAborted(
            new Promise<void>((resolve) => {
              spacing = setTimeout(resolve, wait);
            }),
            [stopped.signal, deadline.signal]
          );
      } catch (error) {
        clearTimeout(spacing);
        clearTimeout(timer);
        throw error;
      }
      try {
        // Both hosts receive and install only this device's key; omitted options would
        // skip the key round on a portable host.
        const refreshed = await untilAborted(
          input.runtime.refresh(input.workspaceId, { keyMode: 'receive' }),
          [stopped.signal, deadline.signal]
        );
        if (refreshed && !closed && !lost) {
          updateStatus(refreshed);
        }
      } catch (error) {
        if (observeRemoval(error) || stopped.signal.aborted || deadline.signal.aborted) throw error;
        // A failed round can still have installed the key (e.g. from a staged
        // group); the single retry below decides.
      } finally {
        lastReception = Date.now();
        clearTimeout(timer);
      }
    })().finally(() => {
      reception = undefined;
    }));
  const tokens = new Set<ReturnType<typeof createLoroStreamsTokenProviderLegacy>>();
  const epochReadyListeners = new Set<() => void>();
  const notifyEpochReady = () => {
    for (const listener of [...epochReadyListeners]) {
      try {
        listener();
      } catch {
        /* Observational only. */
      }
    }
  };
  let sawPendingOpen = false;
  let lastPhase: WorkspaceEpochPhase | 'initial-non-ready' = input.rotationRequired
    ? 'initial-non-ready'
    : 'ready';
  let lastReadyEpoch = input.epoch;
  const transition = createWorkspaceEpochTransitionLegacy({
    epoch: input.epoch,
    rotationRequired: input.rotationRequired,
    onPhase: (phase) => {
      const previousPhase = lastPhase;
      lastPhase = phase;
      const currentEpoch = transition.epoch();
      if (phase === 'ready' && (previousPhase !== 'ready' || currentEpoch !== lastReadyEpoch)) {
        lastReadyEpoch = currentEpoch;
        sawPendingOpen = false;
        for (const token of tokens) token.invalidate();
        notifyEpochReady();
      }
      input.onPhase?.(phase);
      if (phase !== 'ready' && phase !== 'closed') input.onKeyUpdateRequired?.();
    },
    onLateInstallation: () => {
      if (closed || lost) return;
      if (input.onLateInstallation) {
        input.onLateInstallation();
        return;
      }
      if (transition.needsUpdate() && typeof input.runtime.status === 'function') {
        void transition
          .transition({
            install: () => input.runtime.status(input.workspaceId),
          })
          .catch(() => {});
      }
    },
  });
  // Display gate only. Missing or unverified roles read as `read`; the receiving
  // machine still applies its own ledger check to every signed request.
  let memberRole: E2eeRuntimeStatus['memberRole'] = null;
  let notifiedMemberRole: E2eeRuntimeStatus['memberRole'] = null;
  const roleListeners = new Set<() => void>();
  const verifiedMemberRole = () => (!closed && !lost ? (memberRole ?? null) : null);
  const codeCollabRole = (): 'read' | 'write' =>
    !closed && !lost && memberRole && memberRole !== 'guest' ? 'write' : 'read';
  const setMemberRole = (next: E2eeRuntimeStatus['memberRole']) => {
    memberRole = next;
    const effective = verifiedMemberRole();
    if (effective === notifiedMemberRole) return;
    notifiedMemberRole = effective;
    for (const listener of [...roleListeners]) {
      try {
        listener();
      } catch {
        /* Observational only. */
      }
    }
  };
  const settleTransition = (status: {
    epoch: number;
    rotationRequired: boolean;
    hasCurrentKey: true;
  }) => {
    if (closed || lost || !transition.needsUpdate()) return;
    void transition
      .transition({
        install: async () => status,
      })
      .catch(() => {});
  };
  const updateStatus = (status: {
    epoch: number;
    rotationRequired: boolean;
    hasCurrentKey?: boolean;
    memberRole?: E2eeRuntimeStatus['memberRole'];
  }) => {
    if (closed) return;
    const wasKeyMissing = currentKeyMissing;
    const previousStatusEpoch = statusEpoch;
    if (status.epoch >= statusEpoch) {
      statusEpoch = status.epoch;
      statusRotationRequired = status.rotationRequired;
      currentKeyMissing = status.hasCurrentKey === false;
    }
    setMemberRole(status.memberRole ?? null);
    const epochBeforeObserve = lastReadyEpoch;
    const phaseBeforeObserve = lastPhase;
    transition.observe({ ...status, hasCurrentKey: status.hasCurrentKey ?? false });
    const shouldSettleTransition =
      !lost &&
      !currentKeyMissing &&
      status.hasCurrentKey === true &&
      transition.needsUpdate() &&
      (transition.phase() === 'waiting-key' || transition.phase() === 'failed');
    if (shouldSettleTransition) {
      settleTransition({
        epoch: status.epoch,
        rotationRequired: status.rotationRequired,
        hasCurrentKey: true,
      });
    } else if (transition.needsUpdate()) {
      input.onKeyUpdateRequired?.();
    }
    if (
      (wasKeyMissing || sawPendingOpen) &&
      status.hasCurrentKey === true &&
      status.epoch >= previousStatusEpoch &&
      transition.phase() === 'ready' &&
      phaseBeforeObserve === 'ready' &&
      lastReadyEpoch === epochBeforeObserve
    ) {
      sawPendingOpen = false;
      notifyEpochReady();
    }
  };
  const createRoomProvider = (room: E2eeContentRoom): PayloadProtectionProvider =>
    transition.provider(
      (epoch) =>
        ({
          maxSealOverheadBytes: 4096,
          seal: async (request) => {
            if (lost) return Promise.reject(new Error(lost));
            if (room.kind === 'roost' && request.context.kind === 'snapshot') {
              return Promise.reject(new Error('e2ee_invalid-input'));
            }
            const header = new Uint8Array([request.context.kind === 'snapshot' ? 4 : 3]);
            const additionalData = request.additionalData(header);
            const seal = () =>
              input.runtime.seal(input.workspaceId, {
                epoch,
                room,
                context: request.context,
                plaintext: request.plaintext,
                additionalData,
              });
            try {
              const value = await (effects ? effects.track('write', seal) : seal());
              if (
                currentKeyMissing ||
                pendingSealKeyUpdate ||
                transition.needsUpdate() ||
                transition.phase() !== 'ready'
              ) {
                pendingSealKeyUpdate = false;
                try {
                  input.onKeyUpdateRequired?.('seal-complete');
                } catch {
                  /* A notice cannot turn a completed save into a failure. */
                }
              }
              if (!closed && !lost && !currentKeyMissing && transition.needsUpdate()) {
                settleTransition({
                  epoch: statusEpoch,
                  rotationRequired: statusRotationRequired,
                  hasCurrentKey: true,
                });
              }
              return value;
            } catch (error) {
              if (
                !closed &&
                !lost &&
                !e2eeAccessLoss(error) &&
                ((error instanceof Error &&
                  /^(?:Error invoking remote method 'e2ee[.:]seal': Error: )?e2ee_key-update-required$/.test(
                    error.message
                  )) ||
                  (typeof error === 'object' &&
                    error !== null &&
                    'code' in error &&
                    error.code === 'key-update-required'))
              ) {
                pendingSealKeyUpdate = true;
                try {
                  input.onKeyUpdateRequired?.('seal');
                } catch {
                  /* Observation must not replace the failed save or alter its retry. */
                }
                if (typeof input.runtime.refresh === 'function') {
                  void receiveKey().catch(() => {});
                }
              }
              throw error;
            }
          },
          open: async (request) => {
            if (room.kind === 'roost' && request.context.kind === 'snapshot') {
              return Promise.reject(new Error('e2ee_invalid-input'));
            }
            const open = () => input.runtime.openContent(input.workspaceId, { room, ...request });
            const read = () => (effects ? effects.track('read', open) : open());
            try {
              return await read();
            } catch (error) {
              // Only verified missing-key answers wait; all other failures stay terminal.
              if (closed || lost || !keyPending(error)) {
                if (room.kind === 'meta') metaOpenFailureSeq += 1;
                throw error;
              }
              await receiveKey();
              assertOpen();
              try {
                return await read();
              } catch (retryError) {
                if (room.kind === 'meta') metaOpenFailureSeq += 1;
                if (!closed && !lost && keyPending(retryError)) {
                  sawPendingOpen = true;
                }
                throw retryError;
              }
            }
          },
        }) satisfies PayloadProtectionProvider
    );
  const resolveRoost = (sessionId: SessionId): PayloadProtectionProvider => {
    const workspaceId = input.workspaceId as WorkspaceId;
    encryptedRoostHistoryRoom(workspaceId, sessionId);
    return createRoomProvider({
      kind: 'roost',
      streamId: getLoroSessionHistoryStreamId(workspaceId, sessionId),
    });
  };
  const content: WorkspaceStreamsContent = {
    mode: 'protected',
    namespace: encryptedWorkspaceNamespace(input.genesisHash),
    snapshotUpload: {
      // SDK schedules only after local writes, suppresses a competing writer
      // until maxBytesSinceRemoteSnapshot, and checks the remote snapshot before exporting a new one.
      canUpload: () => !closed && !lost && transition.phase() !== 'closed',
      debounceMs: 30_000,
      minBytesSinceRemoteSnapshot: 1024 * 1024,
      maxBytesSinceRemoteSnapshot: 4 * 1024 * 1024,
    },
    resolve: encryptedWorkspaceResolver(input.workspaceId, (room) => createRoomProvider(room)),
  };
  const makeTokenProvider = (signal: AbortSignal, rpcOnly = false) => {
    assertOpen();
    const token = createLoroStreamsTokenProviderLegacy({
      // All requests terminate in the native capability below. This URL is
      // just the existing token kernel's local route identity.
      endpoint: `https://e2ee.invalid/${rpcOnly ? 'rpc-token' : 'content-token'}/${transition.epoch()}`,
      workspaceId: input.workspaceId,
      authToken: input.authToken,
      // Never hydrate a stored token: each provider must obtain its bucket from
      // the host, and every mint re-checks the host's current admission.
      storage: NO_TOKEN_STORAGE,
      fetchImpl: async (_url, init) => {
        // No native combined-signal API is needed (AbortSignal.any is optional).
        // The host call is an Electron IPC invoke with no cancellation channel and
        // can queue behind other account work longer than the token kernel's
        // release bound. On abort this adapter therefore settles at once and
        // abandons the host answer: no token, bucket or storage write leaves it.
        const assertActive = () => {
          assertOpen();
          signal.throwIfAborted();
          init?.signal?.throwIfAborted();
        };
        assertActive();
        const request = LoroStreamsTokenRequestSchema.parse(JSON.parse(String(init?.body)));
        if (request.workspaceId !== input.workspaceId)
          throw new Error('e2ee_content_configuration');
        const prefetched =
          !rpcOnly && !request.rejectedToken && prefetchedToken ? prefetchedToken : undefined;
        if (prefetched) prefetchedToken = undefined;
        const prefetchedResponse = prefetched
          ? await untilAborted(prefetched, [signal, init?.signal])
          : null;
        const response =
          prefetchedResponse ??
          (await untilAborted(
            (rpcOnly
              ? input.runtime.contentStreamsToken(input.workspaceId, request.rejectedToken, true)
              : input.runtime.contentStreamsToken(input.workspaceId, request.rejectedToken)
            ).catch((error) => {
              // Access loss stays observed even when this request was abandoned.
              observeRemoval(error);
              throw error;
            }),
            [signal, init?.signal]
          ));
        assertActive();
        if (
          !response.bucketId ||
          response.bucketId === 'lody' ||
          !response.gatewayBaseUrl ||
          response.expiresIn > 900
        )
          throw new Error('e2ee_content_configuration');
        if (bucketId && bucketId !== response.bucketId)
          throw new Error('e2ee_content_configuration');
        bucketId = response.bucketId;
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    tokens.add(token);
    return {
      ...token,
      invalidate: (reason?: Parameters<typeof token.invalidate>[0]) => {
        if (!closed) token.invalidate(reason);
      },
      getToken: (...args: Parameters<typeof token.getToken>) =>
        withinContent(() => token.getToken(...args)),
      createAuthCallback: () => {
        const authenticate = token.createAuthCallback();
        return (...args: Parameters<typeof authenticate>) =>
          withinContent(() => authenticate(...args));
      },
      close: async () => {
        await token.close();
        tokens.delete(token);
      },
    };
  };
  return {
    content,
    updateStatus,
    transition: transition.transition,
    phase: transition.phase,
    needsUpdate: transition.needsUpdate,
    close: () => {
      closed = true;
      stopped.abort(new Error('e2ee_closed'));
      setMemberRole(null);
      return transition.close();
    },
    e2ee: {
      supportsDispatch: Boolean(
        input.runtime.prepareDispatch && input.runtime.acceptDispatchResponse
      ),
      supportsRpc: Boolean(
        input.runtime.prepareFeatureRpc &&
        input.runtime.acceptFeatureRpcResponse &&
        input.runtime.prepareDispatch &&
        input.runtime.acceptDispatchResponse
      ),
      admitSend: async () => {
        const halted = input.runtime.upgradeHalt
          ? await input.runtime.upgradeHalt(input.workspaceId)
          : ((await input.runtime.status(input.workspaceId)).upgradeRequiredAt ?? null);
        if (halted !== null) throw new Error('e2ee_upgrade-required');
      },
      attachmentToken: () =>
        withinContent(async () => {
          if (lost || transition.phase() === 'closed') throw new Error('e2ee_closed');
          const result = await input.runtime
            .contentStreamsToken(input.workspaceId)
            .catch((error) => {
              observeRemoval(error);
              throw error;
            });
          if (!result.attachmentToken) throw new Error('e2ee_attachment_unavailable');
          return result.attachmentToken;
        }),
      prepareFeatureRpc: (args: import('@lody/shared/e2ee-rpc').E2eeFeatureInput) => {
        if (!input.runtime.prepareFeatureRpc)
          return Promise.reject(new Error('e2ee_rpc_unavailable'));
        return withinContent(() => input.runtime.prepareFeatureRpc!(input.workspaceId, args));
      },
      acceptFeatureRpcResponse: (
        args: import('@lody/shared/e2ee-rpc').E2eeFeatureInput,
        frame: string
      ) => {
        if (!input.runtime.acceptFeatureRpcResponse)
          return Promise.reject(new Error('e2ee_rpc_unavailable'));
        return withinContent(() =>
          input.runtime.acceptFeatureRpcResponse!(input.workspaceId, args, frame)
        );
      },
      prepareDispatch: (
        machineId: string,
        args: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
      ) => {
        if (!input.runtime.prepareDispatch)
          return Promise.reject(new Error('e2ee_rpc_unavailable'));
        return withinContent(() =>
          input.runtime.prepareDispatch!(input.workspaceId, machineId, args)
        );
      },
      signScheduleDeclaration: (
        document: Pick<
          import('@lody/shared').ScheduleDocument,
          'definition' | 'prompt' | 'message'
        >,
        manualRunKey?: string
      ) => {
        if (!input.runtime.signScheduleDeclaration)
          return Promise.reject(new Error('e2ee_signature_unavailable'));
        return withinContent(() =>
          input.runtime.signScheduleDeclaration!(input.workspaceId, document, manualRunKey)
        );
      },
      signForkClaimResolution: (args: {
        readonly targetMachineDeviceIdHex: string;
        readonly conflictSignerDeviceIdHex: string;
        readonly conflictPosition: number;
        readonly localHeadHex: string;
        readonly claimedHeadHex: string;
        readonly requestIdHex?: string;
      }) => {
        if (!input.runtime.signForkClaimResolution)
          return Promise.reject(new Error('e2ee_rpc_unavailable'));
        return withinContent(() => input.runtime.signForkClaimResolution!(input.workspaceId, args));
      },
      signPermissionResponse: (
        args: Parameters<NonNullable<E2eeWorkspaceRuntime['signPermissionResponse']>>[1]
      ) => {
        if (!input.runtime.signPermissionResponse)
          return Promise.reject(new Error('e2ee_signature_unavailable'));
        return withinContent(() => input.runtime.signPermissionResponse!(input.workspaceId, args));
      },
      acceptDispatchResponse: (
        machineId: string,
        args: import('@lody/shared/e2ee-rpc').E2eeDispatchInput,
        frame: string
      ) => {
        if (!input.runtime.acceptDispatchResponse)
          return Promise.reject(new Error('e2ee_rpc_unavailable'));
        return withinContent(() =>
          input.runtime.acceptDispatchResponse!(input.workspaceId, machineId, args, frame)
        );
      },
      ...(input.runtime.irohReady && input.runtime.irohCall
        ? {
            irohPath: (machineId: string) =>
              withinContent(
                () =>
                  input.runtime.irohPath?.(input.workspaceId, machineId) ??
                  Promise.resolve('none' as const)
              ),
            irohReady: (machineId: string) =>
              withinContent(() => input.runtime.irohReady!(input.workspaceId, machineId)),
            irohCall: (
              machineId: string,
              envelope: { id: string; frame: string },
              timeoutMs: number
            ) =>
              withinContent(() =>
                input.runtime.irohCall!(input.workspaceId, machineId, envelope, timeoutMs)
              ),
          }
        : {}),
      memberRole: {
        get: verifiedMemberRole,
        subscribe: (listener: () => void) => {
          roleListeners.add(listener);
          return () => {
            roleListeners.delete(listener);
          };
        },
      },
      codeCollabRole: {
        get: codeCollabRole,
        subscribe: (listener: () => void) => {
          roleListeners.add(listener);
          return () => {
            roleListeners.delete(listener);
          };
        },
      },
      epochReady: {
        subscribe: (listener: () => void) => {
          epochReadyListeners.add(listener);
          return () => {
            epochReadyListeners.delete(listener);
          };
        },
      },
      bucketId: () => bucketId,
      isMetaGcReady: () =>
        !closed &&
        !lost &&
        !currentKeyMissing &&
        metaOpenClearedSeq === metaOpenFailureSeq &&
        !transition.needsUpdate() &&
        transition.phase() === 'ready',
      canAttemptMetaGcRecovery: () =>
        !closed &&
        !lost &&
        !currentKeyMissing &&
        metaOpenClearedSeq < metaOpenFailureSeq &&
        !transition.needsUpdate() &&
        transition.phase() === 'ready',
      beginMetaSync: () => metaOpenFailureSeq,
      completeMetaSync: (startedAtSeq: number) => {
        if (metaOpenFailureSeq === startedAtSeq) {
          metaOpenClearedSeq = startedAtSeq;
        }
      },
      onAbort: (listener: () => void) => {
        if (stopped.signal.aborted) {
          listener();
          return () => {};
        }
        stopped.signal.addEventListener('abort', listener, { once: true });
        return () => {
          stopped.signal.removeEventListener('abort', listener);
        };
      },
      ...(typeof input.runtime.contentStreamGcToken === 'function'
        ? {
            contentStreamGcToken: async (args: {
              readonly rejectedToken?: string;
              readonly signal?: AbortSignal;
            }): Promise<SessionGcEncryptedTokenResult> => {
              if (closed || lost || transition.phase() === 'closed') {
                return { ok: false, kind: 'error', reason: 'e2ee_closed' };
              }
              try {
                const reply = await withinContent(() =>
                  untilAborted(
                    input.runtime.contentStreamGcToken!(input.workspaceId, args.rejectedToken),
                    [stopped.signal, args.signal]
                  )
                );
                if (
                  !reply.bucketId ||
                  reply.bucketId === 'lody' ||
                  reply.bucketId === 'default' ||
                  !reply.gatewayBaseUrl ||
                  reply.expiresIn > 900
                ) {
                  return { ok: false, kind: 'error', reason: 'invalid_encrypted_bucket' };
                }
                return {
                  ok: true,
                  token: reply.token,
                  bucketId: reply.bucketId,
                  gatewayBaseUrl: reply.gatewayBaseUrl,
                  ...(reply.shardHostSuffix !== undefined
                    ? { shardHostSuffix: reply.shardHostSuffix }
                    : {}),
                  expiresIn: reply.expiresIn,
                  expiresAt: reply.expiresAt,
                };
              } catch (error) {
                observeRemoval(error);
                const extractCode = (err: unknown, depth = 0): string | null => {
                  if (depth > 6 || !err || typeof err !== 'object') return null;
                  if ('code' in err && typeof (err as { code?: unknown }).code === 'string') {
                    const code = (err as { code: string }).code;
                    if (code === 'stream_gc_not_enabled' || code === 'e2ee_stream_gc_forbidden') {
                      return code;
                    }
                  }
                  if ('cause' in err) {
                    const nested = extractCode((err as { cause?: unknown }).cause, depth + 1);
                    if (nested) return nested;
                  }
                  if (err instanceof Error) {
                    if (/\bstream_gc_not_enabled\b/.test(err.message)) return 'stream_gc_not_enabled';
                    if (/\be2ee_stream_gc_forbidden\b/.test(err.message))
                      return 'e2ee_stream_gc_forbidden';
                    if (
                      /No handler registered for 'e2ee\.contentStreamGcToken'|IPC channel is not allowed|Could not find public function/.test(
                        err.message
                      )
                    ) {
                      return 'stream_gc_not_enabled';
                    }
                  }
                  return null;
                };
                if (personalHostFailureCode(error) === 'unsupported') {
                  return { ok: false, kind: 'not_enabled', reason: 'stream_gc_not_enabled' };
                }
                const code = extractCode(error);
                if (code === 'stream_gc_not_enabled') {
                  return { ok: false, kind: 'not_enabled', reason: 'stream_gc_not_enabled' };
                }
                if (code === 'e2ee_stream_gc_forbidden') {
                  return { ok: false, kind: 'forbidden', reason: 'e2ee_stream_gc_forbidden' };
                }
                return { ok: false, kind: 'error', reason: 'encrypted_token_error' };
              }
            },
          }
        : {}),
      resolveRoost,
      canReadRetainedPrivateHistory: (id: SessionId) =>
        withinContent(
          async () => (await input.runtime.privateRole?.(input.workspaceId, id)) === 'reader'
        ),
      createTokenProvider: (signal: AbortSignal) => makeTokenProvider(signal),
      createRpcTokenProvider: (signal: AbortSignal) => makeTokenProvider(signal, true),
    },
  };
}

/** Existing desktop import; both platforms use the same content/epoch/token bridge. */
export const createDesktopE2eeContent = createE2eeContent;

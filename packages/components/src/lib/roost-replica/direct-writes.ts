import { StoreError } from '@loro-dev/roost';
import { fromApplicationJson, toApplicationJson } from '@loro-dev/roost/lody-history';
import {
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  type PermissionOutcome,
} from '@lody/shared';
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  hasUnsafePrototypeOrProtoKey,
} from '@lody/shared/e2ee-execution-intent';
import {
  isValidEncryptedProposalOutcomeUpdate,
  isValidRoostDispatchScalars,
  preservesImmutableEncryptedUserFields,
  sanitizeInheritedInvalidRoostFields,
  type SessionEntry,
  type SessionInputAcceptanceResult,
  type SessionTurn,
} from '@lody/shared/session-data';
import type { RoostAcceptedUserTurn } from '../roost-history-replica';
import { LEADER_RPC_TIMEOUT_MS, type SyncChannelMessage } from './channel-rpc';
import { deserializeChannelError, isFatalUploadAckError } from './errors';
import { nudgeLeaderWrites, type LeaderRuntime, type ReplicaCore } from './leader-runtime';
import {
  filterLatestVisibleEntries,
  findMatchingPrimarySegment,
  projectVisibleEntries,
  selectAuthoritativeVisibleEntry,
} from './projection';
import {
  LOCAL_UPLOAD_PENDING_TABLE,
  PAGE_SIZE,
  encoder,
  hex,
  readCurrentBackwardState,
  toStorageJson,
} from './storage';

export function createDirectWriteOperations(
  core: ReplicaCore,
  awaitUploadedOnLeader: (
    leader: LeaderRuntime,
    signal?: AbortSignal,
    uploadOptions?: { readonly resumeWriteBlocked?: boolean }
  ) => Promise<boolean>
) {
  const waitForUploadAck = async (
    timeoutMs?: number,
    signal?: AbortSignal,
    uploadOptions?: { readonly resumeWriteBlocked?: boolean }
  ): Promise<boolean> => {
    const resumeWriteBlocked = uploadOptions?.resumeWriteBlocked === true;
    const assertUploadAllowed = () => {
      if (resumeWriteBlocked) {
        core.assertNotRefused();
        if (core.options.canWrite && !core.options.canWrite()) {
          throw new RoostCloudHistoryRequestError(403);
        }
        if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
      } else {
        core.assertWritable();
      }
    };
    assertUploadAllowed();
    const currentSyncSignal = core.syncAbort.signal;
    if (core.abort.signal.aborted || currentSyncSignal.aborted || signal?.aborted) return false;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    core.abort.signal.addEventListener('abort', onAbort, { once: true });
    currentSyncSignal.addEventListener('abort', onAbort, { once: true });
    const boundedMs =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : undefined;
    const timer =
      boundedMs !== undefined ? setTimeout(() => controller.abort(), boundedMs) : undefined;

    const raceAbort = <T>(work: Promise<T>): Promise<T | undefined> =>
      new Promise<T | undefined>((resolve, reject) => {
        if (controller.signal.aborted) return resolve(undefined);
        const onStop = () => resolve(undefined);
        controller.signal.addEventListener('abort', onStop, { once: true });
        work.then(
          (value) => {
            controller.signal.removeEventListener('abort', onStop);
            resolve(value);
          },
          (error) => {
            controller.signal.removeEventListener('abort', onStop);
            if (isFatalUploadAckError(error)) reject(error);
            else resolve(undefined);
          }
        );
      });

    const awaitOnLeader = async (): Promise<boolean> => {
      if (core.leaderReadyPromise) await raceAbort(core.leaderReadyPromise);
      assertUploadAllowed();
      if (controller.signal.aborted || !core.leaderRuntime) return false;
      const acked =
        (await raceAbort(
          awaitUploadedOnLeader(core.leaderRuntime, controller.signal, uploadOptions)
        )) ?? false;
      assertUploadAllowed();
      return acked;
    };

    try {
      core.ensureLeadershipStarted();
      if (core.isLeader) return await awaitOnLeader();
      if (!core.channel.hasChannel()) {
        if (core.leaderReadyPromise) await raceAbort(core.leaderReadyPromise);
        assertUploadAllowed();
        if (controller.signal.aborted) return false;
        if (core.isLeader) return await awaitOnLeader();
        return false;
      }
      const writeSeqBeforeAck = core.pendingFollowerWriteSeq;
      const reply = await core.channel.sendFollowerRequest(
        (requestId) => ({
          kind: 'request-upload-ack',
          fromTabId: core.channel.tabId,
          requestId,
          ...(resumeWriteBlocked ? { resumeWriteBlocked: true } : {}),
        }),
        (msg): msg is Extract<SyncChannelMessage, { kind: 'upload-acked' }> =>
          msg.kind === 'upload-acked',
        boundedMs ?? LEADER_RPC_TIMEOUT_MS,
        controller.signal
      );
      assertUploadAllowed();
      if (controller.signal.aborted) return false;
      if (reply === 'promoted') return await awaitOnLeader();
      if (!reply.acked && (reply.refused || reply.writeBlocked)) {
        if (reply.writeBlocked) {
          const blocked = new RoostCloudHistoryRequestError(reply.httpStatus ?? 403);
          core.writeBlockedError = blocked;
          core.report({ ...core.status, writeBlocked: true, httpStatus: blocked.status });
          throw blocked;
        }
        throw deserializeChannelError(
          reply,
          'Roost history upload was refused',
          core.onFollowerRefused
        );
      }
      if (reply.acked && core.pendingFollowerWriteSeq === writeSeqBeforeAck) {
        core.pendingFollowerWrite = false;
      }
      if (reply.acked && resumeWriteBlocked && core.writeBlockedError) {
        core.writeBlockedError = undefined;
        if (core.status.phase !== 'retrying' && core.status.phase !== 'refused') {
          core.report({ phase: 'ready' });
        }
      }
      return reply.acked;
    } catch (error) {
      if (core.refusedError) throw core.refusedError;
      if (core.writeBlockedError && !resumeWriteBlocked) throw core.writeBlockedError;
      if (isFatalUploadAckError(error)) throw error;
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      core.abort.signal.removeEventListener('abort', onAbort);
      currentSyncSignal.removeEventListener('abort', onAbort);
    }
  };

  const probeWriteBlockedIfNeeded = async (): Promise<void> => {
    core.assertNotRefused();
    if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
    if (!core.writeBlockedError) return;
    const acked = await waitForUploadAck(5_000, undefined, { resumeWriteBlocked: true });
    core.assertWritable();
    if (!acked) throw core.writeBlockedError ?? new RoostCloudHistoryTransportError();
  };

  const acceptUserTurn = async (entry: SessionTurn): Promise<RoostAcceptedUserTurn> => {
    await probeWriteBlockedIfNeeded();
    core.assertWritable();
    if (entry.role !== 'user' || !entry.id?.trim()) {
      throw new Error('Browser Roost direct write requires a valid user turn');
    }
    const normalizedEntry = toStorageJson(entry);
    core.ensureLeadershipStarted();
    const local = await core.ensureLocal();
    const matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
    let active = true;
    let alreadyConfirmed = false;
    if (matched === 'conflict') throw new StoreError('conflict', 'User turn identity conflict');
    if (matched) {
      active = matched.active;
      alreadyConfirmed = await core.pendingUploads.isTurnConfirmedOnCloud(
        local,
        entry.id,
        matched.matched.turnId
      );
    } else {
      const latest = await local.history.latestSealedTurn();
      core.assertWritable();
      const pendingKey = encoder.encode(entry.id);
      const attemptId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const initialMarker = encoder.encode(JSON.stringify({ v: 1, attemptId }));
      core.pendingUploads.markPending();
      const insertedMarker = await local.stream.compareAndWriteIndex(
        [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: null }],
        [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: initialMarker }]
      );
      const pinPendingTurnId = async (turnId: Uint8Array): Promise<void> => {
        const pinned = encoder.encode(JSON.stringify({ v: 1, turnIdHex: hex(turnId) }));
        if (insertedMarker) {
          const committed = await local.stream.compareAndWriteIndex(
            [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: initialMarker }],
            [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: pinned }]
          );
          if (committed) return;
        }
        const keyHex = hex(pendingKey);
        const pinnedHex = hex(pinned);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const rows = await local.stream.scanIndex(LOCAL_UPLOAD_PENDING_TABLE, pendingKey, 1);
          const existing = rows[0] && hex(rows[0].key) === keyHex ? rows[0].value : null;
          if (existing === null || hex(existing) === pinnedHex) return;
          const committed = await local.stream.compareAndWriteIndex(
            [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: existing }],
            [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: pinned }]
          );
          if (committed) return;
        }
      };
      try {
        const created = await local.history.accept(
          {
            kind: 'message',
            businessId: entry.id,
            segmentId: 'primary',
            parents: latest ? [latest] : [],
            content: fromApplicationJson(normalizedEntry),
          },
          { seal: true }
        );
        await pinPendingTurnId(created.turnId);
        core.localWrittenIds.add(entry.id);
        core.notifyLocalChange({ kind: 'structure', ids: [entry.id] });
      } catch (error) {
        const raced = await findMatchingPrimarySegment(local, entry.id, normalizedEntry).catch(
          () => 'unknown' as const
        );
        if (raced && raced !== 'conflict' && raced !== 'unknown') {
          await pinPendingTurnId(raced.matched.turnId).catch(() => {});
          if (error instanceof StoreError && error.code === 'conflict') {
            active = raced.active;
            alreadyConfirmed = await core.pendingUploads.isTurnConfirmedOnCloud(
              local,
              entry.id,
              raced.matched.turnId
            );
          } else {
            throw error;
          }
        } else {
          if (insertedMarker && raced === undefined) {
            await local.stream
              .compareAndWriteIndex(
                [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: initialMarker }],
                [{ table: LOCAL_UPLOAD_PENDING_TABLE, key: pendingKey, value: null }]
              )
              .catch(() => {});
          }
          throw error;
        }
      }
    }
    if (active) core.localWrittenIds.add(entry.id);
    core.ensureLeadershipStarted();
    if (!core.isLeader) {
      core.pendingFollowerWriteSeq += 1;
      core.pendingFollowerWrite = true;
    }
    nudgeLeaderWrites(
      core.isLeader ? (core.leaderRuntime ?? core.bootingLeader) : undefined,
      core.localWriteWakes
    );
    core.channel.post({ kind: 'local-write', fromTabId: core.channel.tabId, turnId: entry.id });

    return {
      turnId: entry.id,
      active,
      waitForUploadAck: alreadyConfirmed ? async () => true : waitForUploadAck,
    };
  };

  const lookupUserTurn = async (entry: SessionTurn): Promise<SessionInputAcceptanceResult> => {
    core.assertNotRefused();
    await core.prepareLatestWindow();
    core.assertNotRefused();
    const normalizedEntry = toStorageJson(entry);
    const local = await core.ensureLocal();
    let matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
    if (!matched) {
      await core.ensureBackwardSatisfied(local, async () => {
        matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
        return matched !== undefined;
      });
      core.assertNotRefused();
      matched ??= await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
      if (!matched) {
        const backward = await readCurrentBackwardState(local, core.currentStreamUrl);
        if (!backward?.reachedStart) {
          await core.ensureBackfilledToStart(local);
          core.assertNotRefused();
          await local.history.catchUpIndex();
          matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
        }
      }
    }
    if (!matched) {
      const backward = await readCurrentBackwardState(local, core.currentStreamUrl);
      if (!backward?.reachedStart) throw new RoostCloudHistoryTransportError();
      return { status: 'unobserved' };
    }
    if (matched === 'conflict') throw new StoreError('conflict', 'User turn identity conflict');
    let confirmed = await core.pendingUploads.isTurnConfirmedOnCloud(
      local,
      entry.id,
      matched.matched.turnId
    );
    if (!confirmed) {
      const acked = await waitForUploadAck(5_000, undefined, { resumeWriteBlocked: true });
      core.assertNotRefused();
      if (acked) {
        core.pendingUploads.markPending();
        await core.pendingUploads.clearForTurnIds(local, [matched.matched.turnId]);
      }
      confirmed = await core.pendingUploads.isTurnConfirmedOnCloud(
        local,
        entry.id,
        matched.matched.turnId
      );
      if (!confirmed) {
        if (core.writeBlockedError) throw core.writeBlockedError;
        throw new RoostCloudHistoryTransportError();
      }
    }
    return {
      status: 'accepted',
      turnId: entry.id,
      active: matched.active,
      localReplica: true,
      waitForUploadAck: async () => true,
    };
  };

  const respondPermission = async (
    requestId: string,
    outcome: PermissionOutcome,
    opts?: { readonly turnId?: string }
  ): Promise<boolean> => {
    await probeWriteBlockedIfNeeded();
    core.assertWritable();
    core.ensureLeadershipStarted();
    let targetTurnId = opts?.turnId;
    let targetEntry: SessionEntry | undefined;

    if (targetTurnId) {
      const read = await core.readTurnById(targetTurnId);
      core.assertWritable();
      if (read.state === 'ready' && read.turn.role === 'assistant') {
        targetEntry = read.turn as SessionEntry;
      }
    } else {
      if (!core.hasAuthorizedWindow) await core.prepareLatestWindow();
      core.assertWritable();
      const localForScan = await core.ensureLocal();
      const page = await localForScan.history.readVisiblePrimaryPage({
        latest: true,
        limit: PAGE_SIZE,
      });
      const latestVisible = await filterLatestVisibleEntries(localForScan, page.entries);
      const entries = await projectVisibleEntries(localForScan, latestVisible);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const candidate = entries[i]!;
        if (candidate.role !== 'assistant') continue;
        if (
          candidate.items?.some(
            (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
          )
        ) {
          targetEntry = candidate;
          targetTurnId = candidate.id;
          break;
        }
      }
    }

    core.assertWritable();
    const local = await core.ensureLocal();
    if (!targetEntry || !targetTurnId) return false;
    let authoritativeEntry = targetEntry;
    if (local.encrypted) {
      if (
        !outcome ||
        typeof outcome !== 'object' ||
        hasUnsafePrototypeOrProtoKey(outcome) ||
        !Object.hasOwn(outcome, 'e2eeIntent')
      ) {
        throw new Error('Encrypted permission response requires a signed e2eeIntent');
      }
      const decodedIntent = decodeE2eeIntentRecord(
        (outcome as { e2eeIntent?: unknown }).e2eeIntent
      );
      if (!decodedIntent || decodedIntent.kind !== E2EE_INTENT_KIND.permissionResponse) {
        throw new Error('Encrypted permission response requires a signed e2eeIntent');
      }
      const visible = await local.history.readVisibleByBusinessId(targetTurnId);
      const selected = selectAuthoritativeVisibleEntry(local, visible);
      if (!selected) return false;
      const [projected] = await projectVisibleEntries(local, [selected]);
      if (!projected) return false;
      authoritativeEntry = projected;
    }
    const toolCall = authoritativeEntry.items?.find(
      (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
    );
    if (
      !toolCall ||
      toolCall.type !== 'tool_call' ||
      !toolCall.permissionRequest ||
      toolCall.permissionRequest.outcome !== undefined
    ) {
      return false;
    }

    await local.history.respondPermission({
      requestId,
      assistantBusinessId: targetTurnId,
      outcome: fromApplicationJson(toStorageJson(outcome)),
      parents: [],
    });
    core.notifyLocalChange({ kind: 'changed', ids: [targetTurnId] });
    core.ensureLeadershipStarted();
    if (!core.isLeader) {
      core.pendingFollowerWriteSeq += 1;
      core.pendingFollowerWrite = true;
    }
    nudgeLeaderWrites(
      core.isLeader ? (core.leaderRuntime ?? core.bootingLeader) : undefined,
      core.localWriteWakes
    );
    core.channel.post({ kind: 'local-write', fromTabId: core.channel.tabId, turnId: targetTurnId });
    return true;
  };

  const replaceTurn = async (turnId: string, turn: SessionTurn): Promise<void> => {
    if (turn.id !== turnId) throw new Error(`Cannot change Roost turn id ${turnId}`);
    if (typeof turn.timestamp !== 'string') {
      throw new Error(`Roost turn ${turnId} must include a timestamp`);
    }
    await probeWriteBlockedIfNeeded();
    core.assertWritable();
    core.ensureLeadershipStarted();
    const read = await core.readTurnById(turnId);
    core.assertWritable();
    if (read.state !== 'ready') throw new Error(`Roost turn ${turnId} not found`);
    if (read.turn.role !== turn.role) {
      throw new Error(`Cannot change Roost turn role for ${turnId}`);
    }
    const local = await core.ensureLocal();
    const visible = await local.history.readVisibleByBusinessId(turnId);
    const latest = selectAuthoritativeVisibleEntry(local, visible);
    if (!latest) throw new Error(`Roost turn ${turnId} not found`);
    const isOwnPrimary = hex(latest.primary.owner) === local.localOwnerHex;
    if (!latest.primary.sealed && !isOwnPrimary) {
      throw new Error(`Cannot replace unsealed foreign Roost turn ${turnId}`);
    }
    const normalizedEntry = toStorageJson(turn);
    if (local.encrypted) {
      if (
        normalizedEntry === null ||
        typeof normalizedEntry !== 'object' ||
        Array.isArray(normalizedEntry)
      ) {
        throw new Error(`Invalid Roost turn replacement for ${turnId}`);
      }
      const primaryContent = toApplicationJson(latest.primary.content);
      const sanitized = sanitizeInheritedInvalidRoostFields(
        primaryContent,
        normalizedEntry as Record<string, unknown>
      );
      if (!isValidRoostDispatchScalars(sanitized)) {
        throw new Error(`Invalid Roost turn scalar fields for ${turnId}`);
      }
      if (turn.role === 'assistant') {
        if (!isOwnPrimary) {
          throw new Error(`Cannot replace foreign encrypted assistant Roost turn ${turnId}`);
        }
      } else if (turn.role === 'user') {
        if (!isOwnPrimary) {
          throw new Error(`Cannot replace foreign encrypted user Roost turn ${turnId}`);
        }
        if (!preservesImmutableEncryptedUserFields(primaryContent, sanitized)) {
          throw new Error(`Cannot modify immutable encrypted user fields for ${turnId}`);
        }
      } else if (turn.role === 'system') {
        if (!isOwnPrimary && !isValidEncryptedProposalOutcomeUpdate(primaryContent, sanitized)) {
          throw new Error(`Cannot modify immutable encrypted system fields for ${turnId}`);
        }
      } else if (!isOwnPrimary) {
        throw new Error(`Cannot replace foreign encrypted Roost turn ${turnId}`);
      }
    }
    const suffix =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await local.history.acceptState({
      businessId: turnId,
      primaryTurnId: latest.primary.turnId,
      suffix,
      content: fromApplicationJson(normalizedEntry),
      parents: [],
      seal: true,
    });
    core.notifyLocalChange({ kind: 'changed', ids: [turnId] });
    core.ensureLeadershipStarted();
    if (!core.isLeader) {
      core.pendingFollowerWriteSeq += 1;
      core.pendingFollowerWrite = true;
    }
    nudgeLeaderWrites(
      core.isLeader ? (core.leaderRuntime ?? core.bootingLeader) : undefined,
      core.localWriteWakes
    );
    core.channel.post({ kind: 'local-write', fromTabId: core.channel.tabId, turnId });
  };

  return { acceptUserTurn, lookupUserTurn, respondPermission, replaceTurn };
}

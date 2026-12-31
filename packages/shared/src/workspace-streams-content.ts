import { isBotWorkspaceFlockDocId } from './bot-flock';
import { isWorkspaceCodeCollabFlockDocId } from './code-collab-rooms';
import { getE2eeDeviceNotesFlockDocId } from './e2ee-device-notes';
import {
  getLoroSessionHistoryStreamId,
  parseLoroSessionHistoryStreamId,
} from './loro-streams-routing';
import { getWorkspaceShortcutIndexStreamId } from './prompt-shortcuts/access';
import { parseMachineFlockDocId } from './machine-flock';
import { getScheduleRegistryFlockDocId } from './schedule-registry';
import { getWorkspaceFlockDocId } from './workspace-flock';
import type { SessionId, WorkspaceId } from './ids';
import type { SnapshotCodec, SnapshotUploadOptions } from '@loro-dev/streams-crdt';
import type {
  StreamsRoomIdentity,
  StreamsRoomPayloadProtectionResolver,
} from 'loro-repo/transport/streams';

/** Transport configuration, not a persisted workspace mode or an E2EE capability verdict. */
export type WorkspaceStreamsContent =
  | { mode: 'plaintext' }
  | {
      mode: 'protected';
      /** Trusted application identity; never derive it from a packet or routing URL. */
      namespace: string;
      /** Every Meta, document and named Flock room must select protected content. */
      resolve: StreamsRoomPayloadProtectionResolver;
      /** Explicit admission is required; protection never inherits the plaintext allow gate. */
      snapshotUpload: SnapshotUploadOptions;
      /** Compression only. The SDK protects both updates and snapshots with the provider. */
      snapshotCodec?: SnapshotCodec;
    };

export class WorkspaceStreamsConfigurationError extends Error {
  override readonly name = 'WorkspaceStreamsConfigurationError';
}

/** A cloneable mode marker for paths that cannot yet protect content. */
export type WorkspaceStreamsMode = Pick<WorkspaceStreamsContent, 'mode'>;

/** Reject before any cache, authentication, or transport side effect. */
export function requirePlaintextWorkspaceStreamsContent(content: WorkspaceStreamsMode): void {
  if (content?.mode !== 'plaintext') {
    throw new WorkspaceStreamsConfigurationError(
      'Encrypted workspace does not support this operation'
    );
  }
}

/** Stable across devices and epochs: loro-repo includes this value in frame AAD. */
export function encryptedWorkspaceNamespace(genesisHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(genesisHash))
    throw new WorkspaceStreamsConfigurationError('Encrypted workspace genesis is invalid');
  return `lody-e2ee:${genesisHash}`;
}

export type RoostHistoryRoomIdentity = {
  readonly kind: 'roost';
  readonly streamId: string;
};

/** The M2 content domain. This also validates foreign IPC room identities. */
export function encryptedWorkspaceRoom(
  workspaceId: string,
  room: StreamsRoomIdentity
): { resource: string; model: 'loro' | 'flock' } {
  if (
    typeof workspaceId !== 'string' ||
    typeof room !== 'object' ||
    room === null ||
    !Object.hasOwn(room, 'kind')
  ) {
    throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
  }
  const kind = (room as { kind: unknown }).kind;
  if (kind === 'meta') return { resource: 'meta', model: 'flock' };
  if (kind === 'doc' && Object.hasOwn(room, 'docId')) {
    const docId = (room as { docId: unknown }).docId;
    if (typeof docId === 'string' && docId.length > 0 && docId.length <= 1000) {
      return { resource: `doc:${docId}`, model: 'loro' };
    }
  }
  if (kind === 'flock' && Object.hasOwn(room, 'flockDocId')) {
    const flockDocId = (room as { flockDocId: unknown }).flockDocId;
    if (typeof flockDocId === 'string' && flockDocId.length <= 1000) {
      const machine = parseMachineFlockDocId(flockDocId);
      if (
        (machine && machine.workspaceId === workspaceId) ||
        flockDocId === getWorkspaceFlockDocId(workspaceId as WorkspaceId) ||
        flockDocId === getScheduleRegistryFlockDocId(workspaceId as WorkspaceId) ||
        flockDocId === getE2eeDeviceNotesFlockDocId(workspaceId) ||
        isWorkspaceCodeCollabFlockDocId(workspaceId, flockDocId) ||
        flockDocId === getWorkspaceShortcutIndexStreamId(workspaceId) ||
        isBotWorkspaceFlockDocId(workspaceId, flockDocId)
      ) {
        return { resource: `flock:${flockDocId}`, model: 'flock' };
      }
    }
  }
  throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
}

/** Validate and bind a Roost session history room identity without widening Stage 1 `encryptedWorkspaceRoom` IPC. */
export function encryptedRoostRoom(
  workspaceId: string,
  room: RoostHistoryRoomIdentity
): { resource: string; model: 'roost' } {
  if (
    typeof workspaceId === 'string' &&
    typeof room === 'object' &&
    room !== null &&
    Object.hasOwn(room, 'kind') &&
    (room as { kind: unknown }).kind === 'roost' &&
    Object.hasOwn(room, 'streamId')
  ) {
    const streamId = (room as { streamId: unknown }).streamId;
    if (typeof streamId === 'string') {
      const parsed = parseLoroSessionHistoryStreamId(streamId);
      if (parsed && parsed.workspaceId === workspaceId) {
        return { resource: `roost:${parsed.workspaceId}:sh:${parsed.sessionId}`, model: 'roost' };
      }
    }
  }
  throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
}

/** Resolve the content-v0 resource binding for one workspace Roost session history stream. */
export function encryptedRoostHistoryRoom(
  workspaceId: WorkspaceId,
  sessionId: SessionId
): { resource: string; model: 'roost' } {
  let streamId: string;
  try {
    streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
  } catch {
    throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
  }
  return encryptedRoostRoom(workspaceId, { kind: 'roost', streamId });
}

/** Validate any encrypted content room (Meta, Loro doc, Flock, or Roost session history). */
export function encryptedContentRoom(
  workspaceId: string,
  room: StreamsRoomIdentity | RoostHistoryRoomIdentity
): { resource: string; model: 'loro' | 'flock' | 'roost' } {
  if (
    typeof workspaceId !== 'string' ||
    typeof room !== 'object' ||
    room === null ||
    !Object.hasOwn(room, 'kind')
  ) {
    throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
  }
  const kind = (room as { kind: unknown }).kind;
  if (kind === 'roost') {
    if (!Object.hasOwn(room, 'streamId')) {
      throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
    }
    return encryptedRoostRoom(workspaceId, {
      kind: 'roost',
      streamId: (room as { streamId: unknown }).streamId as string,
    });
  }
  if (kind === 'meta') return encryptedWorkspaceRoom(workspaceId, { kind: 'meta' });
  if (kind === 'doc' && Object.hasOwn(room, 'docId')) {
    return encryptedWorkspaceRoom(workspaceId, {
      kind: 'doc',
      docId: (room as { docId: unknown }).docId as string,
    });
  }
  if (kind === 'flock' && Object.hasOwn(room, 'flockDocId')) {
    return encryptedWorkspaceRoom(workspaceId, {
      kind: 'flock',
      flockDocId: (room as { flockDocId: unknown }).flockDocId as string,
    });
  }
  throw new WorkspaceStreamsConfigurationError('Encrypted workspace room is unavailable');
}

/** Build a fail-closed encrypted-only selector without a plaintext default. */
export function encryptedWorkspaceResolver(
  workspaceId: string,
  provider: (
    room: StreamsRoomIdentity
  ) => import('@loro-dev/streams-crdt').PayloadProtectionProvider
): StreamsRoomPayloadProtectionResolver {
  return (room) => {
    encryptedWorkspaceRoom(workspaceId, room);
    return {
      mode: 'protected',
      config: { provider: provider(room), readPolicy: 'encrypted-only', writePolicy: 'encrypt' },
    };
  };
}

/** Shared feature verdicts: schedules use protected CRDT; minimal presence stays plaintext.
 * Automations run on the local Host with machine-signed inputs; their remote control
 * rides workspace Machine RPC and therefore follows `rpc`. */
export type WorkspaceRestrictedFeature =
  | 'schedules'
  | 'automations'
  | 'preview-comments'
  | 'code-collab-index'
  | 'shortcuts'
  | 'sharing'
  | 'remote-preview'
  | 'export'
  | 'oss-import'
  | 'notification-body'
  | 'attachments'
  | 'rpc'
  | 'presence';
export function workspaceSupports(
  content: WorkspaceStreamsMode,
  feature: WorkspaceRestrictedFeature
): boolean {
  if (
    feature === 'preview-comments' ||
    feature === 'code-collab-index' ||
    feature === 'remote-preview' ||
    feature === 'sharing'
  )
    return true;
  return (
    content.mode === 'plaintext' ||
    feature === 'presence' ||
    feature === 'export' ||
    feature === 'attachments' ||
    feature === 'schedules' ||
    feature === 'automations' ||
    feature === 'shortcuts'
  );
}

/** Verified host facts only. This state never supplies ledger authority. */
export type WorkspaceEpochStatus = {
  epoch: number;
  rotationRequired: boolean;
  hasCurrentKey: boolean;
};
/** Reception progress only: every non-closed phase permits retained-epoch sends. */
export type WorkspaceEpochPhase = 'ready' | 'installing' | 'waiting-key' | 'failed' | 'closed';

/** Stable room providers retain epoch hints for UI/token coordination. Native
 * hosts select the verified current epoch for new seals; these hints grant no
 * authority to seal new content at an older epoch. Reception never removes
 * transports or blocks already sealed old-epoch sends. Timed-out raw
 * work stays owned until settlement; its late receipt cannot commit a selection,
 * but `onLateInstallation` tells the owner to run a fresh transition then.
 * @deprecated Compose this Promise SDK boundary when its callers migrate.
 */
export function createWorkspaceEpochTransitionLegacy(input: {
  epoch: number;
  rotationRequired?: boolean;
  timeoutMs?: number;
  onPhase?: (phase: WorkspaceEpochPhase) => void;
  /** A timed-out installation settled. Its result is not used; call `transition` again. */
  onLateInstallation?: () => void;
}) {
  let epoch = input.epoch;
  let latest: WorkspaceEpochStatus = {
    epoch,
    rotationRequired: !!input.rotationRequired,
    hasCurrentKey: true,
  };
  let phase: WorkspaceEpochPhase = 'ready';
  let generation = 0;
  let flight: Promise<boolean> | undefined;
  let installation: Promise<WorkspaceEpochStatus> | undefined;
  const admitted = new Set<Promise<unknown>>();
  const isClosed = () => phase === 'closed';
  const publish = (next: WorkspaceEpochPhase) => {
    phase = next;
    input.onPhase?.(next);
  };
  const observe = (status: WorkspaceEpochStatus) => {
    if (!isClosed() && status.epoch >= latest.epoch) latest = { ...status };
  };
  const needsUpdate = () => !isClosed() && latest.epoch > epoch;
  return {
    observe,
    needsUpdate,
    phase: () => phase,
    epoch: () => epoch,
    provider(
      make: (writeEpoch: number) => import('@loro-dev/streams-crdt').PayloadProtectionProvider
    ) {
      const track = async <A>(
        work: () => A | Promise<A>,
        dispose?: (value: A) => void
      ): Promise<A> => {
        if (isClosed()) throw new Error('e2ee_closed');
        const pending = Promise.resolve(work());
        admitted.add(pending);
        try {
          const result = await pending;
          if (isClosed()) {
            dispose?.(result);
            throw new Error('e2ee_closed');
          }
          return result;
        } finally {
          admitted.delete(pending);
        }
      };
      return {
        maxSealOverheadBytes: make(epoch).maxSealOverheadBytes,
        seal: (request) => {
          const selected = make(epoch);
          return track(() => selected.seal(request));
        },
        open: (request) => {
          const selected = make(epoch);
          return track(
            () => selected.open(request),
            (plaintext) => plaintext.fill(0)
          );
        },
      } satisfies import('@loro-dev/streams-crdt').PayloadProtectionProvider;
    },
    transition(ports: { install(): Promise<WorkspaceEpochStatus> }): Promise<boolean> {
      if (isClosed()) return Promise.reject(new Error('e2ee_closed'));
      if (flight) return flight;
      if (!needsUpdate()) return Promise.resolve(true);
      // A timed-out native call may still be running. Retain one raw owner and
      // let the next trigger retry only after that owner settles.
      if (installation) return Promise.resolve(false);
      const attempt = ++generation;
      publish('installing');
      const raw = Promise.resolve().then(ports.install);
      installation = raw;
      let timedOut = false;
      const settle = () => {
        if (installation === raw) installation = undefined;
        // A slow installation is not a failed one: the owner's retry while it ran
        // found it still owned, so nothing else would select its epoch.
        if (timedOut && !isClosed()) input.onLateInstallation?.();
      };
      void raw.then(settle, settle);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('e2ee_key_update_timeout'));
        }, input.timeoutMs ?? 10_000);
      });
      flight = (async () => {
        try {
          const installed = await Promise.race([raw, deadline]);
          if (isClosed() || generation !== attempt) return false;
          observe(installed);
          if (!installed.hasCurrentKey || installed.epoch !== latest.epoch) {
            publish('waiting-key');
            return false;
          }
          // No await between key readback and selection. Existing room callbacks
          // keep the same provider and obtain this epoch on their next seal.
          epoch = installed.epoch;
          publish('ready');
          return true;
        } catch (error) {
          if (!isClosed()) {
            generation += 1;
            publish('failed');
          }
          throw error;
        } finally {
          clearTimeout(timer);
          flight = undefined;
        }
      })();
      return flight;
    },
    async close() {
      generation += 1;
      publish('closed');
      await flight?.catch(() => {});
      await installation?.catch(() => {});
      await Promise.allSettled([...admitted]);
    },
  };
}

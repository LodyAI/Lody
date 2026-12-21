import { createE2eeCodeCollabV3Client } from '@lody/loro-streams-rpc';
import type { MachineId, MachineMeta } from '@lody/shared';
import {
  CODE_COLLAB_V3_E2EE_CAPABILITIES,
  parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta,
  restrictCodeCollabV3E2eeReadSnapshot,
  type E2eeCodeCollabV3ContextSnapshot,
} from '@lody/shared/e2ee-rpc';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import type {
  CodeCollabV3ContextResponse,
  CodeCollabV3DiffReadRequest,
  CodeCollabV3DiffRequest,
  CodeCollabV3ErrorResponse,
  CodeCollabV3QueryRequest,
  CodeCollabV3ReadRequest,
  CodeCollabV3SaveRequest,
} from '@lody/shared/code-collab-v3';
import type { CodeCollabV3RemotePlaneAdapter } from './workspace-machine-rpc-facade';

export type VerifiedE2eeMemberRole = 'owner' | 'admin' | 'member' | 'guest' | null;

export type E2eeCodeCollabV3ReadAdapterDeps = {
  readonly workspaceId: string;
  /**
   * Host-verified ledger member role for this account in this workspace.
   * - `owner`: eligible for machine reads, session diffs and authorized saves.
   * - `admin` | `member` | `guest`: eligible for `DiffList` and `Diff` (`sessionRead`) ONLY (`Browse`/`Files` filtered out).
   * - `null` (unknown): E2EE v3 disabled so existing paths remain intact.
   */
  readonly canWrite: () => boolean;
  readonly getMemberRole: () => VerifiedE2eeMemberRole;
  readonly requestEncryptedFeature: (
    request: LocalMachineRpcRequest,
    options?: { readonly requestId?: string; readonly signal?: AbortSignal }
  ) => Promise<LocalMachineRpcResponse>;
  /**
   * Reads decrypted Workspace Meta for `machineId`. Used strictly as a capability/context
   * hint (never as an authorization credential: every RPC is authenticated end-to-end by
   * `requestEncryptedFeature` and the target machine's verified ledger identity).
   */
  readonly readMachineMeta: (
    machineId: MachineId
  ) => Promise<
    Pick<MachineMeta, 'protocolCapabilities' | 'codeCollabV3E2eeContext'> | null | undefined
  >;
};

export type E2eeCodeCollabV3ReadAdapter = CodeCollabV3RemotePlaneAdapter & {
  readonly invalidateMachine: (machineId: MachineId) => void;
  readonly clear: () => void;
};

const E2EE_CAPABILITY_KEYS = [
  CODE_COLLAB_V3_E2EE_CAPABILITIES.browse,
  CODE_COLLAB_V3_E2EE_CAPABILITIES.files,
  CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList,
  CODE_COLLAB_V3_E2EE_CAPABILITIES.diff,
  CODE_COLLAB_V3_E2EE_CAPABILITIES.save,
] as const;

function filterSnapshotByVerifiedRole(
  snapshot: E2eeCodeCollabV3ContextSnapshot | null | undefined,
  role: VerifiedE2eeMemberRole
): E2eeCodeCollabV3ContextSnapshot | null {
  if (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'guest') {
    return null;
  }
  const readOnly = restrictCodeCollabV3E2eeReadSnapshot(snapshot);
  if (!readOnly) return null;
  const filteredCaps: Record<string, number> = {};
  if (role === 'owner') {
    if (readOnly.capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.browse] === 1) {
      filteredCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.browse] = 1;
    }
    if (readOnly.capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.files] === 1) {
      filteredCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.files] = 1;
      if (snapshot?.capabilities.codeCollabV3E2eeSave === 1) filteredCaps.codeCollabV3E2eeSave = 1;
    }
  }
  if (readOnly.capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList] === 1) {
    filteredCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList] = 1;
  }
  if (readOnly.capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.diff] === 1) {
    filteredCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.diff] = 1;
  }
  if (Object.keys(filteredCaps).length === 0) return null;
  return {
    hostInstance: readOnly.hostInstance,
    capabilityGeneration: readOnly.capabilityGeneration,
    capabilities: filteredCaps,
  };
}

function intersectSnapshots(
  verified: E2eeCodeCollabV3ContextSnapshot,
  fromMeta: E2eeCodeCollabV3ContextSnapshot
): E2eeCodeCollabV3ContextSnapshot | null {
  const intersected: Record<string, number> = {};
  for (const key of E2EE_CAPABILITY_KEYS) {
    if (verified.capabilities[key] === 1 && fromMeta.capabilities[key] === 1) {
      intersected[key] = 1;
    }
  }
  if (Object.keys(intersected).length === 0) return null;
  return {
    hostInstance: verified.hostInstance,
    capabilityGeneration: verified.capabilityGeneration,
    capabilities: intersected,
  };
}

function extractContextMismatch(
  response: unknown,
  role: VerifiedE2eeMemberRole
): E2eeCodeCollabV3ContextSnapshot | null {
  if (!response || typeof response !== 'object') return null;
  const err = response as Partial<CodeCollabV3ErrorResponse>;
  if (
    err.status !== 'error' ||
    err.code !== 'context_mismatch' ||
    err.hostInstance === undefined ||
    err.capabilityGeneration === undefined ||
    err.capabilities === undefined
  ) {
    return null;
  }
  return filterSnapshotByVerifiedRole(
    {
      hostInstance: err.hostInstance,
      capabilityGeneration: err.capabilityGeneration,
      capabilities: err.capabilities,
    },
    role
  );
}

function sanitizeMismatchResponse<T extends { readonly status: string }>(
  response: T | null,
  role: VerifiedE2eeMemberRole
): T | null {
  if (!response || response.status !== 'error') return response;
  const err = response as unknown as CodeCollabV3ErrorResponse;
  if (
    err.code !== 'context_mismatch' ||
    err.hostInstance === undefined ||
    err.capabilityGeneration === undefined ||
    err.capabilities === undefined
  ) {
    return response;
  }
  const filtered = filterSnapshotByVerifiedRole(
    {
      hostInstance: err.hostInstance,
      capabilityGeneration: err.capabilityGeneration,
      capabilities: err.capabilities,
    },
    role
  );
  if (!filtered) {
    return { status: 'error', code: 'context_mismatch' } as unknown as T;
  }
  return {
    ...err,
    hostInstance: filtered.hostInstance,
    capabilityGeneration: filtered.capabilityGeneration,
    capabilities: filtered.capabilities,
  } as unknown as T;
}

export function createE2eeCodeCollabV3ReadAdapter(
  deps: E2eeCodeCollabV3ReadAdapterDeps
): E2eeCodeCollabV3ReadAdapter {
  const verifiedMismatchCache = new Map<MachineId, E2eeCodeCollabV3ContextSnapshot>();
  const machineEpochs = new Map<MachineId, number>();
  let globalEpoch = 0;
  let lastObservedRole: VerifiedE2eeMemberRole = deps.getMemberRole();

  const syncRoleEpoch = (): VerifiedE2eeMemberRole => {
    const currentRole = deps.getMemberRole();
    if (currentRole !== lastObservedRole) {
      lastObservedRole = currentRole;
      globalEpoch += 1;
      verifiedMismatchCache.clear();
    }
    return currentRole;
  };

  const resolveReadContext = async (
    machineId: MachineId
  ): Promise<E2eeCodeCollabV3ContextSnapshot | null> => {
    const role = syncRoleEpoch();
    if (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'guest') {
      return null;
    }
    const startGlobalEpoch = globalEpoch;
    const startMachineEpoch = machineEpochs.get(machineId) ?? 0;

    const meta = await deps.readMachineMeta(machineId);
    const currentRole = syncRoleEpoch();
    if (
      globalEpoch !== startGlobalEpoch ||
      (machineEpochs.get(machineId) ?? 0) !== startMachineEpoch ||
      currentRole !== role
    ) {
      return null;
    }

    const fromMeta = filterSnapshotByVerifiedRole(
      parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta(meta, {
        saveExecutionReady: deps.canWrite(),
      }),
      currentRole
    );
    if (!fromMeta) {
      verifiedMismatchCache.delete(machineId);
      return null;
    }

    const verified = filterSnapshotByVerifiedRole(
      verifiedMismatchCache.get(machineId),
      currentRole
    );
    if (verified) {
      if (
        fromMeta.hostInstance === verified.hostInstance &&
        fromMeta.capabilityGeneration > verified.capabilityGeneration
      ) {
        verifiedMismatchCache.delete(machineId);
        return fromMeta;
      }
      const intersected = intersectSnapshots(verified, fromMeta);
      if (!intersected) {
        verifiedMismatchCache.delete(machineId);
        return fromMeta;
      }
      return intersected;
    }
    return fromMeta;
  };

  const client = createE2eeCodeCollabV3Client({
    workspaceId: deps.workspaceId,
    requestEncryptedFeature: deps.requestEncryptedFeature,
    isSaveReady: async () => syncRoleEpoch() === 'owner' && deps.canWrite(),
    getTrustedContext: (machineId) => resolveReadContext(machineId as MachineId),
  });

  const settleResponse = <T extends { readonly status: string }>(
    machineId: MachineId,
    response: T | null,
    reqGlobalEpoch: number,
    reqMachineEpoch: number,
    reqRole: VerifiedE2eeMemberRole
  ): T | CodeCollabV3ErrorResponse | null => {
    const currentRole = syncRoleEpoch();
    if (currentRole !== reqRole || globalEpoch !== reqGlobalEpoch) {
      return { status: 'error', code: 'permission_denied', retryable: false };
    }
    if ((machineEpochs.get(machineId) ?? 0) !== reqMachineEpoch) {
      return { status: 'error', code: 'context_mismatch', retryable: false };
    }
    const updated = extractContextMismatch(response, currentRole);
    if (updated) {
      verifiedMismatchCache.set(machineId, updated);
    } else if (
      response &&
      typeof response === 'object' &&
      (response as Partial<CodeCollabV3ErrorResponse>).code === 'context_mismatch'
    ) {
      verifiedMismatchCache.delete(machineId);
    }
    return sanitizeMismatchResponse(response, currentRole);
  };

  return {
    async getVerifiedContext({ machineId }): Promise<CodeCollabV3ContextResponse | null> {
      const snap = await resolveReadContext(machineId);
      if (!snap) return null;
      return {
        status: 'ok',
        hostInstance: snap.hostInstance,
        capabilityGeneration: snap.capabilityGeneration,
        capabilities: snap.capabilities,
      };
    },
    async sendRequest({ machineId, method, params, options }): Promise<unknown> {
      const reqRole = syncRoleEpoch();
      if (
        reqRole !== 'owner' &&
        reqRole !== 'admin' &&
        reqRole !== 'member' &&
        reqRole !== 'guest'
      ) {
        return null;
      }
      if (
        (method === 'code-collab/v3-query' ||
          method === 'code-collab/v3-read' ||
          method === 'code-collab/v3-save') &&
        reqRole !== 'owner'
      ) {
        return null;
      }
      const reqGlobalEpoch = globalEpoch;
      const reqMachineEpoch = machineEpochs.get(machineId) ?? 0;
      const callOptions = {
        ...(options?.ownerSessionId ? { ownerSessionId: options.ownerSessionId } : {}),
      };

      if (method === 'code-collab/v3-query') {
        const res = await client.query(machineId, params as CodeCollabV3QueryRequest, callOptions);
        return settleResponse(machineId, res, reqGlobalEpoch, reqMachineEpoch, reqRole);
      }
      if (method === 'code-collab/v3-save') {
        const res = await client.save(machineId, params as CodeCollabV3SaveRequest, callOptions);
        if (!deps.canWrite()) return { status: 'error', code: 'permission_denied' };
        return settleResponse(machineId, res, reqGlobalEpoch, reqMachineEpoch, reqRole);
      }
      if (method === 'code-collab/v3-read') {
        const res = await client.read(machineId, params as CodeCollabV3ReadRequest, callOptions);
        return settleResponse(machineId, res, reqGlobalEpoch, reqMachineEpoch, reqRole);
      }
      if (method === 'code-collab/v3-diff') {
        const res = await client.diff(machineId, params as CodeCollabV3DiffRequest, callOptions);
        return settleResponse(machineId, res, reqGlobalEpoch, reqMachineEpoch, reqRole);
      }
      if (method === 'code-collab/v3-diff-read') {
        const res = await client.diffRead(
          machineId,
          params as CodeCollabV3DiffReadRequest,
          callOptions
        );
        return settleResponse(machineId, res, reqGlobalEpoch, reqMachineEpoch, reqRole);
      }
      return null;
    },
    invalidateMachine(machineId) {
      machineEpochs.set(machineId, (machineEpochs.get(machineId) ?? 0) + 1);
      verifiedMismatchCache.delete(machineId);
    },
    clear() {
      globalEpoch += 1;
      verifiedMismatchCache.clear();
    },
  };
}

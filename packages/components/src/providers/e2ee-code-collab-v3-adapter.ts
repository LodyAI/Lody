import { createE2eeCodeCollabV3Client } from '@lody/loro-streams-rpc';
import type { MachineId, MachineMeta } from '@lody/shared';
import {
  CODE_COLLAB_V3_E2EE_CAPABILITIES,
  parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta,
  resolveSupportedCodeCollabV3E2eeCapabilities,
  E2eeCodeCollabV3ContextSnapshotSchema,
  e2eeRpcPolicy,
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
  CodeCollabV3QueryRequest,
  CodeCollabV3ReadRequest,
  CodeCollabV3SaveRequest,
} from '@lody/shared/code-collab-v3';
import type { CodeCollabV3RemotePlaneAdapter } from './workspace-machine-rpc-facade';

export type VerifiedE2eeMemberRole = 'owner' | 'admin' | 'member' | 'guest' | null;

export type E2eeCodeCollabV3AdapterDeps = {
  readonly workspaceId: string;
  readonly canWrite: () => boolean;
  /**
   * Host-verified ledger member role for this account in this workspace.
   * - `owner`: eligible for machine reads, session diffs and authorized saves.
   * - `admin` | `member` | `guest`: eligible for `DiffList` and `Diff` (`sessionRead`) ONLY (`Browse`/`Files` filtered out).
   * - `null` (unknown): E2EE v3 disabled so existing paths remain intact.
   */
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

export type E2eeCodeCollabV3Adapter = CodeCollabV3RemotePlaneAdapter & {
  readonly invalidateMachine: (machineId: MachineId) => void;
  readonly clear: () => void;
};

// Machine metadata and inline context updates must expose the same role-filtered capabilities.
function filterSnapshotByVerifiedRole(
  snapshot: E2eeCodeCollabV3ContextSnapshot | null | undefined,
  role: VerifiedE2eeMemberRole,
  canWrite: boolean
): E2eeCodeCollabV3ContextSnapshot | null {
  if (!snapshot || !role) return null;
  const capabilities = resolveSupportedCodeCollabV3E2eeCapabilities(snapshot.capabilities, {
    saveExecutionReady: role === 'owner' && canWrite,
  });
  if (role !== 'owner') {
    delete capabilities.codeCollabV3E2eeBrowse;
    delete capabilities.codeCollabV3E2eeFiles;
  }
  return Object.keys(capabilities).length ? { ...snapshot, capabilities } : null;
}

function intersectSnapshots(
  verified: E2eeCodeCollabV3ContextSnapshot,
  fromMeta: E2eeCodeCollabV3ContextSnapshot
): E2eeCodeCollabV3ContextSnapshot | null {
  const intersected: Record<string, number> = {};
  for (const key of Object.values(CODE_COLLAB_V3_E2EE_CAPABILITIES)) {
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

export function createE2eeCodeCollabV3Adapter(
  deps: E2eeCodeCollabV3AdapterDeps
): E2eeCodeCollabV3Adapter {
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
    return currentRole === 'owner' ||
      currentRole === 'admin' ||
      currentRole === 'member' ||
      currentRole === 'guest'
      ? currentRole
      : null;
  };

  const resolveContext = async (
    machineId: MachineId
  ): Promise<E2eeCodeCollabV3ContextSnapshot | null> => {
    const role = syncRoleEpoch();
    if (!role) return null;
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

    const canWrite = deps.canWrite();
    const fromMeta = filterSnapshotByVerifiedRole(
      parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta(meta, {
        saveExecutionReady: canWrite,
      }),
      currentRole,
      canWrite
    );
    if (!fromMeta) {
      verifiedMismatchCache.delete(machineId);
      return null;
    }

    const verified = filterSnapshotByVerifiedRole(
      verifiedMismatchCache.get(machineId),
      currentRole,
      canWrite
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
    getTrustedContext: (machineId) => resolveContext(machineId as MachineId),
  });

  return {
    async getVerifiedContext({ machineId }): Promise<CodeCollabV3ContextResponse | null> {
      const snap = await resolveContext(machineId);
      if (!snap) return null;
      return { status: 'ok', ...snap };
    },
    async sendRequest({ machineId, method, params, options }): Promise<unknown> {
      const reqRole = syncRoleEpoch();
      if (!reqRole || (reqRole !== 'owner' && e2eeRpcPolicy(method)?.scope !== 'session-read'))
        return null;
      const reqGlobalEpoch = globalEpoch;
      const reqMachineEpoch = machineEpochs.get(machineId) ?? 0;
      let response;
      switch (method) {
        case 'code-collab/v3-query':
          response = await client.query(machineId, params as CodeCollabV3QueryRequest, options);
          break;
        case 'code-collab/v3-read':
          response = await client.read(machineId, params as CodeCollabV3ReadRequest, options);
          break;
        case 'code-collab/v3-save':
          response = await client.save(machineId, params as CodeCollabV3SaveRequest, options);
          break;
        case 'code-collab/v3-diff':
          response = await client.diff(machineId, params as CodeCollabV3DiffRequest, options);
          break;
        case 'code-collab/v3-diff-read':
          response = await client.diffRead(
            machineId,
            params as CodeCollabV3DiffReadRequest,
            options
          );
          break;
      }
      const currentRole = syncRoleEpoch();
      if (
        currentRole !== reqRole ||
        globalEpoch !== reqGlobalEpoch ||
        (method === 'code-collab/v3-save' && !deps.canWrite())
      ) {
        return { status: 'error', code: 'permission_denied', retryable: false };
      }
      if ((machineEpochs.get(machineId) ?? 0) !== reqMachineEpoch) {
        return { status: 'error', code: 'context_mismatch', retryable: false };
      }
      if (response?.status !== 'error' || response.code !== 'context_mismatch') return response;

      const { hostInstance, capabilityGeneration, capabilities } = response;
      const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse({
        hostInstance,
        capabilityGeneration,
        capabilities,
      });
      const updated = filterSnapshotByVerifiedRole(parsed.data, currentRole, deps.canWrite());
      if (!updated) {
        verifiedMismatchCache.delete(machineId);
        return { status: 'error', code: 'context_mismatch' };
      }
      verifiedMismatchCache.set(machineId, updated);
      return { ...response, ...updated };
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

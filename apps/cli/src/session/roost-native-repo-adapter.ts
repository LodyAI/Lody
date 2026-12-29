import { join } from 'node:path';
import { Effect, Semaphore } from 'effect';
import { getLoroSessionHistoryStreamId, type WorkspaceId } from '@lody/shared';
import type { NativeRoostOwner, NativeRoostRepoClient } from '@lody/shared/node/native-repo';
import {
  RepoRoostNativeClient,
  RepoRoostNodeStream,
  type RepoRoostNativeClientOptions,
} from '@lody/shared/node/native-roost-client';
import type { SessionDocument } from '@/lib/loro/doc';
import {
  createRoostSessionBackendFactory,
  type RoostSessionBackendServices,
} from './roost-session-backend';
import {
  createRoostNodeSessionServicesForLease,
  defaultRoostDatabasePath,
} from './roost-node-session';
import type { SessionBackendFactory } from './session-backend';
import { loadRoostOwnerLegacy } from './roost-writer-identity';

export { RepoRoostNativeClient, RepoRoostNodeStream, type RepoRoostNativeClientOptions };

export type NativeRoostSessionOptions = {
  readonly client: NativeRoostRepoClient;
  readonly workspaceId: WorkspaceId;
  readonly owner?: NativeRoostOwner;
  readonly identityDbPath?: string;
  readonly remotePeerWrite?: boolean;
  readonly disableAutoRead?: boolean;
  readonly expectsCloudSync?: boolean | (() => boolean);
  readonly adapter?: RepoRoostNativeClient;
  readonly projectionLanes?: Semaphore.Semaphore;
};

export async function createNativeRoostSessionServices(
  sessionDoc: SessionDocument,
  options: NativeRoostSessionOptions
): Promise<RoostSessionBackendServices> {
  const identityPath =
    options.identityDbPath ??
    (sessionDoc.encryptedRepositoryDirectory
      ? join(sessionDoc.encryptedRepositoryDirectory, 'roost', 'history.sqlite3')
      : defaultRoostDatabasePath());
  const ownsAdapter = !options.adapter;
  const adapter =
    options.adapter ??
    new RepoRoostNativeClient(
      options.client,
      options.workspaceId,
      options.owner ?? (await loadRoostOwnerLegacy(identityPath)),
      options.expectsCloudSync !== undefined
        ? { expectsCloudSync: options.expectsCloudSync }
        : undefined
    );
  const projectionLanes = options.projectionLanes ?? Effect.runSync(Semaphore.make(8));
  const streamId = getLoroSessionHistoryStreamId(options.workspaceId, sessionDoc.sessionId);
  const baseServices = await createRoostNodeSessionServicesForLease(
    sessionDoc,
    {
      client: adapter,
      owner: adapter.owner,
      projectionLanes,
      isSyncedToCloud: () => adapter.isCloudSynced(),
      release: async () => {
        if (ownsAdapter) await adapter.closeAsync();
      },
    },
    {
      remotePeerWrite: options.remotePeerWrite,
      disableAutoRead: options.disableAutoRead,
    }
  );
  return {
    ...baseServices,
    waitUntilSynced: async (syncOptions) => {
      await baseServices.flushLocalWrites?.();
      if (sessionDoc.syncRoostHistory) {
        return await sessionDoc.syncRoostHistory(syncOptions);
      }
      return await adapter.syncStream(streamId, syncOptions);
    },
  };
}

export function guardRemoteEncryptedNativeRoostServices(
  services: RoostSessionBackendServices,
  assertWriteAllowed: () => Promise<void>
): RoostSessionBackendServices {
  const guardAsyncObject = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          await assertWriteAllowed();
          return await value.apply(obj, args);
        };
      },
    });
  return {
    ...services,
    sessionData: {
      ...services.sessionData,
      commands: guardAsyncObject(services.sessionData.commands),
      snapshots: {
        ...services.sessionData.snapshots,
        copyFrom: async (...args) => {
          await assertWriteAllowed();
          return await services.sessionData.snapshots.copyFrom(...args);
        },
      },
      ...(services.sessionData.inputAcceptance
        ? { inputAcceptance: guardAsyncObject(services.sessionData.inputAcceptance) }
        : {}),
    },
    agentWrites: {
      setTurnField: async (...args) => {
        await assertWriteAllowed();
        return await services.agentWrites.setTurnField(...args);
      },
      markTurnSeen: () => false,
      openAssistantTurn: async (...args) => {
        await assertWriteAllowed();
        return await services.agentWrites.openAssistantTurn(...args);
      },
      applyAgentBatch: async (...args) => {
        await assertWriteAllowed();
        return await services.agentWrites.applyAgentBatch(...args);
      },
    },
    setPlan: async (...args) => {
      await assertWriteAllowed();
      return await services.setPlan(...args);
    },
    ...(services.adoptPermissionOutcome
      ? {
          adoptPermissionOutcome: async (...args) => {
            await assertWriteAllowed();
            return await services.adoptPermissionOutcome!(...args);
          },
        }
      : {}),
  };
}

export function createNativeRoostSessionBackendFactory(
  resolveOptions: (
    sessionDoc: SessionDocument
  ) => NativeRoostSessionOptions | Promise<NativeRoostSessionOptions>
): SessionBackendFactory {
  return createRoostSessionBackendFactory(async (sessionDoc) =>
    createNativeRoostSessionServices(sessionDoc, await resolveOptions(sessionDoc))
  );
}

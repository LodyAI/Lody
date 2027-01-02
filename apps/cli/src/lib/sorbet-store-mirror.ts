/*
 * Mirrors the machine's Sorbet store into its Machine Flock as descriptors, so
 * a client without Machine RPC can draw its Providers.
 */
import { existsSync } from 'node:fs';
import { openSorbetControl, type CustomProviderDefinition } from '@sorbetai/control';
import '@/agent/sorbet-oauth-flows';
import type {
  MachineId,
  SorbetMirrorModel,
  SorbetMirrorProvider,
  SorbetStoreMirror,
} from '@lody/shared';

import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getSorbetDataDirectory } from './sorbet-data-directory';

/**
 * How often a running daemon re-reads a store nothing asked about. Combined with
 * the immediate mirror after every RPC mutation, this bounds the staleness of a
 * change made outside Lody, which is what the row's `mirroredAt` tells a reader.
 */
export const SORBET_STORE_MIRROR_INTERVAL_MS = 5 * 60_000;

/** A stored endpoint as the mirror row carries it; curated model fields stay Sorbet's. */
export function toSorbetMirrorProvider(provider: CustomProviderDefinition): SorbetMirrorProvider {
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    ...(provider.authMode !== undefined ? { authMode: provider.authMode } : {}),
    ...(provider.kind !== undefined ? { kind: provider.kind } : {}),
    ...(provider.presetId !== undefined ? { presetId: provider.presetId } : {}),
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
    })),
  };
}

/**
 * One paid-for read of the whole store. All three families come from one control
 * handle so a single read cannot interleave a Provider list with a catalog that
 * already includes a Provider it does not (or the other way round).
 */
export async function readSorbetStore(
  dataDirectory?: string,
  signal?: AbortSignal
): Promise<SorbetStoreMirror> {
  const control = await openSorbetControl({
    ...(dataDirectory !== undefined ? { dataDirectory } : {}),
    signal,
  });
  try {
    const credentials = await control.credentials.list({ signal });
    const providers = await control.providers.listCustom({ signal });
    const models = await control.providers.availableModels({ signal });
    return {
      credentials: credentials.map((credential) => ({
        providerId: credential.providerId,
        type: credential.type,
      })),
      providers: providers.map(toSorbetMirrorProvider),
      models: models.map((model): SorbetMirrorModel => ({
        selector: model.selector,
        providerId: model.providerId,
        modelId: model.modelId,
        displayName: model.displayName,
      })),
    };
  } finally {
    await control.close();
  }
}

export function hasClaimableSorbetStore(mirror: SorbetStoreMirror): boolean {
  return mirror.credentials.length > 0 || mirror.providers.length > 0;
}

export type SorbetStoreMirrorOptions = {
  document: Pick<LoroDocumentManager, 'writeSorbetStoreMirror'>;
  machineId: MachineId;
  /** Defaults to this daemon's own Sorbet data directory. */
  dataDirectory?: string;
  logger?: { warn: (message: string) => void; debug: (message: string) => void };
  /**
   * Invoked when the machine's Sorbet store already contains persisted credentials
   * or custom providers so the daemon can auto-claim `builtin/sorbet` (respecting
   * Machine Flock sync readiness and `builtinAgentOptOut`).
   */
  onClaimableStore?: (mirror: SorbetStoreMirror) => void | Promise<void>;
};

/**
 * Reads the machine's store and publishes it to this workspace's Machine Flock.
 * Resolves whether the rows changed. A store this machine never created is left
 * alone: opening control would create the directory and make every Lody machine
 * claim a Sorbet install it does not have.
 */
export function createSorbetStoreMirror(options: SorbetStoreMirrorOptions) {
  const dataDirectory = options.dataDirectory ?? getSorbetDataDirectory();
  return async function mirrorSorbetStore(signal?: AbortSignal): Promise<boolean> {
    if (!existsSync(dataDirectory)) return false;
    let mirror: SorbetStoreMirror;
    try {
      // Omit an explicit path for the real store: Sorbet resolves its own data directory.
      mirror = await readSorbetStore(options.dataDirectory, signal);
    } catch (error) {
      options.logger?.warn(`Sorbet store mirror failed to read: ${String(error)}`);
      return false;
    }
    const changed = await options.document.writeSorbetStoreMirror(options.machineId, mirror);
    if (hasClaimableSorbetStore(mirror)) {
      try {
        await options.onClaimableStore?.(mirror);
      } catch (error) {
        options.logger?.warn(`Sorbet store auto-claim failed: ${String(error)}`);
      }
    }
    return changed;
  };
}

export type SorbetStoreMirrorLoop = {
  /** Re-reads the store once; concurrent callers share the run in flight. */
  refresh: () => Promise<boolean>;
  start: () => void;
  stop: () => void;
};

/**
 * The daemon's lifetime-bounded mirror: one read at start, then the periodic
 * probe. The timer is unref'd so a pending mirror can never hold the process
 * open, and `stop` makes the loop testable without leaking a timer into a test
 * run.
 */
export function startSorbetStoreMirrorLoop(
  options: SorbetStoreMirrorOptions
): SorbetStoreMirrorLoop {
  const run = createSorbetStoreMirror(options);
  type RefreshBatch = {
    readStarted: boolean;
    promise: Promise<boolean>;
    resolve: (changed: boolean) => void;
    reject: (error: unknown) => void;
  };
  let activeBatch: RefreshBatch | null = null;
  let queuedBatch: RefreshBatch | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const createBatch = (): RefreshBatch => {
    let resolve!: (changed: boolean) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<boolean>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { readStarted: false, promise, resolve, reject };
  };

  const pump = (initial: RefreshBatch): void => {
    let current: RefreshBatch | null = initial;
    activeBatch = initial;
    void (async () => {
      while (current) {
        activeBatch = current;
        // Coalesce same-tick callers before the store read actually starts; any
        // caller arriving after `readStarted = true` gets a fresh post-mutation read.
        await Promise.resolve();
        current.readStarted = true;
        try {
          current.resolve(await run());
        } catch (error) {
          current.reject(error);
        }
        current = queuedBatch;
        queuedBatch = null;
      }
    })().finally(() => {
      activeBatch = null;
    });
  };

  const refresh = (): Promise<boolean> => {
    if (!activeBatch) {
      const batch = createBatch();
      pump(batch);
      return batch.promise;
    }
    if (!activeBatch.readStarted) {
      return activeBatch.promise;
    }
    if (!queuedBatch) {
      queuedBatch = createBatch();
    }
    return queuedBatch.promise;
  };

  return {
    refresh,
    start: () => {
      if (timer) return;
      void refresh().catch((error) => options.logger?.warn(String(error)));
      timer = setInterval(() => {
        void refresh().catch((error) => options.logger?.warn(String(error)));
      }, SORBET_STORE_MIRROR_INTERVAL_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
      options.logger?.debug('Sorbet store mirror stopped');
    },
  };
}

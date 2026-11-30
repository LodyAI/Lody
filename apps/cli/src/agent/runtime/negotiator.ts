/**
 * L3 Native Effect v4 `ProtocolNegotiator` & `ProtocolVersionCache` (`runtime/negotiator.ts`).
 *
 * Orchestrates V2-first ACP protocol negotiation with child `Scope` resource safety and
 * `(agentIdentityKey, versionKey)` version caching so known V1 agents skip the V2 probe
 * on subsequent spawns while automatically re-probing when an adapter upgrades.
 *
 * Boundary invariants:
 * - Zero imports from `@agentclientprotocol/sdk*` or `acp-extension-core`.
 * - Zero `Effect.run*`, `ManagedRuntime.run*`, `new Promise`, `setTimeout`, or `setInterval`.
 */

import type { AgentProtocolVersion } from '@lody/shared/agent-domain';
import { Context, Effect, Exit, Layer, Predicate, Scope } from 'effect';

/** Composite cache key identifying an agent configuration and its resolved binary/package version. */
export interface ProtocolVersionCacheKey {
  readonly agentIdentityKey: string;
  readonly versionKey?: string;
}

/** Serialize a `ProtocolVersionCacheKey` into a canonical snapshot map key. */
export const formatProtocolVersionCacheKey = (key: ProtocolVersionCacheKey): string =>
  `${key.agentIdentityKey}@${key.versionKey ?? 'default'}`;

/** Backing store for negotiated protocol versions, exportable into `MachineMeta`. */
export interface ProtocolVersionCacheStore {
  get(key: ProtocolVersionCacheKey): AgentProtocolVersion | undefined;
  set(key: ProtocolVersionCacheKey, version: AgentProtocolVersion): void;
  delete(key: ProtocolVersionCacheKey): void;
  clear(): void;
  exportSnapshot(): Readonly<Record<string, AgentProtocolVersion>>;
  importSnapshot(snapshot: Readonly<Record<string, unknown>>): void;
}

/** Create an isolated in-memory `ProtocolVersionCacheStore`. */
export const createProtocolVersionCacheStore = (
  initialSnapshot?: Readonly<Record<string, unknown>>
): ProtocolVersionCacheStore => {
  const entries = new Map<string, AgentProtocolVersion>();

  const store: ProtocolVersionCacheStore = {
    get(key) {
      return entries.get(formatProtocolVersionCacheKey(key));
    },
    set(key, version) {
      entries.set(formatProtocolVersionCacheKey(key), version);
    },
    delete(key) {
      entries.delete(formatProtocolVersionCacheKey(key));
    },
    clear() {
      entries.clear();
    },
    exportSnapshot() {
      const out: Record<string, AgentProtocolVersion> = {};
      for (const [k, v] of entries) {
        out[k] = v;
      }
      return out;
    },
    importSnapshot(snapshot) {
      for (const [k, v] of Object.entries(snapshot)) {
        if (v === 1 || v === 2) {
          entries.set(k, v);
        }
      }
    },
  };

  if (initialSnapshot && Predicate.isObject(initialSnapshot)) {
    store.importSnapshot(initialSnapshot);
  }

  return store;
};

/** Effect v4 service interface for `ProtocolVersionCache`. */
export interface ProtocolVersionCacheApi {
  readonly store: ProtocolVersionCacheStore;
  readonly lookup: (
    key: ProtocolVersionCacheKey
  ) => Effect.Effect<AgentProtocolVersion | undefined>;
  readonly record: (
    key: ProtocolVersionCacheKey,
    version: AgentProtocolVersion
  ) => Effect.Effect<void>;
  readonly invalidate: (key: ProtocolVersionCacheKey) => Effect.Effect<void>;
  readonly exportSnapshot: Effect.Effect<Readonly<Record<string, AgentProtocolVersion>>>;
  readonly importSnapshot: (snapshot: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
}

/** Effect Service tag for `ProtocolVersionCache`. */
export class ProtocolVersionCache extends Context.Service<
  ProtocolVersionCache,
  ProtocolVersionCacheApi
>()('lody/cli/agent/runtime/ProtocolVersionCache') {
  static readonly make = (backingStore?: ProtocolVersionCacheStore): ProtocolVersionCacheApi => {
    const store = backingStore ?? createProtocolVersionCacheStore();
    return ProtocolVersionCache.of({
      store,
      lookup: (key) => Effect.sync(() => store.get(key)),
      record: (key, version) =>
        Effect.sync(() => {
          store.set(key, version);
        }),
      invalidate: (key) =>
        Effect.sync(() => {
          store.delete(key);
        }),
      exportSnapshot: Effect.sync(() => store.exportSnapshot()),
      importSnapshot: (snapshot) =>
        Effect.sync(() => {
          store.importSnapshot(snapshot);
        }),
    });
  };

  static readonly layer = (backingStore?: ProtocolVersionCacheStore) =>
    Layer.succeed(ProtocolVersionCache, ProtocolVersionCache.make(backingStore));
}

/** Outcome returned by a V2 handshake probe inside its child `Scope`. */
export type ProtocolProbeOutcome<V2Session, V1Session> =
  | { readonly kind: 'v2'; readonly session: V2Session }
  | { readonly kind: 'downgraded_v1'; readonly reusableV1Session?: V1Session }
  | { readonly kind: 'unsupported_v2' };

/** Discriminated result of `negotiateAgentProtocol`. */
export type NegotiatedProtocolResult<V2Session, V1Session> =
  | {
      readonly protocolVersion: 2;
      readonly session: V2Session;
      readonly usedCachedVersion: boolean;
    }
  | {
      readonly protocolVersion: 1;
      readonly session: V1Session;
      readonly usedCachedVersion: boolean;
    };

/**
 * Negotiate an ACP connection with V2-first preference, `ProtocolVersionCache` memoization,
 * and child `Scope` resource cleanup when a V2 probe must fall back to a fresh V1 spawn.
 */
export const negotiateAgentProtocol = Effect.fnUntraced(function* <
  V2Session,
  V1Session,
  E,
  R1,
  R2,
>(options: {
  readonly cacheKey?: ProtocolVersionCacheKey;
  readonly preferredVersion?: AgentProtocolVersion;
  readonly probeV2: Effect.Effect<ProtocolProbeOutcome<V2Session, V1Session>, E, R1 | Scope.Scope>;
  readonly connectV1Fresh: Effect.Effect<V1Session, E, R2 | Scope.Scope>;
}): Effect.fn.Return<
  NegotiatedProtocolResult<V2Session, V1Session>,
  E,
  ProtocolVersionCache | Scope.Scope | Exclude<R1, Scope.Scope> | Exclude<R2, Scope.Scope>
> {
  const cache = yield* ProtocolVersionCache;
  const callerScope = yield* Scope.Scope;

  if (options.preferredVersion === 1) {
    const v1Session = yield* Scope.provide(callerScope)(options.connectV1Fresh);
    return {
      protocolVersion: 1,
      session: v1Session,
      usedCachedVersion: false,
    };
  }

  if (options.preferredVersion !== 2 && options.cacheKey) {
    const cached = yield* cache.lookup(options.cacheKey);
    if (cached === 1) {
      const v1Session = yield* Scope.provide(callerScope)(options.connectV1Fresh);
      return {
        protocolVersion: 1,
        session: v1Session,
        usedCachedVersion: true,
      };
    }
  }

  const probeScope = yield* Scope.fork(callerScope);
  const probeExit = yield* Effect.exit(Scope.provide(probeScope)(options.probeV2));

  if (Exit.isFailure(probeExit)) {
    yield* Scope.close(probeScope, probeExit);
    return yield* Effect.failCause(probeExit.cause);
  }

  const outcome = probeExit.value;

  if (outcome.kind === 'v2') {
    if (options.cacheKey) {
      yield* cache.record(options.cacheKey, 2);
    }
    return {
      protocolVersion: 2,
      session: outcome.session,
      usedCachedVersion: false,
    };
  }

  if (options.cacheKey) {
    yield* cache.record(options.cacheKey, 1);
  }

  if (outcome.kind === 'downgraded_v1' && outcome.reusableV1Session !== undefined) {
    return {
      protocolVersion: 1,
      session: outcome.reusableV1Session,
      usedCachedVersion: false,
    };
  }

  yield* Scope.close(probeScope, Exit.void);
  const freshV1 = yield* Scope.provide(callerScope)(options.connectV1Fresh);
  return {
    protocolVersion: 1,
    session: freshV1,
    usedCachedVersion: false,
  };
});

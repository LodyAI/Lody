import { Cause, Effect, Exit, Scope } from 'effect';
import {
  GitCredentialBroker,
  type GitCredentialBrokerSessionContext,
  type GitCredentialLease,
} from '@/lib/git-credential-broker';

/** Runtime capability, deliberately excluded from serializable/mutable SessionConfig. */
export type SessionCredentials =
  | { readonly mode: 'native'; readonly ownerUserId?: string; release(): Promise<void> }
  | { readonly mode: 'managed'; readonly lease: GitCredentialLease; release(): Promise<void> };

export const nativeSessionCredentials: SessionCredentials = {
  mode: 'native',
  release: async () => {},
};

/**
 * Native credentials bound to the machine owner who started a non-GitHub session,
 * so ownership transfer still retires the live process before a non-owner continues.
 */
export const createOwnerNativeSessionCredentials = (ownerUserId: string): SessionCredentials => ({
  mode: 'native',
  ownerUserId,
  release: async () => {},
});

/**
 * Temporary Promise boundary for Session/SessionManager. The broker acquisition
 * is Effect-native; the same scope follows preparation into the adopted Session.
 * No scope or authority is copied through launch-config merges.
 * @deprecated Effect owners should acquire broker.acquireContext in their scope.
 */
export function acquireSessionCredentialsLegacy(
  broker: GitCredentialBroker,
  context: GitCredentialBrokerSessionContext
): SessionCredentials {
  return acquirePreparedSessionCredentialsLegacy(broker, context, () => {});
}

/**
 * Acquires a broker lease and runs synchronous session-env preparation inside
 * one Effect Scope. If `prepare` throws, Effect automatically closes the Scope
 * and revokes the lease before rethrowing, eliminating manual try/catch cleanup.
 */
export function acquirePreparedSessionCredentialsLegacy(
  broker: GitCredentialBroker,
  context: GitCredentialBrokerSessionContext,
  prepare: (lease: GitCredentialLease) => void
): Extract<SessionCredentials, { mode: 'managed' }> {
  const scope = Scope.makeUnsafe();
  const program = Effect.gen(function* () {
    const lease = yield* broker.acquireContext(context);
    yield* Effect.try({
      try: () => prepare(lease),
      catch: (cause) => cause,
    });
    return lease;
  });
  const acquired = Effect.runSyncExit(Scope.provide(program, scope));
  if (Exit.isFailure(acquired)) {
    Effect.runSync(Scope.close(scope, acquired));
    throw Cause.squash(acquired.cause);
  }
  let closing: Promise<void> | undefined;
  return {
    mode: 'managed',
    lease: acquired.value,
    release: () =>
      (closing ??= Effect.runPromiseExit(Scope.close(scope, Exit.void)).then((exit) => {
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      })),
  };
}

import { Cause, Effect, Exit } from 'effect';
import type { GitIdentityAccountProfile, MemberGitIdentityPreference } from '@lody/shared';
import type { Logger } from '@/utils/logger';

export const GIT_IDENTITY_PROFILE_TIMEOUT_MS = 3_000;

const resolveBoundedLookup = <T>(
  lookup: () => Promise<T | null | undefined>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string,
  label: string
) =>
  Effect.tryPromise({ try: lookup, catch: (error) => error }).pipe(
    Effect.timeout(GIT_IDENTITY_PROFILE_TIMEOUT_MS),
    Effect.map((value) => value ?? undefined),
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn(
          `[${context}] Git identity ${label} outcome=${Cause.isTimeoutError(error) ? 'timeout' : 'rejected'}; falling back`
        );
        return undefined;
      })
    )
  );

export const resolveAccountProfile = Effect.fnUntraced(function* (
  lookup: () => Promise<GitIdentityAccountProfile | null>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string
) {
  return yield* resolveBoundedLookup(lookup, logger, context, 'account lookup');
});

export const resolveGitIdentityPreference = Effect.fnUntraced(function* (
  lookup: () => Promise<MemberGitIdentityPreference | undefined>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string
) {
  return yield* resolveBoundedLookup(lookup, logger, context, 'preference lookup');
});

/** @deprecated Temporary Promise boundary for SessionManager. */
export async function resolveAccountProfileLegacy(
  lookup: () => Promise<GitIdentityAccountProfile | null>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string,
  signal?: AbortSignal
): Promise<GitIdentityAccountProfile | undefined> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(resolveAccountProfile(lookup, logger, context), {
    signal,
  });
  signal?.throwIfAborted();
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}

/** @deprecated Temporary Promise boundary for SessionManager. */
export async function resolveGitIdentityPreferenceLegacy(
  lookup: () => Promise<MemberGitIdentityPreference | undefined>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string,
  signal?: AbortSignal
): Promise<MemberGitIdentityPreference | undefined> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(resolveGitIdentityPreference(lookup, logger, context), {
    signal,
  });
  signal?.throwIfAborted();
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}

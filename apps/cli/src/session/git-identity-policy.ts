import { Cause, Effect, Exit } from 'effect';
import type { GitIdentityAccountProfile } from '@lody/shared';
import type { Logger } from '@/utils/logger';

export const GIT_IDENTITY_PROFILE_TIMEOUT_MS = 3_000;

/**
 * Bound a cloud account-profile lookup for Git commit identity resolution so
 * cloud latency or outages never block session startup or turn dispatch.
 */
export const resolveAccountProfile = Effect.fnUntraced(function* (
  lookup: () => Promise<GitIdentityAccountProfile | null>,
  logger: Pick<Logger, 'debug' | 'warn'>,
  context: string
) {
  return yield* Effect.tryPromise({ try: lookup, catch: (error) => error }).pipe(
    Effect.timeout(GIT_IDENTITY_PROFILE_TIMEOUT_MS),
    Effect.map((profile) => profile ?? undefined),
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn(
          `[${context}] Git identity account lookup outcome=${Cause.isTimeoutError(error) ? 'timeout' : 'rejected'}; falling back`
        );
        return undefined;
      })
    )
  );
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

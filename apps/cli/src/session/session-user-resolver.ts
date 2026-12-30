import { Effect } from 'effect';
import {
  buildGitHubNoreplyEmail,
  buildMissingEmail,
  isMissingEmail,
  type WorkspaceId,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { CloudWorkspaceUserProfile } from '@lody/platform';

export type SessionUserProfile = {
  id: string;
  name: string;
  email: string;
};

/** Raw workspace-member profile as returned by the CLI-token Convex query. */
type WorkspaceUserProfileQuery = (userId: string) => Promise<CloudWorkspaceUserProfile | null>;

const USER_PROFILE_TIMEOUT_MS = 60_000;
const USER_DISPLAY_NAME_TIMEOUT_MS = 2_500;
const USER_PROFILE_CACHE_TTL_MS = 5 * 60_000;
const USER_PROFILE_STALE_RETRY_BACKOFF_MS = 15_000;
const USER_DISPLAY_NAME_CACHE_MAX_ENTRIES = 500;

const trimNonEmpty = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

/** Extract a human-readable display name from a workspace-member cloud profile. */
export const formatCloudWorkspaceUserDisplayName = (
  profile: CloudWorkspaceUserProfile | null | undefined
): string | undefined => {
  if (!profile) return undefined;
  const direct = trimNonEmpty(profile.name) ?? trimNonEmpty(profile.githubLogin);
  if (direct) return direct;
  const email = trimNonEmpty(profile.email);
  if (email && !isMissingEmail(email)) {
    const localPart = trimNonEmpty(email.split('@')[0]);
    if (localPart) return localPart;
  }
  return undefined;
};

/** Map a workspace-member profile to a commit identity, or a missing-email placeholder. */
export const sessionUserProfileFromCloud = (
  userId: string,
  profile: CloudWorkspaceUserProfile
): SessionUserProfile => {
  const accountEmail = trimNonEmpty(profile.email);
  // A stored missing-email placeholder is not a commit identity; a GitHub
  // no-reply address is, and it keeps the commit attributed to the same
  // GitHub account that opens the pull request.
  const email =
    (accountEmail && !isMissingEmail(accountEmail) ? accountEmail : undefined) ??
    buildGitHubNoreplyEmail(profile.githubAccountId, profile.githubLogin) ??
    accountEmail ??
    buildMissingEmail('lody', userId);
  const name = trimNonEmpty(profile.name) ?? trimNonEmpty(profile.githubLogin) ?? email;
  return { id: userId, name, email };
};

type CachedUserEntry = {
  promise: Promise<SessionUserProfile>;
  settledValue?: SessionUserProfile;
  expiresAt: number;
};

/**
 * Resolves the requesting user's account profile for a session turn.
 *
 * Non-owner profiles must go through the CLI-token query: the daemon holds an API-key CLI
 * token rather than a Convex JWT, so the JWT-only `auth.getUserById` always
 * resolved to nothing here and every session ended up committing under the
 * host's git identity (the machine owner) instead of the user who started it.
 */
export class SessionUserResolver {
  private readonly queryProfile: WorkspaceUserProfileQuery;
  private readonly cache = new Map<string, CachedUserEntry>();
  private readonly displayNameCache = new Map<
    string,
    { promise: Promise<string | undefined>; settledValue?: string; expiresAt: number }
  >();

  constructor(
    private readonly logger: Logger,
    private readonly workspaceId: WorkspaceId,
    queryProfile: WorkspaceUserProfileQuery,
    private readonly machineOwnerUserId?: string,
    private readonly now: () => number = Date.now
  ) {
    this.queryProfile = queryProfile;
  }

  async resolve(userId: string): Promise<SessionUserProfile> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return {
        id: userId,
        name: userId,
        email: buildMissingEmail('lody', userId),
      };
    }

    // Owner turns resolve their machine Git configuration first without blocking
    // dispatch on a cloud profile query; SessionManager queries on demand only
    // when the owner's configured Lody identity is actually needed.
    if (normalizedUserId === this.machineOwnerUserId) {
      return this.fallbackUser(normalizedUserId);
    }

    const currentTime = this.now();
    const existing = this.cache.get(normalizedUserId);
    if (existing && (existing.settledValue === undefined || currentTime < existing.expiresAt)) {
      return await existing.promise;
    }

    const staleFallback =
      existing?.settledValue && !isMissingEmail(existing.settledValue.email)
        ? existing.settledValue
        : undefined;
    const entry: CachedUserEntry = {
      promise: Promise.resolve(this.fallbackUser(normalizedUserId)),
      expiresAt: currentTime + USER_PROFILE_CACHE_TTL_MS,
    };
    const request = this.fetchUser(normalizedUserId)
      .then((resolved) => {
        if (this.cache.get(normalizedUserId) === entry) {
          if (isMissingEmail(resolved.email)) {
            this.cache.delete(normalizedUserId);
          } else {
            entry.settledValue = resolved;
            entry.expiresAt = this.now() + USER_PROFILE_CACHE_TTL_MS;
          }
        }
        return resolved;
      })
      .catch((error: unknown) => {
        if (this.cache.get(normalizedUserId) === entry) {
          if (staleFallback) {
            entry.settledValue = staleFallback;
            entry.expiresAt = this.now() + USER_PROFILE_STALE_RETRY_BACKOFF_MS;
          } else {
            this.cache.delete(normalizedUserId);
          }
        }
        this.logger.debug(
          `[session-user-resolver] Failed to resolve user ${normalizedUserId} in workspace ${this.workspaceId}: ${formatErrorMessage(error)}`
        );
        return staleFallback ?? this.fallbackUser(normalizedUserId);
      });
    entry.promise = request;
    this.cache.set(normalizedUserId, entry);
    return await request;
  }

  /**
   * Best-effort human display name lookup for any workspace member (including
   * the machine owner) with a short timeout and in-memory TTL cache.
   */
  async resolveDisplayName(userId: string): Promise<string | undefined> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) return undefined;

    const currentTime = this.now();
    const existing = this.displayNameCache.get(normalizedUserId);
    if (existing && currentTime < existing.expiresAt) {
      return existing.settledValue ?? (await existing.promise);
    }

    const entry: {
      promise: Promise<string | undefined>;
      settledValue?: string;
      expiresAt: number;
    } = {
      promise: Promise.resolve(undefined),
      expiresAt: currentTime + USER_PROFILE_CACHE_TTL_MS,
    };
    const request = Effect.runPromise(
      Effect.tryPromise(() => this.queryProfile(normalizedUserId)).pipe(
        Effect.timeout(USER_DISPLAY_NAME_TIMEOUT_MS)
      )
    )
      .then((profile) => {
        const displayName = formatCloudWorkspaceUserDisplayName(profile);
        if (this.displayNameCache.get(normalizedUserId) === entry) {
          if (displayName) {
            entry.settledValue = displayName;
            entry.expiresAt = this.now() + USER_PROFILE_CACHE_TTL_MS;
          } else {
            entry.expiresAt = this.now() + USER_PROFILE_STALE_RETRY_BACKOFF_MS;
          }
        }
        return displayName;
      })
      .catch((error: unknown) => {
        if (this.displayNameCache.get(normalizedUserId) === entry) {
          entry.expiresAt = this.now() + USER_PROFILE_STALE_RETRY_BACKOFF_MS;
        }
        this.logger.debug(
          `[session-user-resolver] Display name lookup skipped for ${normalizedUserId} in workspace ${this.workspaceId}: ${formatErrorMessage(error)}`
        );
        return existing?.settledValue;
      });
    entry.promise = request;
    if (
      !this.displayNameCache.has(normalizedUserId) &&
      this.displayNameCache.size >= USER_DISPLAY_NAME_CACHE_MAX_ENTRIES
    ) {
      const oldestKey = this.displayNameCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.displayNameCache.delete(oldestKey);
      }
    }
    this.displayNameCache.set(normalizedUserId, entry);
    return await request;
  }

  clear(): void {
    this.cache.clear();
    this.displayNameCache.clear();
  }

  private async fetchUser(userId: string): Promise<SessionUserProfile> {
    const profile = await Effect.runPromise(
      Effect.tryPromise(() => this.queryProfile(userId)).pipe(
        Effect.timeout(USER_PROFILE_TIMEOUT_MS)
      )
    );
    if (!profile) {
      this.logger.debug(
        `[session-user-resolver] User ${userId} not resolvable in workspace ${this.workspaceId}; using placeholder identity`
      );
      return this.fallbackUser(userId);
    }
    return this.toSessionUserProfile(userId, profile);
  }

  private toSessionUserProfile(
    userId: string,
    profile: CloudWorkspaceUserProfile
  ): SessionUserProfile {
    return sessionUserProfileFromCloud(userId, profile);
  }

  private fallbackUser(userId: string): SessionUserProfile {
    const email = buildMissingEmail('lody', userId);
    return {
      id: userId,
      name: email,
      email,
    };
  }
}

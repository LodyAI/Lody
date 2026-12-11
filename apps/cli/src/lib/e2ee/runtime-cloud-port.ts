import type { CloudPort, CloudGithubTokenPort } from '@lody/platform';
import {
  selectSealedNotificationContent,
  sealPushNotification,
  type NotificationSealer,
} from '@/lib/notifications/sealed-notification-content';

/** Encrypted CLI keys cannot delegate another account's personal GitHub identity. */
export function encryptedGithubTokenPort(
  source: CloudGithubTokenPort | null,
  accountId?: string
): CloudGithubTokenPort | null {
  return (
    source && {
      createTokenManager(workspaceId) {
        const manager = source.createTokenManager(workspaceId);
        const ownAccount = (requester: string) => !!accountId && requester === accountId;
        return {
          startAutoRefresh: () => manager.startAutoRefresh(),
          shutdown: () => manager.shutdown(),
          retainRepoOwner: (repo) => manager.retainRepoOwner(repo),
          invalidate: (repo, context) => manager.invalidate(repo, context),
          invalidateAll: () => manager.invalidateAll(),
          getAppTokenForRepo: (repo) => manager.getAppTokenForRepo(repo),
          getAppTokenInfoForRepo: (repo) => manager.getAppTokenInfoForRepo(repo),
          getCredentialPolicy: (context, signal) =>
            ownAccount(context.requesterUserId)
              ? manager.getCredentialPolicy(context, signal)
              : Promise.resolve({ personalEnabled: false }),
          getCredentialCandidate: (repo, context, source, invalidated) => {
            if (ownAccount(context.requesterUserId))
              return manager.getCredentialCandidate(repo, context, source, invalidated);
            if (source === 'personal')
              return Promise.resolve({ available: false, reason: 'personal_unavailable' });
            return manager
              .getAppTokenForRepo(repo)
              .then((token) => ({ token, tokenSource: 'app' as const }));
          },
          getWriteTokenForRepo: (repo, context) =>
            ownAccount(context.requesterUserId)
              ? manager.getWriteTokenForRepo(repo, context)
              : manager.getAppTokenForRepo(repo),
          getWriteTokenInfoForRepo: (repo, context) =>
            ownAccount(context.requesterUserId)
              ? manager.getWriteTokenInfoForRepo(repo, context)
              : manager.getAppTokenInfoForRepo(repo),
        };
      },
    }
  );
}

/**
 * Cloud capabilities an encrypted workspace runtime may keep. Unimplemented
 * channels cannot inherit their ordinary plaintext sinks.
 *
 * - The attachment relay base URL stays: encrypted attachments upload and download
 *   opaque parts there with the workspace-scoped attachment token, and
 *   MessageHandler fences every plaintext attachment path in encrypted workspaces.
 * - Remote preview tunnels stay available: encrypted preview controls arrive through
 *   verified feature RPC and reuse the Quick Tunnel
 *   ([decision](../../../../../.agents/notes/implemented/feature/2026-10-28-e2ee-file-preview-availability.md)).
 *   The ordinary cloud proof verifier and simulator relay stay closed.
 */
export function encryptedRuntimeCloudPort(
  port: CloudPort,
  accountId?: string,
  sealNotification?: NotificationSealer
): CloudPort {
  const access = port.access;
  const notifications = port.notifications;
  const notificationAccountId = notifications ? port.identity.userId : undefined;
  return {
    ...port,
    access:
      port.e2eeMachineScope || !access
        ? access
        : {
            watchWorkspaceAccess: (listener, onError) =>
              access.watchWorkspaceAccess(listener, onError),
            verifyMachineAccess: async () => ({ allowed: false, reason: 'not_visible' }),
            registerMachineAccess: async () => {},
            resolveWorkspaceUser: async () => null,
          },
    bugReports: null,
    streamsTokens: null,
    // Titles, tool labels, reply previews and PR data never leave an encrypted workspace in
    // plaintext: the text is sealed for the recipient's devices, or nothing is sent.
    notifications: notifications
      ? {
          notifySessionCompleted: async (input) => {
            if (input.userId !== notificationAccountId || !sealNotification) return;
            const sealed = await sealPushNotification({
              sealer: sealNotification,
              recipientUserId: input.userId,
              eventId: `turn:${input.sessionId}:${input.occurrenceId}`,
              content: selectSealedNotificationContent(
                input.outcome ?? 'succeeded',
                input.presentation
              ),
            });
            await notifications.notifySessionCompleted({
              sessionId: input.sessionId,
              occurrenceId: input.occurrenceId,
              outcome: input.outcome ?? 'succeeded',
              workspaceId: input.workspaceId,
              workspaceSlug: input.workspaceSlug,
              userId: input.userId,
              sealed,
            });
          },
          notifyPermissionRequested: async (input) => {
            if (input.userId !== notificationAccountId || !sealNotification) return;
            const sealed = await sealPushNotification({
              sealer: sealNotification,
              recipientUserId: input.userId,
              eventId: `request:${input.sessionId}:${input.requestId}:${input.toolCallId}`,
              content: selectSealedNotificationContent(
                input.requestKind === 'ask_user_question' ? 'question' : 'permission',
                input.presentation
              ),
            });
            await notifications.notifyPermissionRequested({
              sessionId: input.sessionId,
              requestId: input.requestId,
              toolCallId: input.toolCallId,
              requestKind: input.requestKind,
              workspaceId: input.workspaceId,
              workspaceSlug: input.workspaceSlug,
              userId: input.userId,
              sealed,
            });
          },
          recordPermissionRequested: async (input) => {
            // The Inbox row keeps only kind, route/ids and timestamps; no titles or tool labels.
            if (input.userId === notificationAccountId)
              await notifications.recordPermissionRequested({
                sessionId: input.sessionId,
                requestId: input.requestId,
                toolCallId: input.toolCallId,
                requestKind: input.requestKind,
                workspaceId: input.workspaceId,
                workspaceSlug: input.workspaceSlug,
                userId: input.userId,
              });
          },
          resolvePermissionRequested: async (input) => {
            if (input.userId === notificationAccountId)
              await notifications.resolvePermissionRequested({
                sessionId: input.sessionId,
                requestId: input.requestId,
                toolCallId: input.toolCallId,
                workspaceId: input.workspaceId,
                userId: input.userId,
              });
          },
          // Live Activity items carry conversation titles the device cannot decrypt in time.
          syncLiveActivitySummary: async () => ({ sent: false, reason: 'e2ee_unsupported' }),
        }
      : null,
    remotePreview: {
      verifyControl: async () => {
        throw new Error('Remote preview authorization is unavailable.');
      },
    },
    remoteAutomation: undefined,
    sessionSharing: null,
    prAssociation: null,
    githubTokens: encryptedGithubTokenPort(port.githubTokens, accountId),
  };
}

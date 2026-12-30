export type SessionDeletePermissionRecord = {
  id: string;
  userId?: string | null;
  parentSessionId?: string | null;
};

export type SessionDeletePermissionInput = {
  session: SessionDeletePermissionRecord;
  /** Main conversation when `session` is a contained tab or side chat. */
  parentSession?: SessionDeletePermissionRecord | null;
  currentUserId?: string | null;
  workspaceRole?: string | null;
  isLocalOnly?: boolean;
};

export function isWorkspaceAdminRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function resolveSessionDeleteOwnerUserId(
  session: SessionDeletePermissionRecord,
  parentSession?: SessionDeletePermissionRecord | null
): string | null {
  const governing =
    session.parentSessionId && parentSession && parentSession.id === session.parentSessionId
      ? parentSession
      : session;
  const owner = governing.userId?.trim();
  return owner ? owner : null;
}

/**
 * Only the conversation's owner, the workspace owner, and workspace admins may
 * permanently delete a conversation. Contained tabs and side chats follow their
 * main conversation's owner. Conversations with no recorded owner may only be
 * deleted by workspace owners and admins (or in local-only workspaces).
 */
export function canPermanentlyDeleteSession(input: SessionDeletePermissionInput): boolean {
  if (input.isLocalOnly) return true;
  if (isWorkspaceAdminRole(input.workspaceRole)) return true;
  const currentUserId = input.currentUserId?.trim();
  if (!currentUserId) return false;
  const ownerUserId = resolveSessionDeleteOwnerUserId(input.session, input.parentSession);
  if (!ownerUserId) return false;
  return currentUserId === ownerUserId;
}

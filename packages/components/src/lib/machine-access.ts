import type { MachineId, WorkspaceId } from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { isWorkspaceServicePrincipalForWorkspace } from './cloud-machines';
import type { LegacyWorkspaceQueryStatus } from './legacy-workspace-admission';
import type { MachineVisibilityAccess } from './visible-machine-index';

/**
 * Unified machine access and Cloud Machine permission model for `@lody/components`.
 *
 * Privilege split (4 tiers):
 * 1. All signed-in members in a verified plaintext workspace: manage resources on shared
 *    workspace Cloud Machines (`svc_ws_<workspaceId>` with `sharedWithTeam: true`) — folders
 *    (add, browse, create, view, remove), default MCP, worktree scripts, workflow import,
 *    connected resources, auto-wake, schedules, and plaintext plugins.
 * 2. Workspace admins/owners only: Cloud Machine compute controls (`sleep`, `updateSpec`, `remove`).
 * 3. Human owner only: personal daemon controls (`restart`, `upgrade`, `batchUpdate`,
 *    `revokeMachineCredentials`, offline personal `deleteMachine`, `restoreIdentity`, share toggles).
 * 4. E2EE and `unverified` (boot / pending admission / signed-out) workspaces: fail closed for
 *    all `svc_ws_*` privileges.
 *
 * Boundary note:
 * UI and catalog guards here are NOT security boundaries — Workspace Machine RPC does not
 * authenticate caller-supplied user IDs. Convex and the CLI daemon enforce the exact
 * `ownerUserId === \`svc_ws_${workspaceId}\`` match (never `startsWith('svc_ws_')`) and must
 * stay in sync with this module.
 *
 * Registered-row invariant:
 * `visible-local-project-index.ts` passes `shareEvidence: { kind: 'visibility_row', ..., requireRegistered: true }`
 * so non-owner Cloud Machine folder visibility requires a registered Convex `workspaceMachines`
 * row (`updatedAt > 0 && sharedWithTeam === true`), distinct from synthetic `updatedAt === 0`
 * owner-only local fallbacks.
 */

export type WorkspaceSecurityContext =
  | { readonly mode: 'plaintext'; readonly workspaceId: WorkspaceId }
  | { readonly mode: 'e2ee' }
  | { readonly mode: 'unverified' };

export function workspaceSecurityContextFromLegacyStatus(
  workspaceId: string | null | undefined,
  status: LegacyWorkspaceQueryStatus
): WorkspaceSecurityContext {
  const trimmed = workspaceId?.trim();
  if (status === 'allowed' && trimmed) {
    return { mode: 'plaintext', workspaceId: trimmed as WorkspaceId };
  }
  if (status === 'blocked') {
    return { mode: 'e2ee' };
  }
  return { mode: 'unverified' };
}

export function workspaceSecurityContextFromRuntime(
  runtime: Pick<WorkspaceRuntime, 'workspaceId' | 'contentMode'> | null | undefined
): WorkspaceSecurityContext {
  const trimmed = runtime?.workspaceId?.trim();
  if (runtime?.contentMode === 'plaintext' && trimmed) {
    return { mode: 'plaintext', workspaceId: trimmed as WorkspaceId };
  }
  if (runtime?.contentMode === 'e2ee') {
    return { mode: 'e2ee' };
  }
  return { mode: 'unverified' };
}

export type MachineAccessVisibilityRow = Pick<
  MachineVisibilityAccess,
  'ownerUserId' | 'sharedWithTeam' | 'updatedAt'
>;

export type CloudMachineShareEvidence =
  | {
      readonly kind: 'visibility_row';
      readonly access: MachineAccessVisibilityRow | null | undefined;
      readonly requireRegistered?: boolean;
    }
  | { readonly kind: 'meta_only' };

export type MachineOwnershipKind =
  | 'own_personal'
  | 'workspace_cloud_shared'
  | 'workspace_cloud_unshared'
  | 'teammate_personal'
  | 'unassigned';

export type MachineResourceSharePolicy =
  | { readonly kind: 'workspace_cloud_always_shared' }
  | { readonly kind: 'personal_owner_controlled' }
  | { readonly kind: 'read_only' };

export type ResolveMachineAccessInput = {
  readonly machineId?: MachineId | null;
  readonly machineOwnerUserId: string | null | undefined;
  readonly currentUserId: string | null | undefined;
  readonly localMachineId?: MachineId | null;
  readonly security: WorkspaceSecurityContext;
  readonly shareEvidence: CloudMachineShareEvidence;
  readonly isWorkspaceAdmin?: boolean;
};

export type MachineAccess = {
  readonly kind: MachineOwnershipKind;
  readonly ownerUserId: string | null;
  readonly isLocal: boolean;
  readonly isOwn: boolean;
  readonly isWorkspaceCloudShared: boolean;
  readonly isTeammateForGrouping: boolean;
  readonly canManageResources: boolean;
  readonly canManagePersonalControls: boolean;
  readonly canManageCloudCompute: boolean;
  readonly showReadOnlyBadge: boolean;
  readonly sharePolicy: MachineResourceSharePolicy;
};

function isVerifiedSharedCloudEvidence(
  ownerUserId: string,
  evidence: CloudMachineShareEvidence
): boolean {
  if (evidence.kind === 'meta_only') {
    return true;
  }
  const row = evidence.access;
  if (!row || row.ownerUserId !== ownerUserId || row.sharedWithTeam !== true) {
    return false;
  }
  return !evidence.requireRegistered || row.updatedAt > 0;
}

/** Resolve unified ownership classification and capability flags for one machine. */
export function resolveMachineAccess(input: ResolveMachineAccessInput): MachineAccess {
  const isLocal = Boolean(
    input.machineId && input.localMachineId && input.machineId === input.localMachineId
  );
  const rawOwner =
    input.shareEvidence.kind === 'visibility_row'
      ? (input.shareEvidence.access?.ownerUserId ?? input.machineOwnerUserId ?? null)
      : (input.machineOwnerUserId ?? null);
  const ownerUserId = rawOwner?.trim() || null;
  const currentUserId = input.currentUserId?.trim() || null;

  let kind: MachineOwnershipKind;
  if (!ownerUserId) {
    kind = isLocal ? 'own_personal' : 'unassigned';
  } else if (currentUserId && ownerUserId === currentUserId) {
    kind = 'own_personal';
  } else if (
    input.security.mode === 'plaintext' &&
    isWorkspaceServicePrincipalForWorkspace(ownerUserId, input.security.workspaceId)
  ) {
    kind = isVerifiedSharedCloudEvidence(ownerUserId, input.shareEvidence)
      ? 'workspace_cloud_shared'
      : 'workspace_cloud_unshared';
  } else {
    kind = 'teammate_personal';
  }

  const isOwn = kind === 'own_personal';
  const isWorkspaceCloudShared = kind === 'workspace_cloud_shared';
  const canManageResources = isOwn || (isWorkspaceCloudShared && Boolean(currentUserId));
  const canManagePersonalControls = isOwn;
  const canManageCloudCompute = Boolean(
    currentUserId &&
    input.isWorkspaceAdmin &&
    (kind === 'workspace_cloud_shared' || kind === 'workspace_cloud_unshared')
  );
  const isTeammateForGrouping =
    Boolean(currentUserId) && (kind === 'teammate_personal' || kind === 'workspace_cloud_unshared');
  const showReadOnlyBadge = !canManageResources;
  const sharePolicy: MachineResourceSharePolicy = isOwn
    ? { kind: 'personal_owner_controlled' }
    : isWorkspaceCloudShared && Boolean(currentUserId)
      ? { kind: 'workspace_cloud_always_shared' }
      : { kind: 'read_only' };

  return {
    kind,
    ownerUserId,
    isLocal,
    isOwn,
    isWorkspaceCloudShared,
    isTeammateForGrouping,
    canManageResources,
    canManagePersonalControls,
    canManageCloudCompute,
    showReadOnlyBadge,
    sharePolicy,
  };
}

/** Supports comma-separated Better Auth role lists (e.g. `'member,admin'`). */
export function isWorkspaceAdminRole(role: string | null | undefined): boolean {
  if (!role) return false;
  return role.split(',').some((part) => {
    const normalized = part.trim().toLowerCase();
    return normalized === 'owner' || normalized === 'admin';
  });
}

/**
 * Unified GitLab permission classification derived from `MachineAccess`:
 * - `'personal_owner'`: personal machine owner — full GitLab config & local project selection.
 * - `'cloud_admin'`: shared Cloud Machine + workspace owner/admin — full GitLab config & shared allowlist writes.
 * - `'cloud_member_readonly'`: shared Cloud Machine + non-admin member — read-only shared allowlist, no manage RPCs.
 * - `'denied'`: teammate personal machine, unshared Cloud Machine, unassigned, or E2EE/unverified workspace.
 */
export type MachineGitLabPolicy =
  | 'personal_owner'
  | 'cloud_admin'
  | 'cloud_member_readonly'
  | 'denied';

export function resolveMachineGitLabPolicy(
  access:
    | Pick<MachineAccess, 'isOwn' | 'isWorkspaceCloudShared' | 'canManageCloudCompute'>
    | null
    | undefined
): MachineGitLabPolicy {
  if (!access) return 'denied';
  if (access.isOwn) return 'personal_owner';
  if (access.isWorkspaceCloudShared) {
    return access.canManageCloudCompute ? 'cloud_admin' : 'cloud_member_readonly';
  }
  return 'denied';
}

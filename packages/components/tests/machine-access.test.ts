import { describe, expect, it } from 'vitest';
import type { MachineId, WorkspaceId } from '@lody/shared';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import {
  isWorkspaceAdminRole,
  resolveMachineAccess,
  resolveMachineGitLabPolicy,
  workspaceSecurityContextFromLegacyStatus,
  workspaceSecurityContextFromRuntime,
  type MachineAccess,
  type ResolveMachineAccessInput,
  type WorkspaceSecurityContext,
} from '../src/lib/machine-access';

const workspaceId = 'ws-1' as WorkspaceId;
const localMachineId = 'machine-local' as MachineId;
const remoteMachineId = 'machine-remote' as MachineId;
const plaintext: WorkspaceSecurityContext = { mode: 'plaintext', workspaceId };
const e2ee: WorkspaceSecurityContext = { mode: 'e2ee' };
const unverified: WorkspaceSecurityContext = { mode: 'unverified' };

describe('workspaceSecurityContext constructors', () => {
  it.each([
    ['ws-1', 'allowed', plaintext],
    ['  ', 'allowed', unverified],
    [null, 'allowed', unverified],
    ['ws-1', 'blocked', e2ee],
    ['ws-1', 'pending', unverified],
  ] as const)('maps legacy status (%s, %s) cleanly', (ws, status, expected) => {
    expect(workspaceSecurityContextFromLegacyStatus(ws, status)).toEqual(expected);
  });

  it.each([
    [{ workspaceId, contentMode: 'plaintext' }, plaintext],
    [{ workspaceId, contentMode: 'e2ee' }, e2ee],
    [{ workspaceId, contentMode: undefined }, unverified],
    [{ workspaceId: ' ' as WorkspaceId, contentMode: 'plaintext' }, unverified],
    [null, unverified],
  ] as readonly [
    Pick<WorkspaceRuntime, 'workspaceId' | 'contentMode'> | null,
    WorkspaceSecurityContext,
  ][])(
    'maps runtime (%o) cleanly without treating missing contentMode as plaintext',
    (runtime, expected) => {
      expect(workspaceSecurityContextFromRuntime(runtime)).toEqual(expected);
    }
  );
});

describe('resolveMachineAccess matrix', () => {
  type Case = {
    name: string;
    input: ResolveMachineAccessInput;
    expected: Omit<MachineAccess, 'isLocal'> & { isLocal?: boolean };
  };

  const cases: Case[] = [
    {
      name: 'own personal machine in plaintext workspace',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'user-1',
        currentUserId: 'user-1',
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'own_personal',
        ownerUserId: 'user-1',
        isOwn: true,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: true,
        canManageCloudCompute: false,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'personal_owner_controlled' },
      },
    },
    {
      name: 'unowned local machine while signed out',
      input: {
        machineId: localMachineId,
        machineOwnerUserId: null,
        currentUserId: null,
        localMachineId,
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'own_personal',
        ownerUserId: null,
        isLocal: true,
        isOwn: true,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: true,
        canManageCloudCompute: false,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'personal_owner_controlled' },
      },
    },
    {
      name: 'owned local machine while signed out is refused',
      input: {
        machineId: localMachineId,
        machineOwnerUserId: 'user-1',
        currentUserId: null,
        localMachineId,
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'teammate_personal',
        ownerUserId: 'user-1',
        isLocal: true,
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: false,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'shared plaintext workspace Cloud Machine for regular member',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
          requireRegistered: true,
        },
        isWorkspaceAdmin: false,
      },
      expected: {
        kind: 'workspace_cloud_shared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: true,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'workspace_cloud_always_shared' },
      },
    },
    {
      name: 'shared plaintext workspace Cloud Machine for admin grants compute control',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'workspace_cloud_shared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: true,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: false,
        canManageCloudCompute: true,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'workspace_cloud_always_shared' },
      },
    },
    {
      name: 'shared Cloud Machine when signed out cannot manage resources or compute',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: null,
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'workspace_cloud_shared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: true,
        isTeammateForGrouping: false,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unshared Cloud Machine denies member resources and groups as teammate',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: false, updatedAt: 10 },
        },
        isWorkspaceAdmin: false,
      },
      expected: {
        kind: 'workspace_cloud_unshared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unshared Cloud Machine retains compute control for workspace admin',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: false, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'workspace_cloud_unshared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: true,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unregistered Cloud Machine (updatedAt === 0) fails when requireRegistered is true',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 0 },
          requireRegistered: true,
        },
      },
      expected: {
        kind: 'workspace_cloud_unshared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unregistered Cloud Machine (updatedAt === 0) allowed when requireRegistered is omitted',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 0 },
        },
      },
      expected: {
        kind: 'workspace_cloud_shared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: true,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'workspace_cloud_always_shared' },
      },
    },
    {
      name: 'missing visibility row under visibility_row evidence stays unshared',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: { kind: 'visibility_row', access: null },
      },
      expected: {
        kind: 'workspace_cloud_unshared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'meta_only grants shared Cloud Machine access on store-only plaintext paths',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'workspace_cloud_shared',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: true,
        isTeammateForGrouping: false,
        canManageResources: true,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: false,
        sharePolicy: { kind: 'workspace_cloud_always_shared' },
      },
    },
    {
      name: 'teammate personal machine',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'user-2',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'teammate_personal',
        ownerUserId: 'user-2',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'cross-workspace service principal stays blocked even for admin',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-2',
        currentUserId: 'admin-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-2', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'teammate_personal',
        ownerUserId: 'svc_ws_ws-2',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unassigned remote machine',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: null,
        currentUserId: 'member-1',
        localMachineId,
        security: plaintext,
        shareEvidence: { kind: 'meta_only' },
      },
      expected: {
        kind: 'unassigned',
        ownerUserId: null,
        isLocal: false,
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: false,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'E2EE workspace fails closed for svc_ws_ even with shared row and admin flag',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: e2ee,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'teammate_personal',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
    {
      name: 'unverified boot context fails closed for svc_ws_ even with shared row and admin flag',
      input: {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: unverified,
        shareEvidence: {
          kind: 'visibility_row',
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      expected: {
        kind: 'teammate_personal',
        ownerUserId: 'svc_ws_ws-1',
        isOwn: false,
        isWorkspaceCloudShared: false,
        isTeammateForGrouping: true,
        canManageResources: false,
        canManagePersonalControls: false,
        canManageCloudCompute: false,
        showReadOnlyBadge: true,
        sharePolicy: { kind: 'read_only' },
      },
    },
  ];

  it.each(cases)('$name', ({ input, expected }) => {
    expect(resolveMachineAccess(input)).toEqual({
      isLocal: false,
      ...expected,
    });
  });
});

describe('resolveMachineGitLabPolicy & isWorkspaceAdminRole', () => {
  it('recognizes single and comma-separated owner/admin roles', () => {
    expect(isWorkspaceAdminRole('owner')).toBe(true);
    expect(isWorkspaceAdminRole('member, admin')).toBe(true);
    expect(isWorkspaceAdminRole('member')).toBe(false);
    expect(isWorkspaceAdminRole(undefined)).toBe(false);
  });

  it.each([
    [
      'own personal machine -> personal_owner',
      {
        machineId: remoteMachineId,
        machineOwnerUserId: 'user-1',
        currentUserId: 'user-1',
        security: plaintext,
        shareEvidence: { kind: 'meta_only' as const },
      },
      'personal_owner',
    ],
    [
      'teammate shared personal machine -> denied even for admin',
      {
        machineId: remoteMachineId,
        machineOwnerUserId: 'user-2',
        currentUserId: 'user-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row' as const,
          access: { ownerUserId: 'user-2', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      'denied',
    ],
    [
      'shared Cloud Machine for admin -> cloud_admin',
      {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row' as const,
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      'cloud_admin',
    ],
    [
      'shared Cloud Machine for member -> cloud_member_readonly',
      {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'member-1',
        security: plaintext,
        shareEvidence: {
          kind: 'visibility_row' as const,
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: false,
      },
      'cloud_member_readonly',
    ],
    [
      'Cloud Machine in E2EE or unverified workspace -> denied',
      {
        machineId: remoteMachineId,
        machineOwnerUserId: 'svc_ws_ws-1',
        currentUserId: 'admin-1',
        security: e2ee,
        shareEvidence: {
          kind: 'visibility_row' as const,
          access: { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
        },
        isWorkspaceAdmin: true,
      },
      'denied',
    ],
  ] as const)('%s', (_name, input, expected) => {
    expect(resolveMachineGitLabPolicy(resolveMachineAccess(input))).toBe(expected);
  });
});

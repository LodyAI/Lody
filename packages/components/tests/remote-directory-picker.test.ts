import { describe, expect, it } from 'vitest';
import type { MachineId, MachineViewMeta, WorkspaceId } from '@lody/shared';

import { buildAddLocalProjectMachineOptions } from '../src/components/local-projects/local-project-machine-options';
import { formatTailPriorityPathParts } from '../src/components/local-projects/add-local-project-dialog';
import {
  splitBreadcrumbs,
  splitPathForTailPriority,
} from '../src/components/local-projects/use-remote-directory-picker';
import type { WorkspaceSecurityContext } from '../src/lib/machine-access';
import type { MachineVisibilityAccess } from '../src/lib/visible-machine-index';

const plaintextSecurity: WorkspaceSecurityContext = {
  mode: 'plaintext',
  workspaceId: 'ws-1' as WorkspaceId,
};

function machine(id: string, name: string, ownerUserId: string): MachineViewMeta {
  return {
    id: id as MachineId,
    name,
    ownerUserId,
    sessions: [],
    raceLimits: {},
  };
}

function access(
  machineId: string,
  ownerUserId: string,
  sharedWithTeam = ownerUserId !== 'user-me'
): MachineVisibilityAccess {
  return {
    machineId,
    ownerUserId,
    sharedWithTeam,
    updatedAt: 1,
  };
}

describe('buildAddLocalProjectMachineOptions', () => {
  it('keeps teammates’ visible machines and marks them owner-only', () => {
    const ownMachine = machine('machine-own', 'My Mac', 'user-me');
    ownMachine.protocolCapabilities = { localProjectCreateDirectory: 1, projectFolderSelection: 1 };
    const teammateMachine = machine('machine-team', 'Build server', 'user-alex');

    expect(
      buildAddLocalProjectMachineOptions({
        visibleMachines: new Map([
          [ownMachine.id, ownMachine],
          [teammateMachine.id, teammateMachine],
        ]),
        accessByMachineId: new Map([
          [ownMachine.id, access(ownMachine.id, 'user-me')],
          [teammateMachine.id, access(teammateMachine.id, 'user-alex')],
        ]),
        onlineMachineIds: new Set([ownMachine.id, teammateMachine.id]),
        localMachineId: null,
        currentUserId: 'user-me',
        security: plaintextSecurity,
        ownerNameByUserId: new Map([
          ['user-me', 'Zoe'],
          ['user-alex', 'Alex Chen'],
        ]),
      })
    ).toEqual([
      {
        id: ownMachine.id,
        name: 'My Mac',
        online: true,
        supportsCreateDirectory: true,
        supportsProjectFolderSelection: true,
        ownership: { kind: 'own' },
      },
      {
        id: teammateMachine.id,
        name: 'Build server',
        online: true,
        supportsCreateDirectory: false,
        supportsProjectFolderSelection: false,
        ownership: { kind: 'teammate', ownerName: 'Alex Chen' },
      },
    ]);
  });

  it('treats the locally probed machine as online without cloud presence and returns empty when signed out', () => {
    const ownMachine = machine('machine-own', 'My Mac', 'user-me');
    const sharedArgs = {
      visibleMachines: new Map([[ownMachine.id, ownMachine]]),
      accessByMachineId: new Map([[ownMachine.id, access(ownMachine.id, 'user-me')]]),
      onlineMachineIds: new Set<MachineId>(),
      localMachineId: ownMachine.id,
      security: plaintextSecurity,
      ownerNameByUserId: new Map([['user-me', 'Zoe']]),
    };

    expect(buildAddLocalProjectMachineOptions({ ...sharedArgs, currentUserId: 'user-me' })).toEqual(
      [
        {
          id: ownMachine.id,
          name: 'My Mac',
          online: true,
          supportsCreateDirectory: false,
          supportsProjectFolderSelection: false,
          ownership: { kind: 'own' },
        },
      ]
    );
    expect(buildAddLocalProjectMachineOptions({ ...sharedArgs, currentUserId: null })).toEqual([]);
  });

  it('sorts shared workspace cloud machines into the addable bucket in plaintext and fails closed in E2EE or unverified mode', () => {
    const cloudMachine = machine('machine-cloud', 'Z-Cloud', 'svc_ws_ws-1');
    const teammateMachine = machine('machine-team', 'Alex Mac', 'user-alex');
    const unsharedCloud = machine('machine-unshared', 'Private Cloud', 'svc_ws_ws-1');
    const args = {
      visibleMachines: new Map([
        [teammateMachine.id, teammateMachine],
        [cloudMachine.id, cloudMachine],
        [unsharedCloud.id, unsharedCloud],
      ]),
      accessByMachineId: new Map([
        [cloudMachine.id, access(cloudMachine.id, 'svc_ws_ws-1', true)],
        [unsharedCloud.id, access(unsharedCloud.id, 'svc_ws_ws-1', false)],
        [teammateMachine.id, access(teammateMachine.id, 'user-alex')],
      ]),
      onlineMachineIds: new Set([cloudMachine.id, teammateMachine.id]),
      localMachineId: null,
      currentUserId: 'user-me',
      ownerNameByUserId: new Map([['user-alex', 'Alex Chen']]),
    };

    expect(
      buildAddLocalProjectMachineOptions({ ...args, security: plaintextSecurity }).map((item) => ({
        id: item.id,
        ownership: item.ownership,
      }))
    ).toEqual([
      { id: cloudMachine.id, ownership: { kind: 'workspace_cloud' } },
      { id: teammateMachine.id, ownership: { kind: 'teammate', ownerName: 'Alex Chen' } },
      { id: unsharedCloud.id, ownership: { kind: 'teammate', ownerName: null } },
    ]);

    for (const security of [{ mode: 'e2ee' } as const, { mode: 'unverified' } as const]) {
      expect(
        buildAddLocalProjectMachineOptions({ ...args, security }).find(
          (item) => item.id === cloudMachine.id
        )?.ownership
      ).toEqual({ kind: 'teammate', ownerName: null });
    }
  });
  it('offers to turn the local agent on only for this computer while it is off', () => {
    const thisComputer = machine('machine-this', 'My Mac', 'user-me');
    const otherOwn = machine('machine-other', 'Old laptop', 'user-me');
    const teammate = machine('machine-team', 'Build server', 'user-alex');
    const args = {
      visibleMachines: new Map([
        [thisComputer.id, thisComputer],
        [otherOwn.id, otherOwn],
        [teammate.id, teammate],
      ]),
      accessByMachineId: new Map([
        [thisComputer.id, access(thisComputer.id, 'user-me')],
        [otherOwn.id, access(otherOwn.id, 'user-me')],
        [teammate.id, access(teammate.id, 'user-alex')],
      ]),
      onlineMachineIds: new Set<MachineId>(),
      localMachineId: null,
      currentUserId: 'user-me',
      security: plaintextSecurity,
      ownerNameByUserId: new Map([['user-alex', 'Alex Chen']]),
    };
    const offerFor = (localAgentOffMachineId: MachineId | null, online = new Set<MachineId>()) =>
      buildAddLocalProjectMachineOptions({
        ...args,
        localAgentOffMachineId,
        onlineMachineIds: online,
      })
        .filter((item) => item.localAgentOff)
        .map((item) => item.id);

    expect(offerFor(thisComputer.id)).toEqual([thisComputer.id]);
    // The agent is on (even if unhealthy): every offline row keeps its plain Offline state.
    expect(offerFor(null)).toEqual([]);
    // Never for a teammate's machine, nor once the machine is reachable some other way.
    expect(offerFor(teammate.id)).toEqual([]);
    expect(offerFor(thisComputer.id, new Set([thisComputer.id]))).toEqual([]);
  });
});

describe('formatTailPriorityPathParts', () => {
  it('moves the trailing separator from head to tail so CSS ellipsis never swallows it', () => {
    const deepPosix = '/Users/zoe/Workspaces/customer-platform/src/features/local-project-import';
    const posixParts = formatTailPriorityPathParts(
      splitPathForTailPriority(splitBreadcrumbs(deepPosix, '/'), '/'),
      '/'
    );
    expect(posixParts).toEqual({
      head: '/Users/zoe/Workspaces/customer-platform/src',
      tail: '/features/local-project-import',
    });
    expect(posixParts.head + posixParts.tail).toBe(deepPosix);

    const shortPosix = '/Users/zoe';
    const shortParts = formatTailPriorityPathParts(
      splitPathForTailPriority(splitBreadcrumbs(shortPosix, '/'), '/'),
      '/'
    );
    expect(shortParts).toEqual({ head: '', tail: '/Users/zoe' });
    expect(shortParts.head + shortParts.tail).toBe(shortPosix);

    const rootPosix = formatTailPriorityPathParts(
      splitPathForTailPriority(splitBreadcrumbs('/', '/'), '/'),
      '/'
    );
    expect(rootPosix).toEqual({ head: '', tail: '/' });

    const deepWin = 'C:\\Users\\OranL\\Workspaces\\project\\src';
    const winParts = formatTailPriorityPathParts(
      splitPathForTailPriority(splitBreadcrumbs(deepWin, '\\'), '\\'),
      '\\'
    );
    expect(winParts).toEqual({
      head: 'C:\\Users\\OranL\\Workspaces',
      tail: '\\project\\src',
    });
    expect(winParts.head + winParts.tail).toBe(deepWin);
  });
});

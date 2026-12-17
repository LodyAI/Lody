import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import type { MachineId, WorkspaceId } from '@lody/shared';
import { compareSidebarMachineOrder } from '../src/components/sidebar-machine-order';

import { localProjectOrderAtom, moveLocalProjectOrder } from '../src/atoms/sidebar-state';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';

const workspaceId = (value: string) => value as WorkspaceId;

describe('sidebar local project order', () => {
  it('orders the desktop, owned machines, then teammate machines with deterministic ties', () => {
    const machines = [
      { id: 'team' as MachineId, name: 'A', ownerUserId: 'user-2' },
      { id: 'own-z' as MachineId, name: 'B', ownerUserId: 'user-1' },
      { id: 'local' as MachineId, name: 'Z', ownerUserId: 'user-1' },
      { id: 'own-b' as MachineId, name: 'A', ownerUserId: 'user-1' },
      { id: 'own-a' as MachineId, name: 'A', ownerUserId: 'user-1' },
    ];
    expect(
      machines
        .sort((left, right) =>
          compareSidebarMachineOrder(left, right, 'local' as MachineId, 'user-1')
        )
        .map((machine) => machine.id)
    ).toEqual(['local', 'own-a', 'own-b', 'own-z', 'team']);
  });

  it('keeps shared workspace cloud machines before personal teammate machines in plaintext and demotes them in E2EE or when unshared', () => {
    const machines = [
      { id: 'team-personal' as MachineId, name: 'A-Team', ownerUserId: 'user-2' },
      { id: 'other-ws-cloud' as MachineId, name: 'A-OtherCloud', ownerUserId: 'svc_ws_ws-2' },
      { id: 'ws-cloud' as MachineId, name: 'Z-Cloud', ownerUserId: 'svc_ws_ws-1' },
      { id: 'own' as MachineId, name: 'M-Own', ownerUserId: 'user-1' },
    ];
    const sharedAccess = new Map([
      ['ws-cloud' as MachineId, { ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 1 }],
      [
        'other-ws-cloud' as MachineId,
        { ownerUserId: 'svc_ws_ws-2', sharedWithTeam: true, updatedAt: 1 },
      ],
    ]);
    expect(
      [...machines]
        .sort((left, right) =>
          compareSidebarMachineOrder(left, right, null, 'user-1', {
            security: { mode: 'plaintext', workspaceId: workspaceId('ws-1') },
            accessByMachineId: sharedAccess,
          })
        )
        .map((machine) => machine.id)
    ).toEqual(['own', 'ws-cloud', 'other-ws-cloud', 'team-personal']);

    expect(
      [...machines]
        .sort((left, right) =>
          compareSidebarMachineOrder(left, right, null, 'user-1', {
            security: { mode: 'e2ee' },
            accessByMachineId: sharedAccess,
          })
        )
        .map((machine) => machine.id)
    ).toEqual(['own', 'other-ws-cloud', 'team-personal', 'ws-cloud']);
  });

  it('moves visible peers while retaining temporarily hidden and other-machine entries', () => {
    expect(
      moveLocalProjectOrder(
        ['machine-a:project-1', 'machine-a:hidden', 'machine-a:project-2', 'machine-b:project-1'],
        ['machine-a:project-1', 'machine-a:project-2'],
        'machine-a:project-2',
        'machine-a:project-1'
      )
    ).toEqual([
      'machine-a:project-2',
      'machine-a:project-1',
      'machine-a:hidden',
      'machine-b:project-1',
    ]);
  });

  it('keeps an independent machine-qualified order for each workspace', () => {
    const store = createStore();

    store.set(currentWorkspaceIdAtom, workspaceId('workspace-a'));
    store.set(localProjectOrderAtom, ['machine-a:project-2', 'machine-a:project-1']);

    store.set(currentWorkspaceIdAtom, workspaceId('workspace-b'));
    expect(store.get(localProjectOrderAtom)).toEqual([]);
    store.set(localProjectOrderAtom, ['machine-b:project-1']);

    store.set(currentWorkspaceIdAtom, workspaceId('workspace-a'));
    expect(store.get(localProjectOrderAtom)).toEqual([
      'machine-a:project-2',
      'machine-a:project-1',
    ]);

    store.set(currentWorkspaceIdAtom, workspaceId('workspace-b'));
    expect(store.get(localProjectOrderAtom)).toEqual(['machine-b:project-1']);
  });
});

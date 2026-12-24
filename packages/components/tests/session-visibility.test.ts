import { describe, expect, it } from 'vitest';
import type { LocalProjectId, MachineId } from '@lody/shared';
import {
  filterSessionsByVisibility,
  isSessionInMyScope,
  isSessionInTaskMachineFilter,
  isSessionInTaskOwnerFilter,
  resolveTaskMachineFilter,
  resolveTaskOwnerFilter,
  selectSidebarFilterMachines,
  toggleTaskMachineSelection,
  toggleTaskOwnerSelection,
  isSessionVisibleToUser,
  isSessionEditableToUser,
  isSessionMachineAvailable,
  getSessionOwnerAccessReason,
  isSessionReadShared,
  resolveSessionVisibilityState,
} from '../src/lib/session-visibility';
import { getLocalProjectVisibilityKey } from '../src/lib/visible-local-project-index';

const m1 = 'machine-1' as MachineId;
const m2 = 'machine-2' as MachineId;
const p1 = 'project-1' as LocalProjectId;

describe('session visibility', () => {
  it('machine ownership alone cannot list or edit another member’s private conversation and a history grant allows only listing', () => {
    const privateSession = { id: 'ps1_alice', userId: 'alice', machineId: m1 };
    const machines = new Set([m1]),
      projects = new Set<string>();
    expect(isSessionEditableToUser(privateSession, machines, projects, 'bob', machines)).toBe(
      false
    );
    expect(isSessionEditableToUser(privateSession, machines, projects, 'alice')).toBe(true);
    expect(
      filterSessionsByVisibility([privateSession], machines, projects, false, 'bob', true, machines)
    ).toEqual([]);
    expect(
      filterSessionsByVisibility(
        [privateSession],
        machines,
        projects,
        false,
        'bob',
        true,
        machines,
        undefined,
        undefined,
        'ws',
        undefined,
        new Set([privateSession.id])
      )
    ).toEqual([privateSession]);
  });
  it('filters My Tasks by assignment without removing machine-owner access to teammates tasks', () => {
    const sessions = [
      { id: 'mine-remote', machineId: m2, userId: 'me' },
      { id: 'mine-local', machineId: m1, userId: 'me' },
      { id: 'teammate-on-my-machine', machineId: m1, userId: 'teammate' },
      { id: 'teammate-remote', machineId: m2, userId: 'teammate' },
    ];
    const visible = filterSessionsByVisibility(
      sessions,
      new Set(),
      new Set(),
      false,
      'me',
      false,
      new Set([m1])
    );
    expect(visible.map((session) => session.id)).toEqual([
      'mine-remote',
      'mine-local',
      'teammate-on-my-machine',
    ]);
    expect(
      visible.filter((session) => isSessionInMyScope(session, 'me')).map((session) => session.id)
    ).toEqual(['mine-remote', 'mine-local']);
    expect(isSessionEditableToUser(sessions[2]!, new Set(), new Set(), 'me', new Set([m1]))).toBe(
      true
    );
    for (const userId of [null, undefined, '']) {
      expect(visible.filter((session) => isSessionInMyScope(session, userId))).toEqual([]);
    }
  });

  it('keeps the assigned conversation owner visible without granting machine access', () => {
    expect(
      isSessionVisibleToUser(
        {
          id: 's1',
          machineId: m1,
          userId: 'user-1',
          project: { kind: 'local' as const, localProjectId: p1 },
        },
        new Set<MachineId>(),
        new Set<string>(),
        'user-1'
      )
    ).toBe(true);
  });

  it('still hides another user local-project session when the project is not visible', () => {
    expect(
      isSessionVisibleToUser(
        {
          id: 's1',
          machineId: m1,
          userId: 'user-2',
          project: { kind: 'local' as const, localProjectId: p1 },
        },
        new Set<MachineId>([m1]),
        new Set<string>(),
        'user-1'
      )
    ).toBe(false);
  });

  it('includes owner sessions and visible shared sessions', () => {
    const sessions = [
      { id: 's-owner', machineId: m2, userId: 'user-1' },
      { id: 's-shared-machine', machineId: m1, userId: 'user-2' },
      {
        id: 's-hidden-local',
        machineId: m2,
        userId: 'user-2',
        project: { kind: 'local' as const, localProjectId: p1 },
      },
      {
        id: 's-visible-local',
        machineId: m1,
        userId: 'user-2',
        project: { kind: 'local' as const, localProjectId: p1 },
      },
    ];

    expect(
      filterSessionsByVisibility(
        sessions,
        new Set([m1]),
        new Set([getLocalProjectVisibilityKey(m1, p1)]),
        false,
        'user-1'
      ).map((item) => item.id)
    ).toEqual(['s-owner', 's-shared-machine', 's-visible-local']);
  });

  it('hides a local-project session when machine access is revoked before its project index refreshes', () => {
    const sessions = [
      { id: 's1', machineId: m1, project: { kind: 'local' as const, localProjectId: p1 } },
      { id: 's2', machineId: m2, project: { kind: 'local' as const, localProjectId: p1 } },
    ];

    expect(
      filterSessionsByVisibility(
        sessions,
        new Set(),
        new Set([getLocalProjectVisibilityKey(m1, p1)])
      )
    ).toEqual([]);
  });

  it('fails closed for unconfirmed sessions during machine visibility loading', () => {
    const sessions = [
      { id: 's1', machineId: m1, project: { kind: 'local' as const, localProjectId: p1 } },
      { id: 's2', machineId: m2 },
    ];

    expect(filterSessionsByVisibility(sessions, new Set(), new Set(), true)).toEqual([]);
  });

  it('keeps local-project sessions during loading when both access indexes already admit it', () => {
    const sessions = [
      { id: 's1', machineId: m1, project: { kind: 'local' as const, localProjectId: p1 } },
      { id: 's2', machineId: m2 },
    ];

    expect(
      filterSessionsByVisibility(
        sessions,
        new Set([m1]),
        new Set([getLocalProjectVisibilityKey(m1, p1)]),
        true
      )
    ).toEqual([{ id: 's1', machineId: m1, project: { kind: 'local', localProjectId: p1 } }]);
  });

  it('keeps a metadata owner session visible during machine visibility loading', () => {
    const sessions = [
      { id: 's-owner', machineId: m1, userId: 'user-1' },
      { id: 's-other', machineId: m2, userId: 'user-2' },
    ];

    expect(
      filterSessionsByVisibility(sessions, new Set(), new Set(), true, 'user-1').map(
        (item) => item.id
      )
    ).toEqual(['s-owner']);
  });
});

describe('owner transfer never grants machine or project access', () => {
  const session = { machineId: m1, userId: 'a', project: { kind: 'local', localProjectId: p1 } };
  const machine = { machineId: m1, ownerUserId: 'a', sharedWithTeam: false, updatedAt: 1 };
  const project = { ...machine, localProjectId: p1 };
  const key = getLocalProjectVisibilityKey(m1, p1);
  it('allows the machine owner and refuses a colleague on a private machine', () => {
    expect(
      getSessionOwnerAccessReason(session, 'a', new Map([[m1, machine]]), new Map())
    ).toBeNull();
    expect(
      getSessionOwnerAccessReason(session, 'b', new Map([[m1, machine]]), new Map([[key, project]]))
    ).toBe('machineNotShared');
  });
  it('requires both machine and local project sharing, regardless of current session owner', () => {
    const machines = new Map([[m1, { ...machine, sharedWithTeam: true }]]);
    expect(
      getSessionOwnerAccessReason(
        { ...session, userId: 'b' },
        'b',
        machines,
        new Map([[key, project]])
      )
    ).toBe('projectNotShared');
    expect(
      getSessionOwnerAccessReason(
        session,
        'b',
        machines,
        new Map([[key, { ...project, sharedWithTeam: true }]])
      )
    ).toBeNull();
    expect(getSessionOwnerAccessReason(session, 'b', new Map(), new Map())).toBe(
      'machineUnavailable'
    );
  });
});

it('keeps transferred local-project history visible to the machine owner after the project is removed', () => {
  expect(
    isSessionVisibleToUser(
      { machineId: m1, userId: 'b', project: { kind: 'local', localProjectId: p1 } },
      new Set([m1]),
      new Set(),
      'a',
      new Set([m1])
    )
  ).toBe(true);
});

describe('machine-bound session read grants', () => {
  const root = { id: 'root', machineId: m1, userId: 'different-session-owner' };
  const child = { id: 'child', machineId: m1, parentSessionId: 'root' };
  const views = new Map([
    [m1, { machineId: m1, canManage: false, readSharedSessionIds: ['root'] }],
  ]);
  it('shows only the granted root and its contained tabs, without machine execution access', () => {
    const records = new Map([
      ['root', root],
      ['child', child],
    ]);
    expect(isSessionReadShared(root, views, records)).toBe(true);
    expect(isSessionReadShared(child, views, records)).toBe(true);
    expect(
      filterSessionsByVisibility(
        [root, child, { id: 'other', machineId: m1 }],
        new Set(),
        new Set(),
        false,
        'viewer',
        false,
        new Set(),
        views,
        records
      ).map((row) => row.id)
    ).toEqual(['root', 'child']);
    expect(isSessionVisibleToUser(root, new Set(), new Set(), 'viewer')).toBe(false);
  });
  it('withdraws on revocation, machine reassignment or a substituted binding', () => {
    expect(isSessionReadShared(root, new Map())).toBe(false);
    expect(isSessionReadShared({ ...root, machineId: m2 }, views)).toBe(false);
    expect(isSessionReadShared(root, new Map([[m1, { ...views.get(m1)!, machineId: m2 }]]))).toBe(
      false
    );
    expect(isSessionReadShared({ ...child, machineId: m2 }, views, new Map([['root', root]]))).toBe(
      false
    );
  });
  it('retains only assigned-owner and machine-owner visibility, not all E2EE history', () => {
    expect(
      resolveSessionVisibilityState(root, new Set(), new Set(), {
        workspaceHistoryReadable: true,
        currentUserId: root.userId,
      })
    ).toBe('visible');
    expect(
      resolveSessionVisibilityState(root, new Set(), new Set(), {
        currentUserId: 'machine-owner',
        ownedMachineIds: new Set([m1]),
      })
    ).toBe('visible');
  });
});

it('inherits read access only through a direct same-machine contained Tab or side panel', () => {
  const root = { id: 'root', machineId: m1 };
  const views = new Map([
    [m1, { machineId: m1, canManage: false, readSharedSessionIds: ['root'] }],
  ]);
  const records = new Map([['root', root]]);
  const child = { id: 'child', machineId: m1, parentSessionId: 'root' };
  expect(isSessionReadShared(child, views, records)).toBe(true);
  expect(
    isSessionReadShared({ ...child, childSessionPlacement: 'side-panel' }, views, records)
  ).toBe(true);
  expect(isSessionReadShared({ ...child, childSessionPlacement: 'sidebar' }, views, records)).toBe(
    false
  );
  expect(isSessionReadShared({ ...child, machineId: m2 }, views, records)).toBe(false);
  expect(
    isSessionReadShared({ id: 'opened', machineId: m1, openedBySessionId: 'root' }, views, records)
  ).toBe(false);
  expect(
    isSessionReadShared(child, views, new Map([['root', { ...root, parentSessionId: 'other' }]]))
  ).toBe(false);
});

it('assignment admits reading but never editing or machine access', () => {
  const assigned = { id: 'assigned', machineId: m1, userId: 'me' };
  expect(isSessionVisibleToUser(assigned, new Set(), new Set(), 'me')).toBe(true);
  expect(isSessionEditableToUser(assigned, new Set(), new Set(), 'me')).toBe(false);
  expect(isSessionEditableToUser(assigned, new Set([m1]), new Set(), 'me')).toBe(true);
});

it('limits personal read grants to that account, bound machine and contained root, then withdraws', () => {
  const root = { id: 'personal-root', machineId: m1, userId: 'someone' };
  const child = { id: 'contained', machineId: m1, parentSessionId: root.id };
  const view = {
    machineId: m1,
    canManage: false,
    readSharedSessionIds: [],
    memberReadSharedSessions: [{ sessionId: root.id, userId: 'reader' }],
  };
  const views = new Map([[m1, view]]),
    records = new Map([
      [root.id, root],
      [child.id, child],
    ]);
  const options = { currentUserId: 'reader', readSharedSessions: views, sessionsById: records };
  expect(resolveSessionVisibilityState(root, new Set(), new Set(), options)).toBe('visible');
  expect(resolveSessionVisibilityState(child, new Set(), new Set(), options)).toBe('visible');
  expect(
    resolveSessionVisibilityState(root, new Set(), new Set(), {
      ...options,
      currentUserId: 'other',
    })
  ).toBe('hidden');
  expect(
    resolveSessionVisibilityState({ ...root, machineId: m2 }, new Set(), new Set(), options)
  ).toBe('hidden');
  view.memberReadSharedSessions = [];
  expect(resolveSessionVisibilityState(root, new Set(), new Set(), options)).toBe('hidden');
});

describe('imported conversations', () => {
  it('shows conversations imported into this workspace to every member, read only', () => {
    const imported = {
      id: 'imported',
      machineId: 'machine-from-another-workspace',
      userId: 'original-author',
      importFence: { workspaceId: 'ws_b', importedBy: 'me' },
    };
    const visibleTo = (userId: string, workspaceId: string) =>
      filterSessionsByVisibility(
        [imported],
        new Set(),
        new Set(),
        false,
        userId,
        false,
        undefined,
        undefined,
        undefined,
        workspaceId
      ).map((session) => session.id);
    expect(visibleTo('me', 'ws_b')).toEqual(['imported']);
    expect(visibleTo('teammate', 'ws_b')).toEqual(['imported']);
    // Only in the workspace the import went into.
    expect(visibleTo('me', 'ws_a')).toEqual([]);
    expect(
      resolveSessionVisibilityState(imported, new Set(), new Set(), {
        currentUserId: 'me',
        workspaceId: 'ws_b',
      })
    ).toBe('visible');
    expect(isSessionEditableToUser(imported, new Set(), new Set(), 'me')).toBe(false);
    expect(isSessionEditableToUser(imported, new Set(), new Set(), 'teammate')).toBe(false);
  });
});

describe('task owner filter', () => {
  const sessions = [
    { id: 'mine', userId: 'me' },
    { id: 'alice-1', userId: 'alice' },
    { id: 'bob-1', userId: 'bob' },
    { id: 'carol-1', userId: 'carol' },
  ];
  const shown = (filter: ReturnType<typeof resolveTaskOwnerFilter>) =>
    sessions.filter((session) => isSessionInTaskOwnerFilter(session, filter)).map((s) => s.id);
  const members = ['me', 'alice', 'bob', 'carol'];

  it('shows only my tasks in My Tasks, every task in All Tasks, and the chosen owners otherwise', () => {
    expect(shown(resolveTaskOwnerFilter({ scope: 'my', memberIds: [] }, 'me', members))).toEqual([
      'mine',
    ]);
    expect(shown(resolveTaskOwnerFilter({ scope: 'team', memberIds: [] }, 'me', members))).toEqual([
      'mine',
      'alice-1',
      'bob-1',
      'carol-1',
    ]);
    expect(
      shown(resolveTaskOwnerFilter({ scope: 'team', memberIds: ['alice', 'bob'] }, 'me', members))
    ).toEqual(['alice-1', 'bob-1']);
  });

  it('shows nothing in My Tasks before the account is known', () => {
    expect(shown(resolveTaskOwnerFilter({ scope: 'my', memberIds: [] }, null, members))).toEqual(
      []
    );
  });

  it('ignores chosen people who left the workspace, falling back to every task when none remain', () => {
    const filter = { scope: 'team' as const, memberIds: ['alice', 'departed'] };
    expect(shown(resolveTaskOwnerFilter(filter, 'me', members))).toEqual(['alice-1']);
    expect(
      shown(resolveTaskOwnerFilter({ scope: 'team', memberIds: ['departed'] }, 'me', members))
    ).toEqual(['mine', 'alice-1', 'bob-1', 'carol-1']);
    // An unloaded member directory keeps the choice instead of flashing every task.
    expect(shown(resolveTaskOwnerFilter(filter, 'me', []))).toEqual(['alice-1']);
  });

  it('ticks people one by one, folding back to My Tasks or All Tasks at the edges', () => {
    const all = { scope: 'team' as const, memberIds: [] };
    const alice = toggleTaskOwnerSelection(all, 'alice', 'me');
    expect(alice).toEqual({ scope: 'team', memberIds: ['alice'] });
    const aliceBob = toggleTaskOwnerSelection(alice, 'bob', 'me');
    expect(aliceBob).toEqual({ scope: 'team', memberIds: ['alice', 'bob'] });
    expect(toggleTaskOwnerSelection(aliceBob, 'alice', 'me')).toEqual({
      scope: 'team',
      memberIds: ['bob'],
    });
    // Unticking the last person returns to every task.
    expect(toggleTaskOwnerSelection(alice, 'alice', 'me')).toEqual(all);
    // Ticking only yourself is My Tasks; adding a teammate from there keeps you.
    const my = toggleTaskOwnerSelection(all, 'me', 'me');
    expect(my).toEqual({ scope: 'my', memberIds: [] });
    expect(toggleTaskOwnerSelection(my, 'alice', 'me')).toEqual({
      scope: 'team',
      memberIds: ['me', 'alice'],
    });
    expect(toggleTaskOwnerSelection(my, 'me', 'me')).toEqual(all);
    expect(
      toggleTaskOwnerSelection({ scope: 'team', memberIds: ['me', 'alice'] }, 'alice', 'me')
    ).toEqual({ scope: 'my', memberIds: [] });
  });
});

describe('task machine filter', () => {
  const sessions = [
    { id: 's-local', machineId: m1 },
    { id: 's-remote', machineId: m2 },
    { id: 's-none' },
  ];
  const shown = (filter: ReturnType<typeof resolveTaskMachineFilter>) =>
    sessions.filter((session) => isSessionInTaskMachineFilter(session, filter)).map((s) => s.id);

  it('admits every session when empty and narrows to the chosen machines otherwise', () => {
    expect(shown(resolveTaskMachineFilter([], [m1, m2]))).toEqual([
      's-local',
      's-remote',
      's-none',
    ]);
    expect(shown(resolveTaskMachineFilter([m1], [m1, m2]))).toEqual(['s-local']);
    expect(shown(resolveTaskMachineFilter([m1, m2], [m1, m2]))).toEqual(['s-local', 's-remote']);
  });

  it('prunes machines removed from the workspace and preserves choices while loading', () => {
    expect(shown(resolveTaskMachineFilter([m1, 'removed'], [m1, m2]))).toEqual(['s-local']);
    expect(shown(resolveTaskMachineFilter(['removed'], [m1, m2]))).toEqual([
      's-local',
      's-remote',
      's-none',
    ]);
    // An unloaded catalog keeps the saved selection rather than flashing unfiltered rows.
    expect(shown(resolveTaskMachineFilter([m2, 'removed'], []))).toEqual(['s-remote']);
  });

  it('toggles machines on and off without duplicates', () => {
    const one = toggleTaskMachineSelection([], m1);
    expect(one).toEqual([m1]);
    const two = toggleTaskMachineSelection(one, m2);
    expect(two).toEqual([m1, m2]);
    expect(toggleTaskMachineSelection(two, m1)).toEqual([m2]);
    expect(toggleTaskMachineSelection(one, m1)).toEqual([]);
  });

  it('lists online machines first (this device first), keeps offline machines with sessions, and hides empty offline machines', () => {
    const m3 = 'machine-3' as MachineId;
    const m4 = 'machine-4' as MachineId;
    const machines = new Map([
      [m1, { name: 'Studio' }],
      [m2, { name: 'MacBook Pro' }],
      [m3, { name: 'Old Linux' }],
      [m4, { name: 'Retired Box' }],
    ]);
    const candidates = selectSidebarFilterMachines({
      machines,
      onlineMachineIds: new Set([m1, m2]),
      localMachineId: m2,
      sessions: [{ machineId: m3 }, { machineId: 'unknown-host' }],
    });
    expect(candidates).toEqual([
      { machineId: m2, name: 'MacBook Pro', online: true, isCurrentMachine: true },
      { machineId: m1, name: 'Studio', online: true, isCurrentMachine: false },
      { machineId: m3, name: 'Old Linux', online: false, isCurrentMachine: false },
      { machineId: 'unknown-host', name: 'unknown-host', online: false, isCurrentMachine: false },
    ]);
  });
});

describe('shared workspace Cloud Machine local-project policy', () => {
  it('allows local-project sessions on open-local-project machines without per-project visibility rows', () => {
    const cloudMachine = 'cloud-machine-1' as MachineId;
    const session = {
      id: 'cloud-local-session',
      machineId: cloudMachine,
      userId: 'teammate',
      project: { kind: 'local' as const, localProjectId: p1 },
    };
    const visibleMachines = new Set<MachineId>([cloudMachine]);
    const emptyProjects = new Set<string>();
    const openMachines = new Set<MachineId>([cloudMachine]);

    // Without openLocalProjectMachineIds, non-owned machines stay default-deny per project.
    expect(isSessionEditableToUser(session, visibleMachines, emptyProjects, 'me')).toBe(false);
    expect(isSessionMachineAvailable(session, visibleMachines, emptyProjects)).toBe(false);

    // With verified openLocalProjectMachineIds, local-project sessions are editable and visible.
    expect(
      isSessionEditableToUser(
        session,
        visibleMachines,
        emptyProjects,
        'me',
        new Set(),
        openMachines
      )
    ).toBe(true);
    expect(isSessionMachineAvailable(session, visibleMachines, emptyProjects, openMachines)).toBe(
      true
    );
    expect(
      resolveSessionVisibilityState(session, visibleMachines, emptyProjects, {
        currentUserId: 'me',
        openLocalProjectMachineIds: openMachines,
      })
    ).toBe('visible');
    expect(
      filterSessionsByVisibility(
        [session],
        visibleMachines,
        emptyProjects,
        false,
        'me',
        false,
        new Set(),
        undefined,
        undefined,
        'ws_1',
        openMachines
      ).map((row) => row.id)
    ).toEqual(['cloud-local-session']);

    // Defense-in-depth: machine must still be present in visibleMachineIds.
    expect(
      isSessionEditableToUser(session, new Set(), emptyProjects, 'me', new Set(), openMachines)
    ).toBe(false);
    expect(isSessionMachineAvailable(session, new Set(), emptyProjects, openMachines)).toBe(false);

    // Owner assignment accepts teammates on a shared Cloud Machine without per-project rows.
    const machineMap = new Map([
      [
        cloudMachine,
        {
          machineId: cloudMachine,
          ownerUserId: 'svc_ws_ws_1',
          sharedWithTeam: true,
          updatedAt: 100,
        },
      ],
    ]);
    expect(getSessionOwnerAccessReason(session, 'me', machineMap, new Map())).toBe(
      'projectNotShared'
    );
    expect(getSessionOwnerAccessReason(session, 'me', machineMap, new Map(), openMachines)).toBe(
      null
    );
  });
});

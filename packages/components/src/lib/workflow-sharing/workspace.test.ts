import type { WorkspaceId } from '@lody/shared';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { LocalShortcutStore, PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { WorkflowSharing } from './workspace';
import { parseRecipe, recipeZip } from './portable';
import { unzipSync, strFromU8 } from 'fflate';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  vi.stubGlobal('navigator', {
    locks: { request: async (_key: string, run: () => Promise<unknown>) => run() },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('imports into the real Prompt runtime, exports current edits, and preserves edited resources on removal', async () => {
  const repo = await LoroRepo.create({});
  const store = await LocalShortcutStore.open({
    repo,
    workspaceId: 'workflow-test',
    userId: 'owner',
  });
  const shortcuts = new PromptShortcutRuntime(store);
  const runtime = {
    workspaceId: 'workflow-test',
    repo,
    contentMode: 'plaintext',
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  try {
    const recipe = await parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Review\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [prompt.yaml, companion.yaml]\n---\n',
        ],
        [
          'prompt.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Review\nslug: review\npromptFile: prompt.md\n',
        ],
        [
          'companion.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Companion\nslug: companion\npromptFile: prompt.md\n',
        ],
        ['prompt.md', 'Review these changes.'],
      ]),
      'review'
    );
    const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
    const originalWrite = localStorage.setItem.bind(localStorage);
    let interrupt = true;
    localStorage.setItem = (key, value) => {
      if (interrupt && value.includes('"state":"created"')) {
        interrupt = false;
        throw Error('synthetic receipt interruption');
      }
      originalWrite(key, value);
    };
    await expect(service.apply(recipe, binding)).rejects.toThrow('synthetic receipt interruption');
    expect(service.list()[0]?.rows[0]?.state).toBe('pending');
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
    const receipt = await service.apply(recipe, binding);
    const entry = shortcuts.getSnapshot().entries.find((e) => e.slug === 'review');
    if (!entry) throw Error('Prompt not installed');
    expect((await shortcuts.read(entry)).prompt).toBe('Review these changes.');
    await service.apply(recipe, binding);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
    await shortcuts.save({
      base: entry,
      value: {
        ...(await shortcuts.read(entry)),
        prompt: 'User-edited review.',
        revision: 'edited',
        updatedAt: 9999999999999,
      },
    });
    const exported = await service.export(receipt.id);
    const bytes = recipeZip(
      'Review',
      'Example',
      exported.filter((r) => r.path === 'prompt.yaml')
    );
    const files = new Map(
      Object.entries(unzipSync(bytes)).map(([name, value]) => [name, strFromU8(value)])
    );
    const parsed = await parseRecipe(files, 'export');
    expect(parsed.resources[0]?.prompt).toBe('User-edited review.');
    expect([...files.values()].join('\n')).not.toContain('workflow-test');
    await service.remove(receipt.id);
    expect(service.list()[0]?.rows[0]?.state).toBe('preserved');
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
    const mixed = await service.apply(recipe, binding);
    expect(mixed.rows.map((row) => row.state)).toEqual(['preserved', 'created']);
    const preserved = shortcuts.getSnapshot().entries.find((row) => row.id === entry.id);
    if (!preserved) throw Error('Edited Prompt missing');
    expect((await shortcuts.read(preserved)).prompt).toBe('User-edited review.');
    await service.remove(mixed.id);
    expect(shortcuts.getSnapshot().entries.map((row) => row.id)).toEqual([entry.id]);
    const cleanFiles = new Map(
      [...files].map(([name, text]) => [
        name,
        name.endsWith('.yaml') ? text.replace('slug: review', 'slug: review-clean') : text,
      ])
    );
    const clean = await service.apply(await parseRecipe(cleanFiles, 'clean'), binding);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
    await service.remove(clean.id);
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
    expect(service.list().find((r) => r.id === clean.id)?.rows[0]?.state).toBe('removed');
    const cleanRecipe = await parseRecipe(cleanFiles, 'clean');
    const foreignBinding = { ...binding, machineId: 'other' };
    const foreign = await service.apply(cleanRecipe, foreignBinding);
    const adopted = await service.preview(cleanRecipe, binding);
    expect(adopted.rows[0]?.action).toBe('adopt');
    const adoptedReceipt = await service.apply(cleanRecipe, binding);
    expect(adoptedReceipt.rows[0]?.state).toBe('adopted');
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
    await service.remove(foreign.id);
    const restored = await service.apply(cleanRecipe, binding);
    expect(restored.rows[0]?.state).toBe('created');
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('rejects Skills before any product writes', async () => {
  await expect(
    parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Unsupported\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [skills/test]\n---\n',
        ],
      ]),
      'unsupported'
    )
  ).rejects.toThrow('Skills');
});

it('imports Role recommendations into a paused Schedule and exports without duplicating Role instructions', async () => {
  const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'workflow-roles', userId: 'owner' })
  );
  const runtime = {
    workspaceId: 'workflow-roles',
    repo,
    contentMode: 'plaintext',
    withScheduleStore: async (_id: string, run: () => Promise<unknown>) => run(),
    writer: {
      flockRowUpdate: async (id: string, key: string[], update: (value: unknown) => unknown) => {
        const handle = await repo.openFlockDoc(id);
        return handle.flock.txn(() => {
          const value = update(handle.flock.get(key));
          if (value === undefined) return false;
          handle.flock.set(key, value as never);
          return true;
        });
      },
    },
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(
    runtime,
    'owner',
    shortcuts,
    () => true,
    () => 'example'
  );
  try {
    const files = new Map([
      [
        'README.md',
        '---\ntitle: Scheduled review\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [role.yaml, schedule.yaml]\n---\n',
      ],
      [
        'role.yaml',
        'schemaVersion: 1\nkind: role\nname: Reviewer\npromptFile: role.md\nrecommended:\n  agent: example\n  runConfig:\n    modelId: review-model\n    modeId: safe\n',
      ],
      ['role.md', 'Review independently.\n'],
      [
        'schedule.yaml',
        'schemaVersion: 1\nkind: schedule\nname: Daily review\npromptFile: check.md\nroleFile: role.yaml\ntrigger:\n  kind: interval\n  everyMs: 60000\n',
      ],
      ['check.md', 'Check the project.'],
    ]);
    const recipe = await parseRecipe(files, 'review');
    const binding = {
      machineId: 'machine',
      agentConfigId: 'agent',
      timeZone: 'UTC',
      applyRecommendations: true,
    };
    const flush = repo.flush.bind(repo);
    let interrupted = false;
    repo.flush = async () => {
      const pending = service.list()[0]?.rows.find((r) => r.kind === 'schedule');
      const document = pending
        ? await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).read(pending.id)
        : null;
      if (document && !interrupted) {
        interrupted = true;
        expect(document.definition.enabled).toBe(false);
        throw Error('synthetic interruption before registry publication');
      }
      await flush();
    };
    await expect(service.apply(recipe, binding)).rejects.toThrow('synthetic interruption');
    expect(await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).list()).toHaveLength(
      0
    );
    expect(service.list()[0]?.rows.find((r) => r.kind === 'schedule')?.state).toBe('pending');
    const receipt = await service.apply(recipe, binding);
    const schedule = receipt.rows.find((r) => r.kind === 'schedule');
    if (!schedule) throw Error('Schedule missing');
    const document = await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).read(
      schedule.id
    );
    expect(document?.definition.enabled).toBe(false);
    expect(document?.definition.agent).toMatchObject({ modelId: 'review-model', modeId: 'safe' });
    expect(document?.prompt).toBe('Review independently.\n\n\nCheck the project.');
    const exported = await service.export(receipt.id);
    const exportedSchedule = exported.find((r) => r.definition.kind === 'schedule');
    expect(exportedSchedule?.rolePath).toBeUndefined();
    expect(exportedSchedule?.prompt).toBe(document?.prompt);
    await service.remove(receipt.id);
    expect(service.list()[0]?.rows.find((r) => r.kind === 'role')?.state).toBe('removed');
    expect(await new ScheduleRepository(repo, runtime.workspaceId).list()).toHaveLength(0);
    const restored = await service.apply(recipe, binding);
    const { getWorkspaceFlockDocId, workspaceFlockKeys } = await import('@lody/shared');
    const role = restored.rows.find((row) => row.kind === 'role');
    if (!role || !document) throw Error('Missing installed resources');
    const memory = { providerId: 'private-provider', memoryId: 'private-memory' };
    const configOptionValues = { effort: 'high', apiKey: 'private-option' };
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(runtime.workspaceId));
    const key = workspaceFlockKeys.agentRole(role.id as import('@lody/shared').AgentRoleId);
    handle.flock.txn(() => {
      const row = handle.flock.get(key) as Record<string, unknown>;
      handle.flock.set(key, {
        ...row,
        runConfig: { modelId: 'review-model', memory, configOptionValues },
      } as never);
    });
    await new ScheduleRepository(repo, runtime.workspaceId).save({
      scheduleId: restored.rows.find((r) => r.kind === 'schedule')!.id,
      actorId: 'owner',
      now: Date.now(),
      activationId: 'edit',
      activityId: 'edit',
      draft: {
        ...document.definition,
        prompt: document.prompt,
        agent: { ...document.definition.agent, memory, configOptionValues: { effort: 'high' } },
      },
    });
    const archive = unzipSync(recipeZip('Review', 'Example', await service.export(receipt.id)));
    const exportedFiles = new Map(
      Object.entries(archive).map(([path, bytes]) => [path, strFromU8(bytes)])
    );
    const roundTrip = await parseRecipe(exportedFiles, 'edited');
    for (const { definition } of roundTrip.resources) {
      if (definition.kind === 'prompt') throw Error('Unexpected Prompt');
      expect(definition.recommended?.runConfig).toMatchObject({
        modelId: 'review-model',
        configOptionValues: { effort: 'high' },
      });
    }
    expect([...exportedFiles.values()].join('\n')).not.toMatch(
      /private-provider|private-memory|private-option|apiKey/
    );
    await service.remove(receipt.id);
    expect(service.list()[0]?.rows.find((r) => r.kind === 'role')?.state).toBe('preserved');
    expect(await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).list()).toHaveLength(
      1
    );
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('fences a switched workspace after preparing an import receipt but before authoring the Prompt', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'scope-test', userId: 'owner' })
  );
  let current = true;
  const service = new WorkflowSharing(
    { repo, workspaceId: 'scope-test', contentMode: 'plaintext' } as unknown as WorkspaceRuntime,
    'owner',
    shortcuts,
    () => current
  );
  const originalWrite = localStorage.setItem.bind(localStorage);
  localStorage.setItem = (key, value) => {
    originalWrite(key, value);
    if (value.includes('"baseline"')) current = false;
  };
  try {
    const recipe = await parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Scope check\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [prompt.yaml]\n---\n',
        ],
        [
          'prompt.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Scope\nslug: scope\npromptFile: prompt.md\n',
        ],
        ['prompt.md', 'Synthetic prompt.'],
      ]),
      'scope'
    );
    await expect(
      service.apply(recipe, { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' })
    ).rejects.toThrow('Workspace or account changed');
    expect(shortcuts.getSnapshot().entries).toHaveLength(0);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('rejects missing required metadata and unknown entry fields without accepting a different sharing format', async () => {
  const base =
    '---\ntitle: Valid\ndescription: Example\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [prompt.yaml]\n';
  const resources = new Map([
    [
      'prompt.yaml',
      'schemaVersion: 1\nkind: prompt\nname: Review\nslug: review\npromptFile: prompt.md\n',
    ],
    ['prompt.md', 'Synthetic prompt.'],
  ]);
  for (const header of [
    base.replace('description: Example\n', ''),
    base + 'unknownField: true\n',
    base.replace('languages: [en]', 'languages: [en, en]'),
  ]) {
    await expect(
      parseRecipe(new Map([...resources, ['README.md', header + '---\n']]), 'invalid')
    ).rejects.toThrow();
  }
});

it('rejects distinct prompt files claiming the same incoming slug before installation', async () => {
  const prompt = 'schemaVersion: 1\nkind: prompt\nname: Review\nslug: review\npromptFile: text.md';
  await expect(
    parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Review\ndescription: Review\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [one.yaml, two.yaml]\n---\n',
        ],
        ['one.yaml', prompt],
        ['two.yaml', prompt],
        ['text.md', 'Review this.'],
      ]),
      'fixture'
    )
  ).rejects.toThrow('Duplicate recipe prompt slug');
});

function reviewFiles(alpha: string, beta: string | null) {
  const files = new Map([
    [
      'README.md',
      `---\ntitle: Review\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [alpha.yaml${beta === null ? '' : ', beta.yaml'}]\n---\n`,
    ],
    [
      'alpha.yaml',
      'schemaVersion: 1\nkind: prompt\nname: Alpha\nslug: alpha\npromptFile: text.md\n',
    ],
    ['text.md', alpha],
  ]);
  if (beta !== null)
    files.set(
      'beta.yaml',
      'schemaVersion: 1\nkind: prompt\nname: Beta\nslug: beta\npromptFile: beta.md\n'
    );
  if (beta !== null) files.set('beta.md', beta);
  return files;
}

it('updates the same workflow in place, keeps edits, and never forks duplicate resources', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'workflow-update', userId: 'owner' })
  );
  const runtime = {
    workspaceId: 'workflow-update',
    repo,
    contentMode: 'plaintext',
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  const read = async (slug: string) => {
    const entry = shortcuts.getSnapshot().entries.find((value) => value.slug === slug);
    return entry ? (await shortcuts.read(entry)).prompt : undefined;
  };
  try {
    const first = await service.apply(
      await parseRecipe(reviewFiles('alpha one', 'beta one'), 'review'),
      binding
    );
    const beta = shortcuts.getSnapshot().entries.find((value) => value.slug === 'beta');
    if (!beta) throw Error('Prompt missing');
    await shortcuts.save({
      base: beta,
      value: {
        ...(await shortcuts.read(beta)),
        prompt: 'My own instructions.',
        revision: 'edited',
        updatedAt: 9999999999999,
      },
    });

    const next = await parseRecipe(reviewFiles('alpha two', 'beta two'), 'review');
    const plan = await service.preview(next, binding);
    expect(plan.mode).toBe('update');
    expect(plan.rows.map((row) => row.action)).toEqual(['update', 'conflict']);

    const updated = await service.apply(next, binding);
    expect(updated.id).toBe(first.id);
    expect(await read('alpha')).toBe('alpha two');
    expect(await read('beta')).toBe('My own instructions.');

    await service.apply(next, binding, { decisions: { 'beta.yaml': { takeUpstream: true } } });
    expect(await read('beta')).toBe('beta two');

    const same = await service.apply(next, { ...binding, timeZone: 'Europe/Berlin' });
    expect(service.list()).toHaveLength(1);
    expect(same.id).toBe(first.id);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);

    const withoutBeta = await parseRecipe(reviewFiles('alpha two', null), 'review');
    const removal = await service.preview(withoutBeta, binding);
    expect(removal.rows.find((row) => row.path === 'beta.yaml')?.action).toBe('upstream-removed');
    await service.apply(withoutBeta, binding);
    expect(await read('beta')).toBe('beta two');
    await service.apply(withoutBeta, binding, { decisions: { 'beta.yaml': { remove: true } } });
    expect(await read('beta')).toBeUndefined();
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('recognizes the same workflow after its folder was renamed, once the person says so', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'workflow-rename', userId: 'owner' })
  );
  const runtime = {
    workspaceId: 'workflow-rename',
    repo,
    contentMode: 'plaintext',
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  try {
    const installed = await service.apply(
      await parseRecipe(reviewFiles('alpha one', 'beta one'), 'review'),
      binding
    );
    const renamed = await parseRecipe(reviewFiles('alpha two', 'beta one'), 'review-copy');
    const plan = await service.preview(renamed, binding);
    expect(plan.mode).toBe('install');
    expect(plan.candidates.map((candidate) => candidate.id)).toEqual([installed.id]);
    const adopted = await service.apply(renamed, binding, { receiptId: installed.id });
    expect(adopted.id).toBe(installed.id);
    expect(adopted.originKey).toBe(renamed.originKey);
    expect(service.list()).toHaveLength(1);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('recognizes its own resources after the installation record was lost', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'workflow-lost', userId: 'owner' })
  );
  const runtime = {
    workspaceId: 'workflow-lost',
    repo,
    contentMode: 'plaintext',
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  const recipe = await parseRecipe(reviewFiles('alpha one', 'beta one'), 'review');
  try {
    await service.apply(recipe, binding);
    localStorage.setItem(
      `lody:workflow-sharing:${encodeURIComponent('workflow-lost')}:${encodeURIComponent('owner')}`,
      '[]'
    );
    const plan = await service.preview(recipe, binding);
    expect(plan.mode).toBe('install');
    expect(plan.rows.map((row) => row.action)).toEqual(['adopt', 'adopt']);
    const restored = await service.apply(recipe, binding);
    expect(restored.rows.map((row) => row.state)).toEqual(['adopted', 'adopted']);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('preserves adopted pre-existing roles, prompts, and schedules when removing an imported workflow', async () => {
  const {
    getWorkspaceFlockDocId,
    normalizeAgentRole,
    readWorkspaceAgentRolesFromFlock,
    serializeAgentRoleRow,
    workspaceFlockKeys,
  } = await import('@lody/shared');
  const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
  const workspaceId = 'workflow-adopted-preserve' as WorkspaceId;
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId, userId: 'owner' })
  );
  const runtime = {
    workspaceId,
    repo,
    contentMode: 'plaintext',
    withScheduleStore: async (_id: string, run: () => Promise<unknown>) => run(),
    writer: {
      flockRowUpdate: async (id: string, key: string[], update: (value: unknown) => unknown) => {
        const handle = await repo.openFlockDoc(id);
        return handle.flock.txn(() => {
          const value = update(handle.flock.get(key));
          if (value === undefined) return false;
          handle.flock.set(key, value as never);
          return true;
        });
      },
    },
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const schedules = new ScheduleRepository(repo, workspaceId);
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  try {
    const preRole = normalizeAgentRole({
      v: 1,
      id: 'pre-existing-role',
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Reviewer',
      description: 'Existing role',
      machineId: 'machine',
      agentConfigId: 'agent',
      runConfig: {},
      promptPrefix: 'Role v1.',
      revision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    });
    if (!preRole) throw Error('Failed to create pre-existing role fixture');
    const flockHandle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    flockHandle.flock.txn(() => {
      flockHandle.flock.set(
        workspaceFlockKeys.agentRole(preRole.id as import('@lody/shared').AgentRoleId),
        serializeAgentRoleRow(preRole) as never
      );
    });

    await shortcuts.save({
      base: null,
      bodyDocId: 'pre-existing-prompt',
      value: {
        v: 1,
        id: 'pre-existing-prompt',
        workspaceId,
        ownerUserId: 'owner',
        name: 'Quick check',
        description: 'Existing prompt',
        slug: 'quick-check',
        prompt: 'Prompt v1.',
        mentions: [],
        scope: {},
        revision: 'rev-1',
        createdAt: 1000,
        updatedAt: 1000,
      },
    });

    await schedules.save({
      scheduleId: 'pre-existing-schedule',
      actorId: 'owner',
      now: 1000,
      activationId: 'pre-existing-schedule',
      activityId: 'create-pre-existing-schedule',
      create: true,
      initialEnabled: true,
      draft: {
        title: 'Nightly check',
        prompt: 'Schedule v1.',
        machineId: 'machine',
        agent: { agentConfigId: 'agent' },
        trigger: { kind: 'interval', everyMs: 60000, anchorAt: '2026-01-01T00:00:00.000Z' },
        misfirePolicy: { kind: 'skip' },
        overlapPolicy: 'skip',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
      },
    });

    const makeRecipe = (version: 'v1' | 'v2') =>
      parseRecipe(
        new Map([
          [
            'README.md',
            '---\ntitle: Adopted suite\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [role.yaml, prompt.yaml, schedule.yaml, created.yaml]\n---\n',
          ],
          [
            'role.yaml',
            'schemaVersion: 1\nkind: role\nname: Reviewer\ndescription: Existing role\npromptFile: role.md\n',
          ],
          ['role.md', `Role ${version}.`],
          [
            'prompt.yaml',
            'schemaVersion: 1\nkind: prompt\nname: Quick check\ndescription: Existing prompt\nslug: quick-check\npromptFile: prompt.md\n',
          ],
          ['prompt.md', `Prompt ${version}.`],
          [
            'schedule.yaml',
            'schemaVersion: 1\nkind: schedule\nname: Nightly check\npromptFile: schedule.md\ntrigger:\n  kind: interval\n  everyMs: 60000\n',
          ],
          ['schedule.md', `Schedule ${version}.`],
          [
            'created.yaml',
            'schemaVersion: 1\nkind: prompt\nname: Workflow owned\nslug: workflow-owned\npromptFile: created.md\n',
          ],
          ['created.md', `Created ${version}.`],
        ]),
        'adopted-suite'
      );

    const v1 = await makeRecipe('v1');
    const preview = await service.preview(v1, binding);
    expect(preview.rows.map((row) => [row.path, row.action])).toEqual([
      ['role.yaml', 'adopt'],
      ['prompt.yaml', 'adopt'],
      ['schedule.yaml', 'adopt'],
      ['created.yaml', 'add'],
    ]);

    const installed = await service.apply(v1, binding);
    expect(
      installed.rows.map((row) => ({ path: row.path, state: row.state, adopted: row.adopted }))
    ).toEqual([
      { path: 'role.yaml', state: 'adopted', adopted: true },
      { path: 'prompt.yaml', state: 'adopted', adopted: true },
      { path: 'created.yaml', state: 'created', adopted: undefined },
      { path: 'schedule.yaml', state: 'adopted', adopted: true },
    ]);

    const v2 = await makeRecipe('v2');
    const updated = await service.apply(v2, binding);
    expect(
      updated.rows.map((row) => ({ path: row.path, state: row.state, adopted: row.adopted }))
    ).toEqual([
      { path: 'role.yaml', state: 'adopted', adopted: true },
      { path: 'prompt.yaml', state: 'adopted', adopted: true },
      { path: 'created.yaml', state: 'created', adopted: undefined },
      { path: 'schedule.yaml', state: 'adopted', adopted: true },
    ]);

    await service.remove(updated.id);
    const saved = service.list().find((entry) => entry.id === updated.id);
    expect(saved?.rows.map((row) => [row.path, row.state])).toEqual([
      ['role.yaml', 'preserved'],
      ['prompt.yaml', 'preserved'],
      ['created.yaml', 'removed'],
      ['schedule.yaml', 'preserved'],
    ]);

    const remainingRoles = readWorkspaceAgentRolesFromFlock(flockHandle.flock);
    expect(remainingRoles.map((role) => [role.id, role.promptPrefix])).toEqual([
      ['pre-existing-role', 'Role v2.'],
    ]);
    expect(shortcuts.getSnapshot().entries.map((entry) => entry.slug)).toEqual(['quick-check']);
    const remainingSchedule = await schedules.read('pre-existing-schedule');
    expect(remainingSchedule?.prompt).toBe('Schedule v2.');
    expect(remainingSchedule?.definition.enabled).toBe(true);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('completes removal without throwing when an adopted prompt shortcut is owned by another member', async () => {
  const workspaceId = 'workflow-teammate-prompt';
  const repo = await LoroRepo.create({});
  const remote = {
    acquire: async () => ({
      join: async () => {},
      sync: async () => {},
      release: async () => {},
    }),
    dispose: async () => {},
  };
  const teammateShortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId, userId: 'teammate' }),
    remote
  );
  const ownerShortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId, userId: 'owner' }),
    remote
  );
  await teammateShortcuts.start();
  await ownerShortcuts.start();
  const service = new WorkflowSharing(
    {
      workspaceId,
      repo,
      contentMode: 'plaintext',
    } as unknown as WorkspaceRuntime,
    'owner',
    ownerShortcuts
  );
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  try {
    await teammateShortcuts.save({
      base: null,
      bodyDocId: 'teammate-prompt',
      value: {
        v: 1,
        id: 'teammate-prompt',
        workspaceId,
        ownerUserId: 'teammate',
        name: 'Shared review',
        slug: 'shared-review',
        prompt: 'Team review instructions.',
        mentions: [],
        scope: {},
        revision: 'team-rev-1',
        createdAt: 1000,
        updatedAt: 1000,
      },
    });
    await teammateShortcuts.flush();
    expect(
      ownerShortcuts.getSnapshot().entries.find((entry) => entry.id === 'teammate-prompt')
        ?.ownerUserId
    ).toBe('teammate');

    const recipe = await parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Team workflow\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [shared.yaml, owned.yaml]\n---\n',
        ],
        [
          'shared.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Shared review\nslug: shared-review\npromptFile: shared.md\n',
        ],
        ['shared.md', 'Team review instructions.'],
        [
          'owned.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Owned helper\nslug: owned-helper\npromptFile: owned.md\n',
        ],
        ['owned.md', 'Owner helper instructions.'],
      ]),
      'team-workflow'
    );

    const receipt = await service.apply(recipe, binding);
    expect(receipt.rows.map((row) => [row.path, row.state])).toEqual([
      ['shared.yaml', 'adopted'],
      ['owned.yaml', 'created'],
    ]);
    expect(ownerShortcuts.getSnapshot().entries).toHaveLength(2);

    await expect(service.remove(receipt.id)).resolves.toBeUndefined();
    const afterRemove = service.list().find((entry) => entry.id === receipt.id);
    expect(afterRemove?.rows.map((row) => [row.path, row.state])).toEqual([
      ['shared.yaml', 'preserved'],
      ['owned.yaml', 'removed'],
    ]);
    expect(ownerShortcuts.getSnapshot().entries.map((entry) => entry.id)).toEqual([
      'teammate-prompt',
    ]);

    const key = `lody:workflow-sharing:${encodeURIComponent(workspaceId)}:${encodeURIComponent('owner')}`;
    const stored = JSON.parse(localStorage.getItem(key) ?? '[]') as Array<{
      id: string;
      rows: Array<{ path: string; state: string; adopted?: boolean }>;
    }>;
    delete stored[0]!.rows[0]!.adopted;
    stored[0]!.rows[0]!.state = 'created';
    localStorage.setItem(key, JSON.stringify(stored));

    await expect(service.remove(receipt.id)).resolves.toBeUndefined();
    expect(service.list()[0]?.rows[0]?.state).toBe('preserved');
    expect(ownerShortcuts.getSnapshot().entries.map((entry) => entry.id)).toEqual([
      'teammate-prompt',
    ]);
  } finally {
    await ownerShortcuts.dispose();
    await teammateShortcuts.dispose();
    await repo.destroy();
  }
});

it('applies upstream v2 update when recovering an interrupted pending v1 write', async () => {
  const workspaceId = 'workflow-pending-v2';
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId, userId: 'owner' })
  );
  const service = new WorkflowSharing(
    {
      workspaceId,
      repo,
      contentMode: 'plaintext',
    } as unknown as WorkspaceRuntime,
    'owner',
    shortcuts
  );
  const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
  try {
    const v1 = await parseRecipe(reviewFiles('alpha v1', null), 'review');
    const v2 = await parseRecipe(reviewFiles('alpha v2', null), 'review');

    const originalWrite = localStorage.setItem.bind(localStorage);
    let interrupt = true;
    localStorage.setItem = (key, value) => {
      if (interrupt && value.includes('"state":"created"')) {
        interrupt = false;
        throw Error('synthetic receipt interruption after v1 write');
      }
      originalWrite(key, value);
    };

    await expect(service.apply(v1, binding)).rejects.toThrow(
      'synthetic receipt interruption after v1 write'
    );
    expect(service.list()[0]?.rows[0]?.state).toBe('pending');
    const entryAfterV1 = shortcuts.getSnapshot().entries.find((entry) => entry.slug === 'alpha');
    if (!entryAfterV1) throw Error('Expected v1 prompt to be written before receipt crash');
    expect((await shortcuts.read(entryAfterV1)).prompt).toBe('alpha v1');

    const plan = await service.preview(v2, binding);
    expect(plan.rows[0]?.action).toBe('update');

    const recovered = await service.apply(v2, binding);
    expect(recovered.rows[0]?.state).toBe('created');
    expect(recovered.revision).toBe(v2.revision);

    const entryAfterV2 = shortcuts.getSnapshot().entries.find((entry) => entry.slug === 'alpha');
    if (!entryAfterV2) throw Error('Expected v2 prompt to exist');
    expect((await shortcuts.read(entryAfterV2)).prompt).toBe('alpha v2');
    expect(await service.inspect(recovered.id)).toEqual([
      { path: 'alpha.yaml', kind: 'prompt', name: 'Alpha', state: 'unchanged' },
    ]);

    await service.remove(recovered.id);
    expect(shortcuts.getSnapshot().entries).toHaveLength(0);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

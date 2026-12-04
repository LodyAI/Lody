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
    await expect(service.install(recipe, binding)).rejects.toThrow(
      'synthetic receipt interruption'
    );
    expect(service.list()[0]?.rows[0]?.state).toBe('pending');
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
    const receipt = await service.install(recipe, binding);
    const entry = shortcuts.getSnapshot().entries.find((e) => e.slug === 'review');
    if (!entry) throw Error('Prompt not installed');
    expect((await shortcuts.read(entry)).prompt).toBe('Review these changes.');
    await service.install(recipe, binding);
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
    const mixed = await service.install(recipe, binding);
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
    const clean = await service.install(await parseRecipe(cleanFiles, 'clean'), binding);
    expect(shortcuts.getSnapshot().entries).toHaveLength(2);
    await service.remove(clean.id);
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
    expect(service.list().find((r) => r.id === clean.id)?.rows[0]?.state).toBe('removed');
    const cleanRecipe = await parseRecipe(cleanFiles, 'clean');
    const foreignBinding = { ...binding, machineId: 'other' };
    const foreign = await service.install(cleanRecipe, foreignBinding);
    await expect(service.install(cleanRecipe, binding)).rejects.toThrow(
      'Prompt slug already exists'
    );
    await service.remove(foreign.id);
    const restored = await service.install(cleanRecipe, binding);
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
    await expect(service.install(recipe, binding)).rejects.toThrow('synthetic interruption');
    expect(await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).list()).toHaveLength(
      0
    );
    expect(service.list()[0]?.rows.find((r) => r.kind === 'schedule')?.state).toBe('pending');
    const receipt = await service.install(recipe, binding);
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
    const restored = await service.install(recipe, binding);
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
      service.install(recipe, { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' })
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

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
          '---\ntitle: Review\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [prompt.yaml]\n---\n',
        ],
        [
          'prompt.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Review\nslug: review\npromptFile: prompt.md\n',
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
    const entry = shortcuts.getSnapshot().entries[0];
    if (!entry) throw Error('Prompt not installed');
    expect((await shortcuts.read(entry)).prompt).toBe('Review these changes.');
    await service.install(recipe, binding);
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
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
    const bytes = recipeZip('Review', 'Example', exported);
    const files = new Map(
      Object.entries(unzipSync(bytes)).map(([name, value]) => [name, strFromU8(value)])
    );
    const parsed = await parseRecipe(files, 'export');
    expect(parsed.resources[0]?.prompt).toBe('User-edited review.');
    expect([...files.values()].join('\n')).not.toContain('workflow-test');
    await service.remove(receipt.id);
    expect(service.list()[0]?.rows[0]?.state).toBe('preserved');
    expect(shortcuts.getSnapshot().entries).toHaveLength(1);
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
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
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
      ['role.md', 'Review independently.'],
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
    expect(document?.prompt).toBe('Review independently.\n\nCheck the project.');
    const exported = await service.export(receipt.id);
    const exportedSchedule = exported.find((r) => r.definition.kind === 'schedule');
    expect(exportedSchedule?.rolePath).toBeUndefined();
    expect(exportedSchedule?.prompt).toBe(document?.prompt);
    await service.remove(receipt.id);
    expect(await new ScheduleRepository(repo, 'workflow-roles' as WorkspaceId).list()).toHaveLength(
      0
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

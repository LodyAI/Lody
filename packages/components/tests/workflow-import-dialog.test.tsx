// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { LoroRepo } from 'loro-repo';
import { LocalShortcutStore, PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import type { AgentConfigMeta, MachineId, MachineViewMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { WorkflowImportDialogView } from '../src/components/settings/workflow-import-dialog';
import { parseRecipe } from '../src/lib/workflow-sharing/portable';
import { WorkflowSharing } from '../src/lib/workflow-sharing/workspace';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const binding = { machineId: 'machine', agentConfigId: 'agent', timeZone: 'UTC' };
const config = { id: 'agent', name: 'Codex', machineId: 'machine' } as unknown as AgentConfigMeta;
const machine = {
  id: 'machine',
  name: 'Studio',
  ownerUserId: 'owner',
  timeZone: 'UTC',
} as unknown as MachineViewMeta;

function reviewFiles(alpha: string, beta: string) {
  return new Map([
    [
      'README.md',
      '---\ntitle: Review\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [alpha.yaml, beta.yaml]\n---\n',
    ],
    [
      'alpha.yaml',
      'schemaVersion: 1\nkind: prompt\nname: Alpha\nslug: alpha\npromptFile: alpha.md\n',
    ],
    ['alpha.md', alpha],
    ['beta.yaml', 'schemaVersion: 1\nkind: prompt\nname: Beta\nslug: beta\npromptFile: beta.md\n'],
    ['beta.md', beta],
  ]);
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(async () => {
  await initI18n('en');
  localStorage.clear();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: async (_key: string, run: () => Promise<unknown>) => run() },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
};

/** Wait for the observable state the next step depends on, never a fixed delay. */
const waitFor = async (predicate: () => boolean) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  throw Error('The dialog never reached the expected state');
};

const dialogText = () =>
  document.body.querySelector('[data-testid="workflow-import-dialog"]')?.textContent ?? '';

const button = (text: string) =>
  [...document.body.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes(text)
  );

it('shows what changes, keeps an edited resource by default, and applies a chosen upstream version', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'workflow-dialog', userId: 'owner' })
  );
  const service = new WorkflowSharing(
    {
      workspaceId: 'workflow-dialog',
      repo,
      contentMode: 'plaintext',
    } as unknown as WorkspaceRuntime,
    'owner',
    shortcuts
  );
  const read = async (slug: string) => {
    const entry = shortcuts.getSnapshot().entries.find((value) => value.slug === slug);
    return entry ? (await shortcuts.read(entry)).prompt : undefined;
  };
  try {
    await service.apply(await parseRecipe(reviewFiles('alpha one', 'beta one'), 'review'), binding);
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
    let applied = false;

    await act(async () => {
      root?.render(
        createElement(WorkflowImportDialogView, {
          open: true,
          onOpenChange: () => {},
          onApplied: () => {
            applied = true;
          },
          service,
          recipe: next,
          targetReceiptId: service.list()[0]!.id,
          configs: [config],
          machines: new Map([[machine.id as MachineId, machine]]),
          userId: 'owner',
          canManageMachine: () => true,
        })
      );
    });
    await waitFor(() => button('Continue')?.hasAttribute('disabled') === false);

    await act(async () => button('Continue')?.click());
    await waitFor(() => dialogText().includes('Studio'));
    await act(async () => button('Continue')?.click());
    await waitFor(() => dialogText().includes('You edited this'));
    expect(dialogText()).toContain('You edited this and it changed in this folder');
    expect(dialogText()).toContain('Changed in this folder');
    expect(button('Apply 1 updates')).toBeTruthy();

    await act(async () => button('Use the new version')?.click());
    await waitFor(() => button('Apply 2 updates') !== undefined);

    await act(async () => button('Apply 2 updates')?.click());
    await waitFor(() => applied);
    expect(await read('alpha')).toBe('alpha two');
    expect(await read('beta')).toBe('beta two');
    expect(service.list()[0]?.revision).toBe(next.revision);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

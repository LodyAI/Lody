// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { PlatformContext } from '@lody/platform/react';
import { LoroRepo } from 'loro-repo';
import { LocalShortcutStore, PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import type { AgentConfigMeta, MachineId, MachineViewMeta, WorkspaceId } from '@lody/shared';
import type { i18n } from 'i18next';
import { userAtom } from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { PromptShortcutRuntimeProvider } from '../src/providers/prompt-shortcut-provider';
import { WorkflowImportDialogView } from '../src/components/settings/workflow-import-dialog';
import { WorkflowSharingSetting } from '../src/components/settings/workflow-sharing-setting';
import { parseRecipe } from '../src/lib/workflow-sharing/portable';
import { WorkflowSharing } from '../src/lib/workflow-sharing/workspace';
import { createStaticStore } from '@lody/platform';
import { createTestI18n, withTestI18n } from './test-i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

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
let testI18n: i18n | undefined;
let prevLocksDescriptor: PropertyDescriptor | undefined;
let hadActEnvironment = false;
let prevActEnvironment: boolean | undefined;

beforeEach(() => {
  hadActEnvironment = Object.prototype.hasOwnProperty.call(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  prevActEnvironment = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;

  testI18n = createTestI18n();
  localStorage.clear();
  prevLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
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
  container = undefined;
  testI18n = undefined;

  if (prevLocksDescriptor) {
    Object.defineProperty(navigator, 'locks', prevLocksDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'locks');
  }
  prevLocksDescriptor = undefined;

  if (hadActEnvironment) {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = prevActEnvironment;
  } else {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});

const renderWithI18n = (node: ReactNode) => root?.render(withTestI18n(node, testI18n!));

/** Wait for the observable state the next step depends on, never a fixed delay. */
const waitFor = async (predicate: () => boolean) => {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(predicate()).toBe(true);
  });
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
      renderWithI18n(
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

it('disables primary submission when recipe contains schedules and target machine lacks schedule protocol', async () => {
  const workspaceId = 'workflow-schedule-gate' as WorkspaceId;
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId, userId: 'owner' })
  );
  const service = new WorkflowSharing(
    {
      workspaceId,
      repo,
      contentMode: 'plaintext',
      withScheduleStore: async (_id: string, run: () => Promise<unknown>) => run(),
    } as unknown as WorkspaceRuntime,
    'owner',
    shortcuts
  );
  try {
    const recipe = await parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: Scheduled check\ndescription: Synthetic workflow fixture\nauthors: [{name: Example}]\nlanguages: [en]\nresources: [alpha.yaml, schedule.yaml]\n---\n',
        ],
        [
          'alpha.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Alpha\nslug: alpha\npromptFile: alpha.md\n',
        ],
        ['alpha.md', 'Check status.'],
        [
          'schedule.yaml',
          'schemaVersion: 1\nkind: schedule\nname: Daily check\npromptFile: alpha.md\ntrigger:\n  kind: interval\n  everyMs: 60000\n',
        ],
      ]),
      'scheduled-check'
    );
    let applied = false;

    await act(async () => {
      renderWithI18n(
        createElement(WorkflowImportDialogView, {
          open: true,
          onOpenChange: () => {},
          onApplied: () => {
            applied = true;
          },
          service,
          recipe,
          configs: [config],
          machines: new Map([[machine.id as MachineId, machine]]),
          canManageMachine: () => true,
        })
      );
    });
    await waitFor(() => button('Continue')?.hasAttribute('disabled') === false);

    await act(async () => button('Continue')?.click());
    await waitFor(() => dialogText().includes('Update the target machine to import Schedules.'));

    const submitButton = button('Install 2 items');
    expect(submitButton).toBeDefined();
    expect(submitButton?.hasAttribute('disabled')).toBe(true);

    await act(async () => submitButton?.click());
    expect(applied).toBe(false);
    expect(service.list()).toHaveLength(0);
    expect(shortcuts.getSnapshot().entries).toHaveLength(0);
    expect(await new ScheduleRepository(repo, workspaceId).list()).toHaveLength(0);
  } finally {
    await shortcuts.dispose();
    await repo.destroy();
  }
});

it('exports workflow.zip from an E2EE workspace in one action', async () => {
  const repo = await LoroRepo.create({});
  const shortcuts = new PromptShortcutRuntime(
    await LocalShortcutStore.open({ repo, workspaceId: 'ws-e2ee', userId: 'owner' })
  );
  const runtime = {
    workspaceId: 'ws-e2ee',
    workspaceSlug: 'ws-e2ee',
    accountId: 'owner',
    repo,
    contentMode: 'e2ee',
    waitForContentAdmission: async () => {},
  } as unknown as WorkspaceRuntime;
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const createObjectUrl = vi.fn(() => 'blob:workflow');
  const revokeObjectUrl = vi.fn();
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectUrl;
  URL.revokeObjectURL = revokeObjectUrl;
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const store = createStore();
  store.set(userAtom, { id: 'owner' } as never);
  store.set(runtimeAtom, runtime);
  store.set(workspaceContentModeAtom, {
    accountId: 'owner',
    workspaceId: 'ws-e2ee',
    workspaceSlug: 'ws-e2ee',
    descriptor: {
      workspaceId: 'ws-e2ee',
      contentMode: 'e2ee',
      contentModeVersion: 1,
      genesisHash: 'a'.repeat(64),
      cryptoOrgId: 'org-1',
      activation: 'control-only',
    },
  } as never);
  try {
    await service.apply(
      await parseRecipe(reviewFiles('secret alpha', 'secret beta'), 'review'),
      binding
    );
    await act(async () => {
      renderWithI18n(
        createElement(
          PlatformContext.Provider,
          {
            value: {
              ...TEST_CLOUD_PLATFORM,
              cloudApi: {
                ...TEST_CLOUD_PLATFORM.cloudApi!,
                useQuery: () => undefined as never,
              },
              identity: {
                ...TEST_CLOUD_PLATFORM.identity,
                session: createStaticStore({ status: 'authenticated', user: { id: 'owner' } }),
              },
            },
          },
          createElement(
            Provider,
            { store },
            createElement(
              AuthenticatedConvexContext.Provider,
              {
                value: {
                  isAuthenticated: true,
                  isLoading: false,
                  authSessionId: 'sess-1',
                  confirmedUnauthenticated: false,
                  isRecovering: false,
                  claimAutomaticCommand: () => false,
                  requestAuthRecovery: () => {},
                },
              },
              createElement(
                PromptShortcutRuntimeProvider,
                { runtime: shortcuts },
                createElement(WorkflowSharingSetting)
              )
            )
          )
        )
      );
    });
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Public export author"]'
    );
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'Example Author'
      );
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Export current resources')?.click());
    await waitFor(() => createObjectUrl.mock.calls.length === 1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:workflow');
  } finally {
    anchorClick.mockRestore();
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
    await shortcuts.dispose();
    await repo.destroy();
  }
});

// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { strFromU8, unzipSync } from 'fflate';
import { LoroRepo } from 'loro-repo';
import { describe, expect, it, vi } from 'vitest';
import { createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  ClientHostProvider,
  lodyCommands,
  lodyQueries,
  type LodyClient,
  type MachineRef,
  type MachineSummary,
  type ProjectRef,
  type ScheduleSummary,
  type WorkspaceRef,
} from '@lody/plugin-sdk/client';
import type { WorkspaceId } from '@lody/shared';
import {
  DEFAULT_TRIAGE_SETTINGS,
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  renderIntakePrompt,
  type TriageCard,
  type TriageSettings,
} from '@lody/shared/plugins/feedback-triage';
import { LocalShortcutStore, PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { userAtom } from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { initI18n } from '../src/i18n';
import { parseRecipe } from '../src/lib/workflow-sharing/portable';
import { WorkflowSharing } from '../src/lib/workflow-sharing/workspace';
import { builtinDigest } from '../src/plugins/builtins/manifest-text';
import {
  pluginMachineInstallations,
  selectPluginMachineRow,
} from '../src/plugins/builtins/plugin-machines';
import { getFeedbackTriageCopy } from '../src/plugins/builtins/feedback-triage/copy';
import { pullRequestOfCard } from '../src/plugins/builtins/feedback-triage/pull-request';
import { triageCardDate } from '../src/plugins/builtins/feedback-triage/triage-date';
import { ownsArrowKeys } from '../src/plugins/builtins/feedback-triage/triage-deck';
import { buildTriageSessionRequest } from '../src/plugins/builtins/feedback-triage/triage-deck-screen';
import {
  MachineTriageSettingsForm,
  makePresetId,
} from '../src/plugins/builtins/feedback-triage/triage-settings';
import {
  buildFeedbackTriageRecipeZip,
  FEEDBACK_TRIAGE_SCHEDULE_NAME,
  matchesFeedbackTriageIntakeSchedule,
} from '../src/plugins/builtins/feedback-triage/workflow-recipe';
import { TEST_CLOUD_PLATFORM } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const card = (over: Partial<TriageCard>): TriageCard => ({
  sourceKey: 'github:pr:acme/studio#12',
  sourceKind: 'github_pr',
  sourceId: '#12',
  repo: 'acme/studio',
  labels: [],
  title: 'Synthetic',
  summary: 'Synthetic',
  background: '',
  nextSteps: '',
  status: 'pending',
  history: [],
  createdAt: new Date(2026, 11, 20, 9).getTime(),
  updatedAt: 0,
  ...over,
});

describe('feedback triage client invariants', () => {
  it('names a pull request to close only when the card agrees with itself', () => {
    const pull = 'https://github.com/acme/studio/pull/12';
    const target = { repoFullName: 'acme/studio', number: 12 };
    expect(pullRequestOfCard(card({ url: pull }))).toEqual(target);
    expect(pullRequestOfCard(card({}))).toEqual(target);
    expect(pullRequestOfCard(card({ url: 'https://github.com/acme/studio/pull/13' }))).toBeNull();
    expect(pullRequestOfCard(card({ url: 'https://github.com/other/repo/pull/12' }))).toBeNull();
    expect(pullRequestOfCard(card({ url: pull, sourceKind: 'github_issue' }))).toBeNull();
    expect(pullRequestOfCard(card({ repo: undefined }))).toBeNull();
  });

  it('says how long ago by calendar day, and falls back to when the card was added', () => {
    const now = new Date(2026, 11, 31, 10);
    const said = (sourceCreatedAt: string | undefined, locale = 'en') => {
      const { kind, relative } = triageCardDate(card({ sourceCreatedAt }), now, locale);
      return `${kind} ${relative}`;
    };
    expect(said(new Date(2026, 11, 31, 7).toISOString())).toBe('opened 3 hours ago');
    // 25 hours back is yesterday; 47 hours back is the day before.
    expect(said(new Date(2026, 11, 30, 9).toISOString(), 'zh-CN')).toBe('opened 昨天');
    expect(said(new Date(2026, 11, 29, 11).toISOString())).toBe('opened 2 days ago');
    expect(said('2026-12-31')).toBe('opened today');
    expect(said(undefined)).toBe('added 1 week ago');
    expect(said('not a date')).toBe('added 1 week ago');
  });

  it('excludes compiled builtin workspace entries and picks the best machine row', () => {
    const mOnline = { workspaceId: 'ws', machineId: 'm-online' } as MachineRef;
    const mInstalled = { workspaceId: 'ws', machineId: 'm-installed' } as MachineRef;
    const mOffline = { workspaceId: 'ws', machineId: 'm-offline' } as MachineRef;

    const installations = pluginMachineInstallations('feedback-triage', [
      {
        pluginId: 'feedback-triage',
        enabled: true,
        clientDigest: builtinDigest('feedback-triage'),
        machine: mOffline,
      },
      { pluginId: 'feedback-triage', enabled: false, machine: mInstalled },
      { pluginId: 'feedback-triage', enabled: true, machine: mOnline },
      { pluginId: 'instabox', enabled: true, machine: mOffline },
    ]);

    expect([...installations.installed].sort()).toEqual(['m-installed', 'm-online']);
    expect([...installations.enabled.keys()]).toEqual(['m-online']);

    const rows: MachineSummary[] = [
      { machine: mOffline, name: 'Offline', presence: 'offline', agentConfigs: [] },
      { machine: mInstalled, name: 'Installed', presence: 'online', agentConfigs: [] },
      { machine: mOnline, name: 'Enabled', presence: 'online', agentConfigs: [] },
    ];
    expect(selectPluginMachineRow(rows, installations)?.machine.machineId).toBe('m-online');
    expect(selectPluginMachineRow(rows, installations, 'm-offline')?.machine.machineId).toBe(
      'm-offline'
    );
  });

  it('guards arrow-key shortcuts inside inputs, tabs, menus, dialogs, and expanded popups', () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <div role="tablist"><button role="tab">Deck</button></div>
      <div role="menu"><button role="menuitem">Item</button></div>
      <div role="alertdialog"><button>Confirm</button></div>
      <button aria-expanded="true" aria-haspopup="listbox"><span>Sort</span></button>
      <div contenteditable="true"><span>Draft</span></div>
      <input type="text" />
      <article><p>Card body</p></article>
    `;

    expect(ownsArrowKeys(host.querySelector('[role="tab"]'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[role="menuitem"]'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[role="alertdialog"] button'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[aria-expanded="true"] span'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[contenteditable="true"] span'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('input'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('article p'))).toBe(false);
  });

  it('builds session dispatch requests with project targeting, role precedence, and PR linking', () => {
    const machine = { workspaceId: 'ws', machineId: 'm-1' } as MachineRef;
    const settings = {
      ...DEFAULT_TRIAGE_SETTINGS,
      defaultRoleId: 'role-default',
      targetProjectId: 'proj-studio',
    };
    const prCard = card({ url: 'https://github.com/acme/studio/pull/12' });

    const prDispatch = buildTriageSessionRequest(machine, settings, prCard, {
      promptTemplate: 'Review {{title}}',
      roleId: 'role-override',
      requestId: 'req-1',
    });
    expect(prDispatch.target).toEqual({
      workspaceId: 'ws',
      machineId: 'm-1',
      projectId: 'proj-studio',
    });
    expect(prDispatch.request.roleId).toBe('role-override');
    expect(prDispatch.request.pullRequestUrl).toBe(prCard.url);

    const issueDispatch = buildTriageSessionRequest(
      machine,
      { ...settings, targetProjectId: undefined },
      card({ sourceKind: 'github_issue' }),
      { promptTemplate: 'Investigate', requestId: 'req-2' }
    );
    expect(issueDispatch.target).toBe(machine);
    expect(issueDispatch.request.roleId).toBe('role-default');
    expect(issueDispatch.request.pullRequestUrl).toBeUndefined();
  });

  it('slugifies and deduplicates custom right-action preset IDs', () => {
    const existing = [
      { id: 'custom-action', label: 'Custom action', promptTemplate: '{{card}}' },
      { id: 'custom-action-2', label: 'Custom action', promptTemplate: '{{card}}' },
    ];
    expect(makePresetId('Custom action', existing)).toBe('custom-action-3');
    expect(makePresetId('自定义动作', [])).toBe('action');
  });

  it('round-trips awesome-lody v1 recipe .zip into a disabled schedule, activates on machine, and gates export via usePlaintextCopy', async () => {
    await initI18n('en');
    const prevLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: async (_key: string, run: () => Promise<unknown>) => run() },
    });
    localStorage.clear();

    const workspaceId = 'ws-triage-recipe' as WorkspaceId;
    const workspace = { workspaceId } as WorkspaceRef;
    const machine = { workspaceId, machineId: 'm-1' } as MachineRef;
    const targetProject = {
      workspaceId,
      machineId: 'm-1',
      projectId: 'proj-lody',
    } as ProjectRef;

    const repo = await LoroRepo.create({});
    const shortcuts = new PromptShortcutRuntime(
      await LocalShortcutStore.open({ repo, workspaceId, userId: 'owner' })
    );
    let admissionChecks = 0;
    const signScheduleDeclaration = async () => 'signed-e2ee-schedule-declaration';
    const runtime = {
      workspaceId,
      workspaceSlug: 'ws-triage-recipe',
      accountId: 'owner',
      repo,
      contentMode: 'e2ee',
      signScheduleDeclaration,
      withScheduleStore: async (_id: string, run: () => Promise<unknown>) => run(),
      waitForContentAdmission: async () => {
        admissionChecks += 1;
      },
    } as unknown as WorkspaceRuntime;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const prevCreateObjectUrl = URL.createObjectURL;
    const prevRevokeObjectUrl = URL.revokeObjectURL;
    const capturedBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    URL.createObjectURL = ((blob: Blob) => {
      capturedBlobs.push(blob);
      return `blob:triage-${capturedBlobs.length}`;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL;
    const downloadedNames: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadedNames.push(this.download);
      });

    try {
      const settings: TriageSettings = {
        ...DEFAULT_TRIAGE_SETTINGS,
        targetProjectId: 'proj-lody',
        defaultRepo: 'LodyAI/lody',
        intakePromptTemplate: [
          'Pull recent open GitHub issues and pull requests from {{repo}}.',
          'Call `plugin__feedback-triage__list_cards` before calling `plugin__feedback-triage__upsert_card`.',
        ].join('\n'),
      };

      const { resources, zipBytes } = buildFeedbackTriageRecipeZip({
        author: 'Lody Team',
        settings,
      });
      expect(resources).toHaveLength(1);
      expect(resources[0]?.prompt).toBe(renderIntakePrompt(settings));

      const unzippedFiles = new Map(
        Object.entries(unzipSync(zipBytes)).map(([name, bytes]) => [name, strFromU8(bytes)])
      );
      const parsedRecipe = await parseRecipe(unzippedFiles, 'feedback-triage-intake');
      expect(parsedRecipe.authors).toEqual(['Lody Team']);
      expect(parsedRecipe.resources).toHaveLength(1);
      expect(parsedRecipe.resources[0]?.definition).toMatchObject({
        schemaVersion: 1,
        kind: 'schedule',
        name: FEEDBACK_TRIAGE_SCHEDULE_NAME,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      });
      expect(parsedRecipe.resources[0]?.prompt).toBe(renderIntakePrompt(settings));

      const sharing = new WorkflowSharing(runtime, 'owner', shortcuts);
      const receipt = await sharing.apply(parsedRecipe, {
        machineId: machine.machineId,
        agentConfigId: 'agent-codex',
        timeZone: 'UTC',
      });
      const scheduleReceiptRow = receipt.rows.find((row) => row.kind === 'schedule');
      if (!scheduleReceiptRow) throw Error('Expected imported schedule row');

      const scheduleRepo = new ScheduleRepository(repo, workspaceId, {
        protectedContent: true,
        signDeclaration: signScheduleDeclaration,
      });
      const storedBeforeToggle = await scheduleRepo.read(scheduleReceiptRow.id);
      expect(storedBeforeToggle?.definition.enabled).toBe(false);
      expect(storedBeforeToggle?.definition.project).toBeUndefined();
      expect(storedBeforeToggle?.definition.title).toBe(FEEDBACK_TRIAGE_SCHEDULE_NAME);
      expect(storedBeforeToggle?.prompt).toBe(renderIntakePrompt(settings));

      const importedSummary: ScheduleSummary = {
        scheduleId: scheduleReceiptRow.id,
        title: storedBeforeToggle!.definition.title,
        enabled: storedBeforeToggle!.definition.enabled,
        machine,
      };
      expect(matchesFeedbackTriageIntakeSchedule(importedSummary, settings)).toBe(true);
      expect(
        matchesFeedbackTriageIntakeSchedule(
          { ...importedSummary, title: 'Unrelated Schedule' },
          settings
        )
      ).toBe(false);
      expect(
        matchesFeedbackTriageIntakeSchedule(
          { ...importedSummary, title: 'Project Schedule', project: targetProject },
          settings
        )
      ).toBe(true);

      const queryTargets = new Map<string, unknown>();
      const commandCalls: Array<{
        target: unknown;
        commandId: string;
        input: { scheduleId: string; enabled: boolean };
      }> = [];

      const uiSettings: TriageSettings = {
        ...settings,
        defaultRepo: undefined,
      };

      let liveEnabled = importedSummary.enabled;
      let failNextToggle = false;
      const hostBindings = {
        useLodyQuery: (target: unknown, descriptor: { id: string }) => {
          queryTargets.set(descriptor.id, target);
          if (descriptor.id === lodyQueries.schedules.id) {
            return {
              status: 'ready' as const,
              data: { items: [{ ...importedSummary, enabled: liveEnabled }] },
              refresh: () => {},
            };
          }
          if (descriptor.id === lodyQueries.members.id) {
            return {
              status: 'ready' as const,
              data: { items: [{ userId: 'owner', displayName: 'Lody Team' }] },
              refresh: () => {},
            };
          }
          return { status: 'ready' as const, data: { items: [] }, refresh: () => {} };
        },
        useLodyCommand: (target: unknown, command: { id: string }) => ({
          pending: false,
          mutate: async (input: { scheduleId: string; enabled: boolean }) => {
            commandCalls.push({ target, commandId: command.id, input });
            if (failNextToggle) {
              failNextToggle = false;
              throw Error('Machine schedule protocol unavailable');
            }
            await scheduleRepo.setEnabled({
              scheduleId: input.scheduleId,
              enabled: input.enabled,
              actorId: 'owner',
              now: Date.now(),
              activationId: 'act-enable-1',
              requestId: 'req-enable-1',
            });
            liveEnabled = input.enabled;
          },
        }),
        useQuery: (_target: unknown, descriptor: { id: string }) => {
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings) {
            return { status: 'ready' as const, data: uiSettings, refresh: () => {} };
          }
          return { status: 'loading' as const };
        },
        useMutation: () => ({
          pending: false,
          mutate: async (input: unknown) => input,
        }),
        useLody: () =>
          ({
            settings: { open: () => {} },
            screens: { open: () => {} },
            ui: {
              toast: () => {},
              confirm: async () => true,
              openExternalUrl: async () => true,
              copyToClipboard: async () => {},
            },
          }) as unknown as LodyClient,
      };

      const store = createStore();
      store.set(userAtom, {
        id: 'owner',
        email: 'owner@example.com',
        name: 'Owner Fallback',
      });
      store.set(runtimeAtom, runtime);

      await act(async () => {
        root.render(
          createElement(
            PlatformContext.Provider,
            {
              value: {
                ...TEST_CLOUD_PLATFORM,
                identity: {
                  ...TEST_CLOUD_PLATFORM.identity,
                  session: createStaticStore({
                    status: 'authenticated',
                    user: { id: 'owner' },
                  }),
                },
              },
            },
            createElement(
              Provider,
              { store },
              createElement(
                ClientHostProvider,
                { value: hostBindings as never },
                createElement(MachineTriageSettingsForm, {
                  workspace,
                  machine,
                  machineName: 'Studio Mac',
                  roles: [],
                  projects: [
                    {
                      project: targetProject,
                      name: 'Lody',
                      repository: 'LodyAI/lody',
                    },
                  ],
                  copy: getFeedbackTriageCopy('en'),
                })
              )
            )
          )
        );
      });

      expect(queryTargets.get(lodyQueries.schedules.id)).toBe(machine);

      const authorInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Public export author"]'
      );
      expect(authorInput?.value).toBe('Lody Team');

      const scheduleSwitch = container.querySelector<HTMLButtonElement>(
        `button[role="switch"][aria-label="${FEEDBACK_TRIAGE_SCHEDULE_NAME}"]`
      );
      expect(scheduleSwitch).not.toBeNull();
      expect(scheduleSwitch?.getAttribute('aria-checked')).toBe('false');

      await act(async () => {
        scheduleSwitch?.click();
      });

      expect(commandCalls).toEqual([
        {
          target: machine,
          commandId: lodyCommands.scheduleSetEnabled.id,
          input: { scheduleId: scheduleReceiptRow.id, enabled: true },
        },
      ]);
      expect(scheduleSwitch?.getAttribute('aria-checked')).toBe('true');
      const storedAfterToggle = await scheduleRepo.read(scheduleReceiptRow.id);
      expect(storedAfterToggle?.definition.enabled).toBe(true);

      const exportButton = [...container.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes('Export workflow (.zip)')
      );
      expect(exportButton).toBeDefined();
      expect(exportButton?.hasAttribute('disabled')).toBe(false);

      // Without E2EE workspaceContentModeAtom admission, usePlaintextCopy refuses the export.
      await act(async () => {
        exportButton?.click();
      });
      expect(capturedBlobs).toHaveLength(0);
      expect(downloadedNames).toHaveLength(0);

      // Once E2EE content mode admission is verified, usePlaintextCopy admits the .zip download.
      store.set(workspaceContentModeAtom, {
        accountId: 'owner',
        workspaceId,
        workspaceSlug: 'ws-triage-recipe',
        descriptor: {
          workspaceId,
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash: 'a'.repeat(64),
          cryptoOrgId: 'org-1',
          activation: 'control-only',
        },
      } as never);

      const checksBeforeAdmittedExport = admissionChecks;
      await act(async () => {
        exportButton?.click();
      });

      expect(admissionChecks).toBeGreaterThan(checksBeforeAdmittedExport);
      expect(capturedBlobs).toHaveLength(1);
      expect(downloadedNames).toEqual(['feedback-triage-workflow.zip']);
      expect(revokedUrls).toEqual(['blob:triage-1']);

      const exportedBytes = await new Promise<Uint8Array>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error ?? Error('Failed to read exported zip blob'));
        reader.readAsArrayBuffer(capturedBlobs[0]!);
      });
      const exportedFiles = new Map(
        Object.entries(unzipSync(exportedBytes)).map(([name, bytes]) => [
          name,
          strFromU8(bytes),
        ])
      );
      const exportedRecipe = await parseRecipe(exportedFiles, 'ui-exported-triage');
      expect(exportedRecipe.authors).toEqual(['Lody Team']);
      expect(exportedRecipe.resources[0]?.prompt).toBe(renderIntakePrompt(settings));

      // Failed schedule toggle rolls back optimistic Switch state and surfaces error inline.
      failNextToggle = true;
      await act(async () => {
        scheduleSwitch?.click();
      });
      expect(scheduleSwitch?.getAttribute('aria-checked')).toBe('true');
      expect(container.textContent).toContain('Machine schedule protocol unavailable');

      // Clearing author disables Export workflow (.zip).
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          authorInput,
          '   '
        );
        authorInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(exportButton?.hasAttribute('disabled')).toBe(true);
    } finally {
      anchorClick.mockRestore();
      URL.createObjectURL = prevCreateObjectUrl;
      URL.revokeObjectURL = prevRevokeObjectUrl;
      await act(async () => {
        root.unmount();
      });
      container.remove();
      await shortcuts.dispose();
      await repo.destroy();
      if (prevLocks) Object.defineProperty(navigator, 'locks', prevLocks);
    }
  });
});

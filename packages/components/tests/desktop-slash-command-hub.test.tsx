/**
 * @vitest-environment jsdom
 */
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_ROLE_VERSION,
  type AgentConfigId,
  type AgentRoleId,
  type MachineId,
  type McpServerId,
  type StatusViewTier,
} from '@lody/shared';
import {
  canOpenDesktopSlashHubForElement,
  DesktopSlashCommandHub,
  openDesktopSlashHubForElement,
  resolveSlashHubState,
  stepSlashHubHighlight,
  type SlashHubState,
  type SlashHubStateDescriptor,
} from '../src/components/mentions/desktop-slash-command-hub';
import {
  buildCloudMachinePowerItems,
  buildSlashHubViewResult,
  resolveSlashHubView,
  type DisabledSlashHubMenuItem,
  type SelectableSlashHubMenuItem,
  type SlashHubViewResult,
} from '../src/components/mentions/slash-hub-items';
import type {
  SlashHubController,
  SlashHubNewChatController,
  SlashHubRoleItem,
  SlashHubSessionController,
} from '../src/components/mentions/slash-hub-types';
import { getCommandKeybindings, useCommand } from '../src/lib/commands';
import { CommandShortcutHost } from '../src/lib/commands/shortcut-host';
import { enterPreviewFocus, leavePreviewFocus } from '../src/lib/commands/preview-focus-capture';
import {
  detectSlashHubTrigger,
  shouldOpenMidSentenceRootMatch,
  shouldTriggerGlobalSlashComposer,
  stripSlashTriggerSpan,
  type SlashHubScope,
} from '../src/lib/slash-hub-trigger';
import {
  addSlashHubUsage,
  computeSlashHubUsageScores,
  SLASH_HUB_USAGE_HALF_LIFE_MS,
} from '../src/lib/slash-hub-usage';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const machineA = 'machine-a' as MachineId;
const machineB = 'machine-b' as MachineId;

function makeRole(
  id: string,
  name: string,
  machineId: MachineId,
  selectable = true
): SlashHubRoleItem {
  return {
    role: {
      v: AGENT_ROLE_VERSION,
      id: id as AgentRoleId,
      ownerUserId: 'user-1',
      visibility: 'private',
      name,
      description: '',
      machineId,
      agentConfigId: 'cfg-1' as AgentConfigId,
      runConfig: {},
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    machineId,
    machineName: machineId === machineA ? 'MacBook' : 'Cloud',
    quotaSummary: null,
    selectable,
    isCrossMachine: machineId !== machineA,
  };
}

function resolveView(
  controller: SlashHubController,
  query: string,
  opts: {
    scope?: SlashHubScope | null;
    hasBodyText?: boolean;
    availableCommands?: Array<{ name: string; description?: string }>;
    promptShortcutSource?: import('../src/components/mentions/mention-registry').MentionCategorySources['promptShortcut'];
  } = {}
) {
  return resolveSlashHubView({
    scope: opts.scope ?? null,
    query,
    controller,
    availableCommands: opts.availableCommands ?? [],
    promptShortcutSource: opts.promptShortcutSource,
    hasBodyText: opts.hasBodyText ?? false,
    t: testI18n.t,
  });
}

describe('slash-hub-trigger pure rules', () => {
  it('triggers at start or after whitespace for / and 、, never inside URLs or paths, and restricts mid-sentence inline scopes to colon', () => {
    expect(detectSlashHubTrigger('/', 1)).toMatchObject({
      trigger: '/',
      query: '',
      isMidSentence: false,
      hasBodyText: false,
    });
    expect(detectSlashHubTrigger('、model', 6)).toMatchObject({
      trigger: '、',
      query: 'model',
      isMidSentence: false,
    });
    expect(detectSlashHubTrigger('hello /mod', 10)).toMatchObject({
      trigger: '/',
      triggerIndex: 6,
      query: 'mod',
      isMidSentence: true,
      hasBodyText: true,
    });
    expect(detectSlashHubTrigger('/model opus', 11)).toMatchObject({
      inlineScope: 'model',
      query: 'opus',
    });
    expect(detectSlashHubTrigger('hello /model opus', 17)).toBeNull();
    expect(detectSlashHubTrigger('hello /model:opus', 17)).toMatchObject({
      inlineScope: 'model',
      query: 'opus',
      isMidSentence: true,
    });
    expect(detectSlashHubTrigger('https://example.com', 19)).toBeNull();
    expect(detectSlashHubTrigger('src/app.tsx', 11)).toBeNull();
    expect(detectSlashHubTrigger('/usr/local', 10)).toBeNull();
    expect(detectSlashHubTrigger('/foo.ts', 7)).toBeNull();
    expect(
      detectSlashHubTrigger('/status ', 8, null, {
        blockedInlineTokens: new Set(['status', 'fork', 'copy']),
      })
    ).toBeNull();
    expect(
      detectSlashHubTrigger('/status ', 8, null, {
        blockedRanges: [{ start: 0, end: 7 }],
      })
    ).toBeNull();
    expect(
      detectSlashHubTrigger('/status ', 8, 'status', {
        blockedInlineTokens: new Set(['status']),
      })
    ).toMatchObject({ inlineScope: 'status', query: '' });
  });

  it('enforces the open-with-highlight invariant at both runtime and the type level', () => {
    expect(shouldOpenMidSentenceRootMatch(2)).toBe(true);
    expect(shouldOpenMidSentenceRootMatch(3)).toBe(false);
    expect(shouldOpenMidSentenceRootMatch(4)).toBe(false);

    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      agent: {
        currentConfig: {
          id: 'ag-1' as AgentConfigId,
          name: 'Claude',
          machineId: machineA,
          agentType: 'claude',
          cliType: 'builtin',
          description: undefined,
          env: {},
        },
        locked: true,
        options: [],
        onSelect: vi.fn(),
      },
      model: {
        currentId: 'm1',
        currentLabel: 'Model 1',
        options: [{ value: 'm1', label: 'Model 1' }],
        onSelect: vi.fn(),
      },
      onAttach: vi.fn(),
    };

    // Mid-sentence bare `/` opens with the first enabled item highlighted.
    const triggerMatch = detectSlashHubTrigger('check /', 7)!;
    const view = resolveView(controller, '');
    expect(view.hasSelectable).toBe(true);
    if (!view.hasSelectable) throw new Error('expected selectable view');
    // Index 0 is the locked (disabled) Agent row, so default selection skips to Model.
    expect(view.items[0]?.id).toBe('cat:agent');
    expect(view.items[0]?.disabled).toBe(true);
    expect(view.selectableEntries[0]?.item.id).toBe('cat:model');

    const initialState = resolveSlashHubState({
      disabled: false,
      triggerMatch,
      triggerKey: '6:/',
      dismissedTriggerKey: null,
      explicitScope: null,
      effectiveScope: null,
      effectiveQuery: '',
      view,
      highlightOverride: null,
    });
    expect(initialState.status).toBe('open-selectable');
    if (initialState.status !== 'open-selectable') throw new Error('expected open-selectable');
    expect(initialState.highlighted.item.id).toBe('cat:model');

    // Cycling wraps strictly within selectable entries and skips disabled items.
    const next = stepSlashHubHighlight(
      initialState.view.selectableEntries,
      initialState.highlighted,
      'next'
    );
    expect(next.item.id).toBe('action:attach');
    const wrapped = stepSlashHubHighlight(initialState.view.selectableEntries, next, 'next');
    expect(wrapped.item.id).toBe('cat:model');

    // A stale override pointing at a missing/disabled id synchronously falls back to item 0.
    const recovered = resolveSlashHubState({
      disabled: false,
      triggerMatch,
      triggerKey: '6:/',
      dismissedTriggerKey: null,
      explicitScope: null,
      effectiveScope: null,
      effectiveQuery: '',
      view,
      highlightOverride: { contextKey: initialState.contextKey, itemId: 'cat:agent' },
    });
    expect(recovered.status).toBe('open-selectable');
    if (recovered.status !== 'open-selectable') throw new Error('expected open-selectable');
    expect(recovered.highlighted.item.id).toBe('cat:model');

    // Root search with zero matching items closes immediately.
    const zeroRootView = resolveView(controller, 'zzzzzz');
    expect(zeroRootView.hasSelectable).toBe(false);
    const zeroRootState = resolveSlashHubState({
      disabled: false,
      triggerMatch: detectSlashHubTrigger('check /zzzzzz', 13)!,
      triggerKey: '6:/',
      dismissedTriggerKey: null,
      explicitScope: null,
      effectiveScope: null,
      effectiveQuery: 'zzzzzz',
      view: zeroRootView,
      highlightOverride: null,
    });
    expect(zeroRootState.status).toBe('closed');

    // Inline-typed scope with zero matches (`/open the file...`) closes instead of trapping Enter.
    const inlineZeroView = resolveView(controller, 'the file', { scope: 'open' });
    expect(inlineZeroView.hasSelectable).toBe(false);
    const inlineZeroState = resolveSlashHubState({
      disabled: false,
      triggerMatch: detectSlashHubTrigger('/open the file', 14)!,
      triggerKey: '0:/',
      dismissedTriggerKey: null,
      explicitScope: null,
      effectiveScope: 'open',
      effectiveQuery: 'the file',
      view: inlineZeroView,
      highlightOverride: null,
    });
    expect(inlineZeroState.status).toBe('closed');

    // Compile-time invariants: illegal states cannot be constructed or forged.
    const selectableItem = initialState.highlighted.item;
    const disabledItem = view.items[0] as DisabledSlashHubMenuItem;
    const checkState = (_state: SlashHubState) => {};
    const checkDescriptor = (_state: SlashHubStateDescriptor) => {};
    const checkView = (_view: SlashHubViewResult) => {};
    const checkExecute = (_item: SelectableSlashHubMenuItem) => {};

    checkState(initialState);
    checkExecute(selectableItem);
    // @ts-expect-error disabled items cannot be passed to an executor
    checkExecute(disabledItem);

    // @ts-expect-error external callers cannot forge SlashHubState with an out-of-bounds index
    checkState({
      status: 'open-selectable',
      triggerMatch,
      triggerKey: '6:/',
      contextKey: initialState.contextKey,
      view,
      highlighted: { index: 99, item: selectableItem },
    });

    checkDescriptor({
      status: 'open-selectable',
      triggerMatch,
      triggerKey: '6:/',
      contextKey: initialState.contextKey,
      view,
      // @ts-expect-error open-selectable cannot have a null highlight
      highlighted: null,
    });

    checkDescriptor({
      status: 'open-selectable',
      triggerMatch,
      triggerKey: '6:/',
      contextKey: initialState.contextKey,
      view,
      // @ts-expect-error open-selectable cannot highlight a disabled item
      highlighted: { index: 0, item: disabledItem },
    });

    checkDescriptor({
      status: 'open-empty',
      triggerMatch,
      triggerKey: '6:/',
      contextKey: initialState.contextKey,
      view: {
        scope: null,
        title: null,
        hasSelectable: false,
        // @ts-expect-error open-empty cannot contain selectable items
        items: [selectableItem],
        selectableEntries: [],
        topMatchTier: null,
      },
    });

    // @ts-expect-error hasSelectable: true requires at least one selectable entry
    checkView({
      scope: null,
      title: null,
      hasSelectable: true,
      items: [selectableItem],
      selectableEntries: [],
      topMatchTier: 0,
    });

    const disabledOnlyView = buildSlashHubViewResult({ scope: 'role', title: 'Role' }, [
      disabledItem,
    ]);
    expect(disabledOnlyView.hasSelectable).toBe(false);
    expect(disabledOnlyView.topMatchTier).toBeNull();
  });

  it('strips slash trigger spans without leaving stray spaces', () => {
    expect(stripSlashTriggerSpan('fix this /mod', 9, 13)).toEqual({
      nextValue: 'fix this',
      nextCaret: 8,
    });
    expect(stripSlashTriggerSpan('fix /mod now', 4, 8)).toEqual({
      nextValue: 'fix now',
      nextCaret: 3,
    });
    expect(stripSlashTriggerSpan('/model opus', 0, 11)).toEqual({
      nextValue: '',
      nextCaret: 0,
    });
  });

  it('blocks global / across IME, modifiers, prevented events, preview focus, inputs, editors, and open modals', () => {
    expect(
      shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/' }), document)
    ).toBe(true);

    for (const ev of [
      new KeyboardEvent('keydown', { key: '/', metaKey: true }),
      new KeyboardEvent('keydown', { key: '/', ctrlKey: true }),
      new KeyboardEvent('keydown', { key: '/', altKey: true }),
      new KeyboardEvent('keydown', { key: '/', isComposing: true }),
    ]) {
      expect(shouldTriggerGlobalSlashComposer(ev, document)).toBe(false);
    }

    const prevented = new KeyboardEvent('keydown', { key: '/', cancelable: true });
    prevented.preventDefault();
    expect(shouldTriggerGlobalSlashComposer(prevented, document)).toBe(false);

    enterPreviewFocus('test-preview', { source: 'managed-iframe', onExit: () => {} });
    try {
      expect(
        shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/' }), document)
      ).toBe(false);
    } finally {
      leavePreviewFocus('test-preview');
    }

    const host = document.createElement('div');
    host.innerHTML = `
      <input id="t-input" />
      <div id="t-edit" contenteditable="true" tabindex="0"></div>
      <div class="monaco-editor"><div id="t-monaco" tabindex="0"></div></div>
      <div data-today-node=""><div id="t-today" tabindex="0"></div></div>
    `;
    document.body.appendChild(host);
    try {
      for (const id of ['t-input', 't-edit', 't-monaco', 't-today']) {
        const el = host.querySelector<HTMLElement>(`#${id}`)!;
        el.focus();
        expect(
          shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/' }), document)
        ).toBe(false);
      }
      (document.activeElement as HTMLElement | null)?.blur?.();

      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('data-open', '');
      host.appendChild(modal);
      expect(
        shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/' }), document)
      ).toBe(false);
    } finally {
      host.remove();
    }
  });
});

describe('slash-hub usage decay', () => {
  it('folds repeat picks into one decaying score, so a stale habit yields to a fresh pick and fades out', () => {
    const week = SLASH_HUB_USAGE_HALF_LIFE_MS;
    let records = addSlashHubUsage({}, 'val:model:opus', 0);
    records = addSlashHubUsage(records, 'model:opus', 0);
    records = addSlashHubUsage(records, 'model:opus', 0);
    expect(records).toEqual({ 'model:opus': { score: 3, at: 0 } });

    records = addSlashHubUsage(records, 'prompt:release', 2 * week);
    expect(Object.fromEntries(computeSlashHubUsageScores(records, 2 * week))).toEqual({
      'model:opus': 0.75,
      'prompt:release': 1,
    });

    // 3 × 2^-9 ≈ 0.006 and 1 × 2^-7 ≈ 0.008: both below the ranking floor.
    expect(computeSlashHubUsageScores(records, 9 * week).size).toBe(0);
    expect(addSlashHubUsage(records, 'share:team', 9 * week)).toEqual({
      'share:team': { score: 1, at: 9 * week },
    });
  });
});

describe('slash-hub-items view & gating rules', () => {
  it('enforces surface root ordering, bottom-sorts disabled Roles, and hides ACP commands when body text is present', () => {
    const roleSame = makeRole('role-1', 'Reviewer', machineA, true);
    const roleCross = makeRole('role-2', 'Cloud Builder', machineB, false);
    const model = {
      currentId: 'm1',
      currentLabel: 'Model 1',
      options: [{ value: 'm1', label: 'Model 1' }],
      onSelect: vi.fn(),
    };

    const newChat: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      model,
      roles: {
        activeRoleId: null,
        activeRoleName: null,
        items: [roleCross, roleSame],
        onSelectRole: vi.fn(),
      },
    };
    const newChatIds = resolveView(newChat, '').items.map((i) => i.id);
    expect(newChatIds[0]).toBe('cat:role');

    const session: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      model,
      roles: {
        activeRoleId: null,
        activeRoleName: null,
        items: [roleCross, roleSame],
        onSelectRole: vi.fn(),
      },
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        onSettle: vi.fn(),
        onRename: vi.fn(),
      },
    };
    const sessionIds = resolveView(session, '').items.map((i) => i.id);
    expect(sessionIds[0]).toBe('cat:model');
    expect(sessionIds).toContain('cat:session-actions');
    expect(sessionIds).not.toContain('action:session-settle');
    expect(sessionIds.indexOf('cat:role')).toBeGreaterThan(
      sessionIds.indexOf('cat:session-actions')
    );

    const roleScopeItems = resolveView(session, '', { scope: 'role' }).items;
    expect(roleScopeItems.map((i) => ({ id: i.id, disabled: Boolean(i.disabled) }))).toEqual([
      { id: `role:role-1:${machineA}`, disabled: false },
      { id: `role:role-2:${machineB}`, disabled: true },
    ]);

    const commands = [{ name: 'compact', description: 'Compact' }];
    expect(
      resolveView(session, '', { hasBodyText: false, availableCommands: commands }).items.some(
        (i) => i.id === 'cat:commands'
      )
    ).toBe(true);
    expect(
      resolveView(session, '', { hasBodyText: true, availableCommands: commands }).items.some(
        (i) => i.id === 'cat:commands'
      )
    ).toBe(false);
    expect(
      resolveView(session, 'compact', {
        hasBodyText: true,
        availableCommands: commands,
      }).items.some((i) => i.id === 'command:compact')
    ).toBe(false);
  });

  it('gates active vs archived session actions, evaluates live snooze expiry, and supports English/Chinese/Pinyin root search', () => {
    let liveStatus: StatusViewTier = 'later';
    const session: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => liveStatus,
        onSettle: vi.fn(),
        onMoveToFocus: vi.fn(),
        snooze: { onSnooze: vi.fn(), onOpenCustom: vi.fn() },
        parent: { onOpenPicker: vi.fn() },
        aiRename: { status: 'unavailable', reason: 'Machine is offline.' },
        autoDelivery: { status: 'disabled', enabled: false, reason: 'No open PR.' },
        copy: {
          onCopyMarkdown: vi.fn(),
          path: { status: 'unavailable', reason: 'Workspace path unavailable' },
        },
        share: { image: { status: 'available', onRun: vi.fn() } },
      },
    };

    expect(resolveView(session, '', { scope: 'snooze' }).items[0]?.id).toBe('snooze:cancel');
    expect(
      resolveView(session, '', { scope: 'session-actions' }).items.some(
        (i) => i.id === 'action:session-focus'
      )
    ).toBe(true);

    liveStatus = 'focus';
    expect(
      resolveView(session, '', { scope: 'snooze' }).items.some((i) => i.id === 'snooze:cancel')
    ).toBe(false);
    expect(
      resolveView(session, '', { scope: 'session-actions' }).items.some(
        (i) => i.id === 'action:session-focus'
      )
    ).toBe(false);

    expect(
      resolveView(session, 'detach').items.some((i) => i.id === 'action:session-detach-parent')
    ).toBe(false);
    expect(
      resolveView(session, 'ai-rename').items.find((i) => i.id === 'action:session-ai-rename')
    ).toMatchObject({
      disabled: true,
      description: 'Machine is offline.',
    });
    expect(
      resolveView(session, 'auto-delivery').items.find(
        (i) => i.id === 'action:session-auto-delivery'
      )
    ).toMatchObject({
      disabled: true,
      description: 'No open PR.',
    });

    expect(resolveView(session, 'settle').items.some((i) => i.id === 'action:session-settle')).toBe(
      true
    );
    expect(resolveView(session, '稍后').items.some((i) => i.id === 'cat:session-snooze')).toBe(
      true
    );
    expect(resolveView(session, 'fuzhilujing').items.some((i) => i.id === 'copy:path')).toBe(true);
    expect(resolveView(session, 'jietu').items.some((i) => i.id === 'share:image')).toBe(true);

    const archived: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      sessionActions: {
        isArchived: true,
        onCopyMarkdown: vi.fn(),
        onUnarchive: vi.fn(),
        onDelete: vi.fn(),
      },
    };
    expect(resolveView(archived, '', { scope: 'session-actions' }).items.map((i) => i.id)).toEqual([
      'action:session-copy-markdown',
      'action:session-unarchive',
      'action:session-delete',
    ]);
  });

  it('delegates cloud Shut down to sleep, enforces admin sleep gate, and surfaces shutdown at root', () => {
    const onWake = vi.fn();
    const onSleep = vi.fn();
    const awakeAdminItems = buildCloudMachinePowerItems(
      {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake,
        onSleep,
      },
      testI18n.t
    );
    const stopItem = awakeAdminItems.find((i) => i.id === 'cloud:stop');
    expect(stopItem?.disabled).toBeFalsy();
    if (stopItem && stopItem.kind === 'action' && !stopItem.disabled) {
      stopItem.onExecute();
    }
    expect(onSleep).toHaveBeenCalledTimes(1);

    const nonAdminItems = buildCloudMachinePowerItems(
      {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: false,
        onWake,
      },
      testI18n.t
    );
    expect(nonAdminItems.find((i) => i.id === 'cloud:sleep')?.disabled).toBe(true);
    expect(nonAdminItems.find((i) => i.id === 'cloud:stop')?.disabled).toBe(true);

    const controller: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake,
        onSleep,
      },
    };
    expect(resolveView(controller, 'shutdown').items.some((i) => i.id === 'cloud:stop')).toBe(true);

    const withConflictingCommands: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake,
        onSleep,
      },
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'settled',
        onMoveToFocus: vi.fn(),
        snooze: { onSnooze: vi.fn() },
      },
    };
    const statusResults = resolveView(withConflictingCommands, 'status', {
      availableCommands: [{ name: 'status', description: 'Show Codex status' }],
    }).items;
    expect(statusResults[0]?.id).toBe('command:status');
    expect(statusResults.some((i) => i.id === 'cat:session-status')).toBe(true);

    const sleepResults = resolveView(withConflictingCommands, 'sleep', {
      availableCommands: [{ name: 'sleep', description: 'Agent sleep command' }],
    }).items;
    expect(sleepResults[0]?.id).toBe('command:sleep');
    expect(sleepResults.some((i) => i.id === 'cloud:sleep')).toBe(true);
  });

  it('fuzzy-matches projects, models, branches, agents, machines, roles, keywords, prompts, and commands at root and sub-scopes without matching synthetic scope labels', () => {
    const roleArchitect: SlashHubRoleItem = {
      ...makeRole('role-arch', 'System Architect', machineA, true),
      modelLabel: 'Claude Opus 4.6',
      machineName: 'MacBook Pro',
    };
    const promptShortcutSource = {
      enabled: true,
      status: 'ready' as const,
      getCandidates: (term: string) => {
        const all = [
          {
            value: 'prompt-shortcut:release-notes',
            label: 'release-notes',
            insertText: '/release-notes',
            kind: 'prompt_shortcut' as const,
            icon: 'prompt_shortcut' as const,
            title: '/release-notes',
            hint: 'Draft changelog',
          },
        ];
        if (!term) return all;
        return term.toLowerCase().includes('rn') ? all : [];
      },
    };
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      roles: {
        activeRoleId: null,
        activeRoleName: null,
        items: [roleArchitect],
        onSelectRole: vi.fn(),
      },
      agent: {
        currentConfig: null,
        options: [
          {
            config: {
              id: 'ag-claude' as AgentConfigId,
              name: 'Claude Code',
              machineId: machineA,
              agentType: 'claude',
              cliType: 'builtin',
              description: undefined,
              env: {},
            },
            selected: true,
            quotaSummary: null,
          },
          {
            config: {
              id: 'ag-codex' as AgentConfigId,
              name: 'Codex CLI',
              machineId: machineA,
              agentType: 'codex',
              cliType: 'builtin',
              description: undefined,
              env: {},
            },
            selected: false,
            quotaSummary: null,
          },
        ],
        onSelect: vi.fn(),
      },
      machines: {
        options: [
          { id: machineA, name: 'Studio-Mac-Mini', isLocal: true, online: true, selected: true },
          { id: machineB, name: 'Linux-Build-Box', isLocal: false, online: true, selected: false },
        ],
        onSelect: vi.fn(),
      },
      model: {
        currentId: 'claude-sonnet-4-5',
        currentLabel: 'Claude Sonnet 4.5',
        options: [
          { value: 'claude-opus-4-6', label: 'Claude Opus 4.6', description: 'Deep reasoning' },
          {
            value: 'claude-sonnet-4-5',
            label: 'Claude Sonnet 4.5',
            description: 'Everyday coding',
          },
        ],
        onSelect: vi.fn(),
      },
      project: {
        currentLabel: null,
        options: [
          { id: 'scattered', label: 'alxoxrxoxlxoxrxo', kind: 'github', selected: false },
          {
            id: 'loro',
            label: 'loro-dev/loro',
            kind: 'github',
            detail: 'loro-dev/loro',
            selected: false,
          },
          {
            id: 'local-loro',
            label: 'local-workspace',
            kind: 'local',
            detail: '/Users/dev/loro-dev/loro',
            selected: false,
          },
          {
            id: 'acme',
            label: 'acme/web-app',
            kind: 'github',
            detail: 'acme/web-app',
            selected: false,
          },
        ],
        onSelect: vi.fn(),
      },
      branch: {
        currentLabel: 'main',
        options: [
          { name: 'main', selected: true },
          { name: 'feat/slash-fuzzy-search', selected: false },
        ],
        onSelect: vi.fn(),
      },
    };
    const commands = [{ name: 'compact', description: 'Compact context' }];

    const rootLoro = resolveView(controller, 'loroloro', { availableCommands: commands });
    expect(rootLoro.items.map((item) => item.id)).toEqual([
      'val:project:loro',
      'val:project:local-loro',
      'val:project:scattered',
    ]);
    expect(rootLoro.hasSelectable).toBe(true);
    if (rootLoro.hasSelectable) {
      expect(rootLoro.selectableEntries[0].item.id).toBe('val:project:loro');
    }

    const subProjectLoro = resolveView(controller, 'loroloro', { scope: 'project' });
    expect(subProjectLoro.items.map((item) => item.id)).toEqual([
      'project:loro',
      'project:local-loro',
      'project:scattered',
    ]);

    expect(resolveView(controller, 'op46').items.map((item) => item.id)).toContain(
      'val:model:claude-opus-4-6'
    );
    expect(resolveView(controller, 'op46').items.map((item) => item.id)).toContain(
      `role:role-arch:${machineA}`
    );
    expect(resolveView(controller, 'fsfs').items.map((item) => item.id)).toContain(
      'val:branch:feat/slash-fuzzy-search'
    );
    expect(resolveView(controller, 'cldc').items.map((item) => item.id)).toContain(
      `val:agent:ag-claude:${machineA}`
    );
    expect(resolveView(controller, 'lbbx').items.map((item) => item.id)).toContain(
      `val:machine:${machineB}`
    );
    expect(resolveView(controller, 'syar').items.map((item) => item.id)).toContain(
      `role:role-arch:${machineA}`
    );
    expect(
      resolveView(controller, 'cmpt', { availableCommands: commands }).items.map((item) => item.id)
    ).toContain('command:compact');
    expect(
      resolveView(controller, 'rn', { promptShortcutSource }).items.map((item) => item.id)
    ).toContain('prompt:prompt-shortcut:release-notes');

    const proIds = resolveView(controller, 'pro').items.map((item) => item.id);
    expect(proIds).toContain('cat:project');
    expect(proIds).not.toContain('val:project:loro');
    expect(proIds).not.toContain('val:project:acme');

    const modIds = resolveView(controller, 'mod').items.map((item) => item.id);
    expect(modIds).toContain('cat:model');
    expect(modIds).not.toContain('val:model:claude-opus-4-6');
    expect(modIds).not.toContain('val:model:claude-sonnet-4-5');
  });
});

describe('DesktopSlashCommandHub keyboard & shortcut integration', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function Harness({
    initialValue,
    controller,
    availableCommands,
    committedMentionRanges,
    testId = 'hub-input',
    onInputElement,
    onInsertAgentRoleMention,
    promptShortcutSource,
    onInsertPreparedPrompt,
    onSend,
    onOpenChange,
  }: {
    initialValue: string;
    controller: SlashHubController;
    availableCommands?: Array<{ name: string; description?: string }>;
    committedMentionRanges?: ReadonlyArray<{ start: number; end: number }>;
    testId?: string;
    onInputElement?: (el: HTMLTextAreaElement | null) => void;
    onInsertAgentRoleMention?: (item: SlashHubRoleItem, start: number, end: number) => boolean;
    promptShortcutSource?: import('../src/components/mentions/mention-registry').MentionCategorySources['promptShortcut'];
    onInsertPreparedPrompt?: (
      prepared: import('../src/ui/mention/index').PreparedMention,
      start: number,
      end: number
    ) => boolean;
    onSend?: (value: string) => void;
    onOpenChange?: (open: boolean) => void;
  }) {
    const [value, setValue] = useState(initialValue);
    const [el, setEl] = useState<HTMLTextAreaElement | null>(null);
    const [refObj] = useState(() => ({
      current: null as
        | null
        | import('../src/components/mentions/desktop-slash-command-hub').DesktopSlashCommandHubHandle,
    }));

    return (
      <div data-mention-frame="">
        <textarea
          ref={(node) => {
            setEl(node);
            onInputElement?.(node);
          }}
          data-testid={testId}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (refObj.current?.handleKeyDown(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSend?.(value);
            }
          }}
        />
        <DesktopSlashCommandHub
          ref={refObj}
          controller={controller}
          promptValue={value}
          onPromptChange={setValue}
          promptElement={el}
          availableCommands={availableCommands}
          committedMentionRanges={committedMentionRanges}
          onInsertAgentRoleMention={onInsertAgentRoleMention}
          promptShortcutSource={promptShortcutSource}
          onInsertPreparedPrompt={onInsertPreparedPrompt}
          onOpenChange={onOpenChange}
        />
      </div>
    );
  }

  const getHub = () => document.body.querySelector('[data-testid="desktop-slash-command-hub"]');
  const getInput = () => container.querySelector<HTMLTextAreaElement>('[data-testid="hub-input"]')!;
  const dispatchKey = async (
    key: string,
    mods: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}
  ) => {
    await act(async () => {
      getInput().dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })
      );
    });
  };

  it('routes global / strictly to the host-selected active composer and never lets a mounted side composer or other document hijack it', async () => {
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
    };

    function Host({ enabled }: { enabled: boolean }) {
      const [primaryEl, setPrimaryEl] = useState<HTMLTextAreaElement | null>(null);
      useCommand(
        {
          id: 'session.openSlashHub',
          title: 'Open Slash Command Hub',
          category: 'Editor',
          keybindings: getCommandKeybindings('session.openSlashHub'),
          when: () => canOpenDesktopSlashHubForElement(primaryEl),
          run: () => {
            openDesktopSlashHubForElement(primaryEl);
          },
        },
        enabled
      );
      return (
        <>
          <CommandShortcutHost />
          <input data-testid="other-input" />
          <Harness
            initialValue=""
            controller={controller}
            testId="hub-input"
            onInputElement={setPrimaryEl}
          />
          <Harness initialValue="side" controller={controller} testId="side-input" />
        </>
      );
    }

    await act(async () => {
      root.render(withTestI18n(createElement(Host, { enabled: false }), testI18n));
    });
    const disabledEv = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(disabledEv);
    });
    expect(disabledEv.defaultPrevented).toBe(false);
    expect(getHub()).toBeNull();

    await act(async () => {
      root.render(withTestI18n(createElement(Host, { enabled: true }), testI18n));
    });
    const other = container.querySelector<HTMLInputElement>('[data-testid="other-input"]')!;
    const side = container.querySelector<HTMLTextAreaElement>('[data-testid="side-input"]')!;
    other.focus();
    const blockedEv = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    await act(async () => {
      other.dispatchEvent(blockedEv);
    });
    expect(blockedEv.defaultPrevented).toBe(false);
    expect(getHub()).toBeNull();

    other.blur();
    const openEv = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(openEv);
    });
    expect(openEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(getInput());
    expect(getInput().value).toBe('/');
    expect(side.value).toBe('side');
    expect(getHub()).not.toBeNull();

    const foreignDoc = document.implementation.createHTMLDocument('detached');
    const foreignTextarea = foreignDoc.createElement('textarea');
    foreignDoc.body.appendChild(foreignTextarea);
    expect(canOpenDesktopSlashHubForElement(foreignTextarea)).toBe(false);
  });

  it('keeps hub closed after picking an ACP command whose name matches a local scope (/status)', async () => {
    const onMoveToFocus = vi.fn();
    const controller: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'settled',
        onMoveToFocus,
        snooze: { onSnooze: vi.fn() },
      },
    };
    const availableCommands = [{ name: 'status', description: 'Show Codex status' }];

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            initialValue: '/status',
            controller,
            availableCommands,
          }),
          testI18n
        )
      );
    });
    await dispatchKey('Enter');
    expect(getInput().value).toBe('/status ');
    expect(getHub()).toBeNull();

    await dispatchKey('Enter');
    expect(onMoveToFocus).not.toHaveBeenCalled();
    expect(getInput().value).toBe('/status ');

    const onFork = vi.fn();
    const onSleep = vi.fn();
    const restoredController: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake: vi.fn(),
        onSleep,
      },
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        fork: {
          isForking: false,
          options: [{ id: 'shared', label: 'Current branch' }],
          onFork,
        },
      },
    };
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'restored-fork',
            initialValue: '/fork ',
            controller: restoredController,
            availableCommands: [],
            committedMentionRanges: [{ start: 0, end: 5 }],
          }),
          testI18n
        )
      );
    });
    expect(getHub()).toBeNull();
    await dispatchKey('Enter');
    expect(onFork).not.toHaveBeenCalled();
    expect(getInput().value).toBe('/fork ');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'restored-sleep',
            initialValue: '/sleep',
            controller: restoredController,
            availableCommands: [],
            committedMentionRanges: [{ start: 0, end: 6 }],
          }),
          testI18n
        )
      );
    });
    expect(getHub()).toBeNull();
    await dispatchKey('Enter');
    expect(onSleep).not.toHaveBeenCalled();
    expect(getInput().value).toBe('/sleep');
  });

  it('supports Tab safe nav, ⇧Enter chaining, ⌘/ + Esc strip vs typed Esc preserve, and ⌘Z undo invalidation on edit', async () => {
    const onSelectModel = vi.fn();
    const restoreUndo = vi.fn();
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      model: {
        currentId: 'm1',
        currentLabel: 'M1',
        options: [
          { value: 'm1', label: 'M1' },
          { value: 'm2', label: 'M2' },
        ],
        onSelect: onSelectModel,
      },
      captureUndoSnapshot: () => restoreUndo,
    };

    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '', controller }), testI18n));
    });
    await dispatchKey('/', { metaKey: true });
    expect(getInput().value).toBe('/');
    await dispatchKey('Escape');
    expect(getInput().value).toBe('');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'chain', initialValue: '/model ', controller }),
          testI18n
        )
      );
    });
    await dispatchKey('ArrowDown');
    await dispatchKey('Tab');
    expect(onSelectModel).not.toHaveBeenCalled();

    await dispatchKey('Enter', { shiftKey: true });
    expect(onSelectModel).toHaveBeenCalledWith('m2');
    expect(getInput().value).toBe('/');

    await dispatchKey('Escape');
    expect(getInput().value).toBe('/');
    expect(getHub()).toBeNull();

    await dispatchKey('z', { metaKey: true });
    expect(restoreUndo).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'undo-invalidate', initialValue: '/model ', controller }),
          testI18n
        )
      );
    });
    await dispatchKey('Enter');
    expect(restoreUndo).toHaveBeenCalledTimes(1);
    const input = getInput();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'typed after config');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await dispatchKey('z', { metaKey: true });
    expect(restoreUndo).toHaveBeenCalledTimes(1);
  });

  it('supports ⌥Enter Role @mention, MCP multi-select, inline fork onPrepare, and 3-level scope back stack', async () => {
    const onSelectRole = vi.fn();
    const onInsertMention = vi.fn(() => true);
    const onSelectedIdsChange = vi.fn();
    const onPrepareFork = vi.fn();

    const controller: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      roles: {
        activeRoleId: null,
        activeRoleName: null,
        items: [makeRole('r1', 'Reviewer', machineA, true)],
        onSelectRole,
      },
      mcp: {
        servers: [
          {
            id: 's1' as McpServerId,
            name: 'Linear',
            transport: 'http',
            connection: { transport: 'http', url: 'https://linear.app' },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        selectedIds: [],
        onSelectedIdsChange,
      },
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        onSettle: vi.fn(),
        snooze: { onSnooze: vi.fn() },
        fork: {
          isForking: false,
          options: [{ id: 'shared', label: 'Current branch' }],
          onPrepare: onPrepareFork,
          onFork: vi.fn(),
        },
      },
    };

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            initialValue: '/role ',
            controller,
            onInsertAgentRoleMention: onInsertMention,
          }),
          testI18n
        )
      );
    });
    await dispatchKey('Enter', { altKey: true });
    expect(onInsertMention).toHaveBeenCalledTimes(1);
    expect(onSelectRole).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'mcp', initialValue: '/mcp ', controller }),
          testI18n
        )
      );
    });
    await dispatchKey('Enter');
    expect(onSelectedIdsChange).toHaveBeenCalledWith(['s1']);
    expect(getInput().value).toBe('/mcp ');
    await dispatchKey('Enter', { metaKey: true });
    expect(getInput().value).toBe('');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'fork', initialValue: '/fork ', controller }),
          testI18n
        )
      );
    });
    expect(onPrepareFork).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'stack',
            initialValue: '/session-actions ',
            controller,
          }),
          testI18n
        )
      );
    });
    const statusRow = Array.from(getHub()!.querySelectorAll('[data-slash-item-id]')).find(
      (el) => el.getAttribute('data-slash-item-id') === 'cat:session-status'
    ) as HTMLElement;
    await act(async () => {
      statusRow.click();
    });
    expect(getInput().value).toBe('/status ');

    const snoozeRow = Array.from(getHub()!.querySelectorAll('[data-slash-item-id]')).find(
      (el) => el.getAttribute('data-slash-item-id') === 'status:snooze'
    ) as HTMLElement;
    await act(async () => {
      snoozeRow.click();
    });
    expect(getInput().value).toBe('/snooze ');

    await dispatchKey('Backspace');
    expect(getInput().value).toBe('/status ');
    await dispatchKey('Backspace');
    expect(getInput().value).toBe('/session-actions ');
  });

  it('inserts a prepared Prompt with its Agent Role range instead of the bare @token text', async () => {
    const prepared = {
      text: 'Ask @Reviewer to check this',
      mentions: [{ start: 4, end: 13, kind: 'agent_role', value: 'role_reviewer' }],
    };
    const inserted: Array<{ prepared: typeof prepared; start: number; end: number }> = [];
    const promptShortcutSource = {
      enabled: true,
      status: 'ready' as const,
      getCandidates: () => [
        {
          value: 'prompt-shortcut:review',
          label: 'review',
          insertText: '/review',
          kind: 'prompt_shortcut' as const,
          icon: 'prompt_shortcut' as const,
          title: '/review',
          onPrepare: async () => prepared,
        },
      ],
    };
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
    };

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            initialValue: '/review',
            controller,
            promptShortcutSource,
            onInsertPreparedPrompt: (next, start, end) => {
              inserted.push({ prepared: next as typeof prepared, start, end });
              return true;
            },
          }),
          testI18n
        )
      );
    });
    const first = getHub()!.querySelector('[data-slash-index="0"]');
    expect(first?.getAttribute('data-slash-item-id')).toBe('prompt:prompt-shortcut:review');
    await dispatchKey('Enter');
    await act(async () => {});

    expect(inserted).toEqual([{ prepared, start: 0, end: '/review'.length }]);
    // The composer owns the write: the hub must not also paint the plain text.
    expect(getInput().value).toBe('/review');
  });

  it('fuzzy-matches, highlights full org/repo labels, and always selects on Enter including mid-sentence without sending', async () => {
    const onSelectProject = vi.fn();
    const onSend = vi.fn();
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      project: {
        currentLabel: null,
        options: [
          { id: 'other', label: 'alxoxrxoxlxoxrxo', kind: 'github', selected: false },
          {
            id: 'loro',
            label: 'loro-dev/loro',
            kind: 'github',
            detail: 'loro-dev/loro',
            selected: false,
          },
        ],
        onSelect: onSelectProject,
      },
    };

    const readMatchedChars = (itemId: string) =>
      Array.from(
        getHub()!.querySelectorAll(`[data-slash-item-id="${itemId}"] [data-slash-match="hit"]`)
      )
        .map((node) => node.textContent)
        .join('');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'root-fuzzy',
            initialValue: '/loroloro',
            controller,
            onSend,
          }),
          testI18n
        )
      );
    });
    const rootFirst = getHub()!.querySelector('[data-slash-index="0"]');
    expect(rootFirst?.getAttribute('data-slash-item-id')).toBe('val:project:loro');
    expect(rootFirst?.hasAttribute('data-highlighted')).toBe(true);
    expect(readMatchedChars('val:project:loro')).toBe('loroloro');

    await dispatchKey('Enter');
    expect(onSelectProject).toHaveBeenCalledWith('loro');
    expect(onSend).not.toHaveBeenCalled();
    expect(getInput().value).toBe('');

    onSelectProject.mockClear();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'subscope-full-path',
            initialValue: '/project loro-dev/loro',
            controller,
            onSend,
          }),
          testI18n
        )
      );
    });
    expect(readMatchedChars('project:loro')).toBe('loro-dev/loro');

    await dispatchKey('Enter');
    expect(onSelectProject).toHaveBeenCalledWith('loro');
    expect(onSend).not.toHaveBeenCalled();

    // Weak mid-sentence fuzzy matches (tier > 2) stay closed so Enter sends normal text/paths.
    onSelectProject.mockClear();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'mid-sentence-weak-fuzzy',
            initialValue: 'check /loroloro',
            controller,
            onSend,
          }),
          testI18n
        )
      );
    });
    expect(getHub()).toBeNull();
    await dispatchKey('Enter');
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith('check /loroloro');

    // Strong mid-sentence matches (tier <= 2) open with first selectable highlighted and execute on Enter.
    onSend.mockClear();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'mid-sentence-strong',
            initialValue: 'check /pro',
            controller,
            onSend,
          }),
          testI18n
        )
      );
    });
    const midFirst = getHub()!.querySelector('[data-slash-index="0"]');
    expect(midFirst?.getAttribute('data-slash-item-id')).toBe('cat:project');
    expect(midFirst?.hasAttribute('data-highlighted')).toBe(true);
    await dispatchKey('Enter');
    expect(onSend).not.toHaveBeenCalled();
    expect(getInput().value).toBe('check /project ');

    // Escape explicitly dismisses an open mid-sentence menu so Enter can then send the message.
    onSend.mockClear();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'mid-sentence-escape-then-send',
            initialValue: 'check /pro',
            controller,
            onSend,
          }),
          testI18n
        )
      );
    });
    expect(getHub()).not.toBeNull();
    await dispatchKey('Escape');
    expect(getHub()).toBeNull();
    expect(getInput().value).toBe('check /pro');
    await dispatchKey('Enter');
    expect(onSend).toHaveBeenCalledWith('check /pro');
  });

  it('never leaves an open hub unhighlighted, keeps Enter safe in open scopes, and lets prose/paths send normally', async () => {
    const onSelectModel = vi.fn();
    const onSelectPermission = vi.fn();
    const onSettle = vi.fn();
    const onSend = vi.fn();
    const makeController = (
      modelOptions: Array<{ value: string; label: string }>
    ): SlashHubSessionController => ({
      surface: 'session',
      currentMachineId: machineA,
      agent: {
        currentConfig: {
          id: 'ag-1' as AgentConfigId,
          name: 'Claude',
          machineId: machineA,
          agentType: 'claude',
          cliType: 'builtin',
          description: undefined,
          env: {},
        },
        locked: true,
        options: [],
        onSelect: vi.fn(),
      },
      model: {
        currentId: modelOptions[0]?.value ?? null,
        currentLabel: modelOptions[0]?.label ?? null,
        options: modelOptions,
        onSelect: onSelectModel,
      },
      permission: {
        currentValue: 'default',
        currentLabel: 'Default',
        options: [
          { value: 'default', label: 'Default' },
          { value: 'bypassPermissions', label: 'Bypass Permissions' },
        ],
        onSelect: onSelectPermission,
      },
      roles: {
        activeRoleId: null,
        activeRoleName: null,
        items: [
          makeRole('role-cross', 'Cloud Only', machineB, false),
          makeRole('role-tmp', 'Team Map Planner', machineB, false),
        ],
        onSelectRole: vi.fn(),
      },
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        onSettle,
        openIn: { fileManager: { label: 'Finder', onOpen: vi.fn() } },
      },
    });

    // 1. Shrinking list while a later item is highlighted synchronously snaps highlight back to index 0.
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'shrink',
            initialValue: '/model ',
            controller: makeController([
              { value: 'm1', label: 'Model 1' },
              { value: 'm2', label: 'Model 2' },
              { value: 'm3', label: 'Model 3' },
            ]),
            onSend,
          }),
          testI18n
        )
      );
    });
    await dispatchKey('ArrowDown');
    await dispatchKey('ArrowDown');
    expect(
      getHub()!.querySelector('[data-slash-index="2"]')?.hasAttribute('data-highlighted')
    ).toBe(true);

    // Controller shrinks options from 3 to 1 without changing query/scope: index 0 is immediately highlighted.
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'shrink',
            initialValue: '/model ',
            controller: makeController([{ value: 'm1', label: 'Model 1' }]),
            onSend,
          }),
          testI18n
        )
      );
    });
    expect(
      getHub()!.querySelector('[data-slash-index="0"]')?.hasAttribute('data-highlighted')
    ).toBe(true);
    await dispatchKey('Enter', { metaKey: true });
    expect(onSelectModel).toHaveBeenCalledWith('m1');
    expect(onSend).not.toHaveBeenCalled();

    // 2. Explicitly entered sub-scope with zero matches stays open, swallows Enter, and Escape preserves text.
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'explicit-empty-subscope',
            initialValue: '/',
            controller: makeController([{ value: 'm1', label: 'Model 1' }]),
            onSend,
          }),
          testI18n
        )
      );
    });
    await dispatchKey('Enter');
    expect(getInput().value).toBe('/model ');
    await act(async () => {
      const input = getInput();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, '/model zzz');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(getHub()).not.toBeNull();
    await dispatchKey('Enter');
    expect(onSend).not.toHaveBeenCalled();
    expect(getInput().value).toBe('/model zzz');
    await dispatchKey('Escape');
    expect(getHub()).toBeNull();
    expect(getInput().value).toBe('/model zzz');

    // 3. Disabled-only sub-scope (/role with only cross-machine roles) swallows Enter & modified Enter.
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'disabled-subscope',
            initialValue: '/role ',
            controller: makeController([{ value: 'm1', label: 'Model 1' }]),
            onSend,
          }),
          testI18n
        )
      );
    });
    expect(getHub()).not.toBeNull();
    await dispatchKey('Enter');
    await dispatchKey('Enter', { altKey: true });
    await dispatchKey('Enter', { metaKey: true });
    expect(onSend).not.toHaveBeenCalled();

    // 4. Inline scope words followed by ordinary sentences close and send normally without deleting text.
    for (const message of ['/open the file and fix the crash', '/status why is CI failing']) {
      onSend.mockClear();
      await act(async () => {
        root.render(
          withTestI18n(
            createElement(Harness, {
              key: `inline-sentence-${message}`,
              initialValue: message,
              controller: makeController([{ value: 'm1', label: 'Model 1' }]),
              onSend,
            }),
            testI18n
          )
        );
      });
      expect(getHub()).toBeNull();
      await dispatchKey('Enter');
      expect(onSend).toHaveBeenCalledWith(message);
      expect(getInput().value).toBe(message);
    }

    // 5. Ordinary mid-sentence paths never open weak fuzzy or disabled-only matches on Enter.
    for (const message of [
      'call /api',
      'run /test',
      'edit /etc',
      'go to /opt',
      'fix the script in /tmp',
    ]) {
      onSend.mockClear();
      onSelectPermission.mockClear();
      onSettle.mockClear();
      await act(async () => {
        root.render(
          withTestI18n(
            createElement(Harness, {
              key: `mid-path-${message}`,
              initialValue: message,
              controller: makeController([{ value: 'm1', label: 'Model 1' }]),
              onSend,
            }),
            testI18n
          )
        );
      });
      expect(getHub()).toBeNull();
      await dispatchKey('Enter');
      expect(onSelectPermission).not.toHaveBeenCalled();
      expect(onSettle).not.toHaveBeenCalled();
      expect(onSend).toHaveBeenCalledWith(message);
    }
  });

  it('ranks a picked Prompt above unused built-in share actions on the next search, without passing an exact match or an exact agent command', async () => {
    const controller: SlashHubSessionController = {
      surface: 'session',
      currentMachineId: machineA,
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        share: {
          onPublicLink: vi.fn(),
          team: { status: 'available', label: 'Share with team…', onShare: vi.fn() },
        },
      },
    };
    const sharePrompt = {
      value: 'prompt-shortcut:share-public',
      label: 'share-public',
      insertText: '/share-public',
      kind: 'prompt_shortcut' as const,
      icon: 'prompt_shortcut' as const,
      title: '/share-public',
      hint: 'Publish and post the link',
    };
    const promptShortcutSource = {
      enabled: true,
      status: 'ready' as const,
      getCandidates: () => [sharePrompt],
    };
    const promptId = 'prompt:prompt-shortcut:share-public';
    const renderedIds = () =>
      Array.from(getHub()!.querySelectorAll('[data-slash-item-id]')).map((node) =>
        node.getAttribute('data-slash-item-id')
      );
    const open = async (key: string, availableCommands?: Array<{ name: string }>) => {
      await act(async () => {
        root.render(
          withTestI18n(
            createElement(Harness, {
              key,
              initialValue: '/share',
              controller,
              promptShortcutSource,
              availableCommands,
            }),
            testI18n
          )
        );
      });
    };

    await open('before-pick');
    expect(renderedIds()).toEqual([
      'cat:session-share',
      'share:team',
      promptId,
      'share:public-link',
      'cat:session-actions',
    ]);
    await dispatchKey('ArrowDown');
    await dispatchKey('ArrowDown');
    await dispatchKey('Enter');
    expect(getInput().value).toBe('/share-public ');

    // Exact matches keep leading; among prefix matches the picked Prompt now comes first.
    await open('after-prompt-pick');
    expect(renderedIds()).toEqual([
      'cat:session-share',
      promptId,
      'share:team',
      'share:public-link',
      'cat:session-actions',
    ]);
    await dispatchKey('Enter');
    expect(getInput().value).toBe('/share ');

    // A heavily picked local exact match still never passes the agent's exact `/share`.
    await open('exact-command', [{ name: 'share' }]);
    expect(renderedIds().slice(0, 3)).toEqual(['command:share', 'cat:session-share', promptId]);
  });

  it('mirrors open state to data-slash-hub-open and onOpenChange, and dismisses cleanly on external focusout without mutating text', async () => {
    const onOpenChange = vi.fn();
    const controller: SlashHubNewChatController = {
      surface: 'new-chat',
      currentMachineId: machineA,
      model: {
        currentId: 'm1',
        currentLabel: 'Model 1',
        options: [
          { value: 'm1', label: 'Model 1' },
          { value: 'm2', label: 'Model 2' },
        ],
        onSelect: vi.fn(),
      },
    };
    const externalButton = document.createElement('button');
    externalButton.textContent = 'Outside';
    document.body.appendChild(externalButton);
    try {
      await act(async () => {
        root.render(
          withTestI18n(
            createElement(Harness, {
              initialValue: '/model ',
              controller,
              onOpenChange,
            }),
            testI18n
          )
        );
      });

      const input = getInput();
      expect(getHub()).not.toBeNull();
      expect(input.getAttribute('data-slash-hub-open')).toBe('true');
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      input.focus();
      await act(async () => {
        externalButton.focus();
        input.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: externalButton })
        );
        await Promise.resolve();
      });

      expect(getHub()).toBeNull();
      expect(input.getAttribute('data-slash-hub-open')).toBeNull();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);
      // External blur closes the menu without deleting text or stealing focus back.
      expect(input.value).toBe('/model ');
      expect(document.activeElement).toBe(externalButton);
    } finally {
      externalButton.remove();
    }
  });
});

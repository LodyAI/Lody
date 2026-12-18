// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AGENT_ROLE_VERSION,
  getRateLimitEntryKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommandShortcutHost } from '../src/lib/commands/shortcut-host';
import { enterPreviewFocus, leavePreviewFocus } from '../src/lib/commands/preview-focus-capture';
import { DesktopSlashCommandHub } from '../src/components/mentions/desktop-slash-command-hub';
import { resolveSlashHubView } from '../src/components/mentions/slash-hub-items';
import type {
  SlashHubCloudMachinePower,
  SlashHubController,
  SlashHubNewChatController,
  SlashHubRoleItem,
  SlashHubSessionActions,
  SlashHubSessionController,
} from '../src/components/mentions/slash-hub-types';
import type { SlashHubScope } from '../src/lib/slash-hub-trigger';
import {
  detectSlashHubTrigger,
  shouldAutoDismissZeroMatches,
  shouldDefaultHighlightSlashMatch,
  shouldTriggerGlobalSlashComposer,
  stripSlashTriggerSpan,
} from '../src/lib/slash-hub-trigger';
import {
  isWhatsNewUnread,
  markWhatsNewSeen,
  readSeenWhatsNewBatchIds,
  WHATS_NEW_CURRENT_BATCH,
  WHATS_NEW_STORAGE_KEY,
} from '../src/lib/slash-hub-whats-new';
import { resolveAgentQuotaSummary, type MachineRateLimits } from '../src/lib/session-usage';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const machineA = 'machine-a' as MachineId;
const machineB = 'machine-b' as MachineId;

const claudeConfig: AgentConfigMeta = {
  id: 'cfg-claude' as AgentConfigId,
  machineId: machineA,
  name: 'Claude Code',
  cliType: 'builtin',
  agentType: 'claude',
  env: {},
};

const codexConfig: AgentConfigMeta = {
  id: 'cfg-codex' as AgentConfigId,
  machineId: machineA,
  name: 'Codex',
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
};

const sampleRateLimits: MachineRateLimits = {
  [getRateLimitEntryKey('claude', 'claude', claudeConfig.id)]: {
    limitId: 'claude',
    scope: { providerId: 'claude' },
    planName: 'Claude Max',
    windows: [
      { usedPercent: 36, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
      { usedPercent: 22, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
    ],
  },
  [getRateLimitEntryKey('codex', 'codex', codexConfig.id)]: {
    limitId: 'codex',
    scope: { providerId: 'codex' },
    planName: 'ChatGPT Pro',
    windows: [
      { usedPercent: 72, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
      { usedPercent: 86, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
    ],
  },
};

function makeRole(id: string, name: string, machineId: MachineId): AgentRole {
  return {
    v: AGENT_ROLE_VERSION,
    id: id as AgentRoleId,
    ownerUserId: 'user-1',
    visibility: 'private',
    name,
    emoji: '🔍',
    machineId,
    agentConfigId: claudeConfig.id,
    runConfig: { modelId: 'claude-opus-4-6' },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function createSharedControllerFields(surface: 'new-chat' | 'session') {
  const claudeSummary = resolveAgentQuotaSummary({
    rateLimits: sampleRateLimits,
    agentType: 'claude',
    agentConfigId: claudeConfig.id,
  });
  const codexSummary = resolveAgentQuotaSummary({
    rateLimits: sampleRateLimits,
    agentType: 'codex',
    agentConfigId: codexConfig.id,
  });

  const roleSameMachine: SlashHubRoleItem = {
    role: makeRole('role-1', 'Code Reviewer', machineA),
    machineId: machineA,
    machineName: 'MacBook Pro',
    machineResources: { cp: 340, cc: 10, mu: 142, mt: 320, df: 2180, dt: 10000 },
    agentConfig: claudeConfig,
    modelLabel: 'Opus 4.6',
    quotaSummary: claudeSummary,
    selectable: true,
    isCrossMachine: false,
    mentionInsertText: '@code-reviewer',
    mentionValue: 'role-1',
  };
  const roleCrossMachine: SlashHubRoleItem = {
    role: makeRole('role-2', 'Release Ops', machineB),
    machineId: machineB,
    machineName: 'Mac Studio',
    machineResources: { cp: 220, cc: 10, mu: 486, mt: 1280, df: 7600, dt: 20000 },
    agentConfig: codexConfig,
    modelLabel: 'Codex',
    quotaSummary: codexSummary,
    selectable: surface !== 'session',
    isCrossMachine: true,
    unavailableReason: surface === 'session' ? 'Different machine (unavailable)' : undefined,
    mentionInsertText: '@release-ops',
    mentionValue: 'role-2',
  };

  const mcpServers: WorkspaceMcpServerMeta[] = [
    {
      id: 'mcp-1' as McpServerId,
      name: 'GitHub',
      transport: 'http',
      url: 'https://mcp.github.example',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'mcp-2' as McpServerId,
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.linear.example',
      createdAt: 1,
      updatedAt: 1,
    },
  ];

  return {
    currentMachineId: machineA,
    currentMachineName: 'MacBook Pro',
    currentMachineResources: { cp: 340, cc: 10, mu: 142, mt: 320, df: 2180, dt: 10000 },
    agent: {
      currentConfig: claudeConfig,
      options: [
        {
          config: claudeConfig,
          selected: true,
          machineName: 'MacBook Pro',
          machineResources: { cp: 340, cc: 10, mu: 142, mt: 320, df: 2180, dt: 10000 },
          quotaSummary: claudeSummary,
        },
        {
          config: codexConfig,
          selected: false,
          machineName: 'MacBook Pro',
          machineResources: { cp: 340, cc: 10, mu: 142, mt: 320, df: 2180, dt: 10000 },
          quotaSummary: codexSummary,
        },
      ],
      onSelect: vi.fn(),
    },
    model: {
      currentId: 'claude-opus-4-6',
      currentLabel: 'Claude Opus 4.6',
      options: [
        { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
        { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
      onSelect: vi.fn(),
    },
    usage: {
      summary: claudeSummary,
      onRefresh: vi.fn(async () => true),
    },
    roles: {
      activeRoleId: null,
      activeRoleName: null,
      items: [roleSameMachine, roleCrossMachine],
      onSelectRole: vi.fn((item: SlashHubRoleItem) =>
        item.isCrossMachine
          ? { clearedLocalProject: true, machineName: item.machineName }
          : undefined
      ),
    },
    mcp: {
      servers: mcpServers,
      selectedIds: ['mcp-1' as McpServerId],
      onSelectedIdsChange: vi.fn(),
    },
    plan: {
      enabled: false,
      onToggle: vi.fn(),
    },
  };
}

function createNewChatController(
  overrides: Partial<Omit<SlashHubNewChatController, 'surface'>> = {}
): SlashHubNewChatController {
  return {
    surface: 'new-chat',
    ...createSharedControllerFields('new-chat'),
    ...overrides,
  };
}

function createSessionController(
  overrides: Partial<Omit<SlashHubSessionController, 'surface'>> = {}
): SlashHubSessionController {
  return {
    surface: 'session',
    ...createSharedControllerFields('session'),
    ...overrides,
  };
}

describe('slash-hub-trigger pure rules', () => {
  it('triggers at start or after whitespace for / and 、, never inside URLs or paths', () => {
    expect(detectSlashHubTrigger('/', 1)).toMatchObject({
      trigger: '/',
      triggerIndex: 0,
      query: '',
      hasBodyText: false,
      isMidSentence: false,
    });
    expect(detectSlashHubTrigger('、mo', 3)).toMatchObject({
      trigger: '、',
      triggerIndex: 0,
      query: 'mo',
      hasBodyText: false,
      isMidSentence: false,
    });
    expect(detectSlashHubTrigger('帮我查一下 /rev', 10)).toMatchObject({
      trigger: '/',
      triggerIndex: 6,
      query: 'rev',
      hasBodyText: true,
      isMidSentence: true,
    });

    expect(detectSlashHubTrigger('https://example.com', 19)).toBeNull();
    expect(detectSlashHubTrigger('check https://', 14)).toBeNull();
    expect(detectSlashHubTrigger('src/app.tsx', 11)).toBeNull();
    expect(detectSlashHubTrigger('edit src/app', 12)).toBeNull();
    expect(detectSlashHubTrigger('/usr/local', 10)).toBeNull();
    expect(detectSlashHubTrigger('/foo.ts', 7)).toBeNull();
  });

  it('enforces mid-sentence anti-hijacking and >2 consecutive zero-match auto-dismiss', () => {
    expect(
      shouldDefaultHighlightSlashMatch({ isMidSentence: true, query: 'rev', topMatchTier: 1 })
    ).toBe(true);
    expect(
      shouldDefaultHighlightSlashMatch({ isMidSentence: true, query: 'rev', topMatchTier: 2 })
    ).toBe(true);
    expect(
      shouldDefaultHighlightSlashMatch({ isMidSentence: true, query: 'rv', topMatchTier: 4 })
    ).toBe(false);
    expect(
      shouldDefaultHighlightSlashMatch({ isMidSentence: false, query: 'rv', topMatchTier: 4 })
    ).toBe(true);

    expect(shouldAutoDismissZeroMatches(0)).toBe(false);
    expect(shouldAutoDismissZeroMatches(2)).toBe(false);
    expect(shouldAutoDismissZeroMatches(3)).toBe(true);
  });

  it('strips slash trigger spans cleanly without leaving stray trailing spaces', () => {
    expect(stripSlashTriggerSpan('/model', 0, 6)).toEqual({ nextValue: '', nextCaret: 0 });
    expect(stripSlashTriggerSpan('fix auth /model', 9, 15)).toEqual({
      nextValue: 'fix auth',
      nextCaret: 8,
    });
  });

  it('blocks global / on IME composition, modifiers, prevented events, and preview focus capture', () => {
    const bare = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    expect(shouldTriggerGlobalSlashComposer(bare)).toBe(true);

    expect(
      shouldTriggerGlobalSlashComposer(
        new KeyboardEvent('keydown', { key: '/', isComposing: true })
      )
    ).toBe(false);
    expect(
      shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/', ctrlKey: true }))
    ).toBe(false);
    expect(
      shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/', metaKey: true }))
    ).toBe(false);
    expect(
      shouldTriggerGlobalSlashComposer(new KeyboardEvent('keydown', { key: '/', altKey: true }))
    ).toBe(false);

    const prevented = new KeyboardEvent('keydown', { key: '/', cancelable: true });
    prevented.preventDefault();
    expect(shouldTriggerGlobalSlashComposer(prevented)).toBe(false);

    enterPreviewFocus('test-preview', { source: 'managed-iframe', onExit: () => {} });
    try {
      expect(shouldTriggerGlobalSlashComposer(bare)).toBe(false);
    } finally {
      leavePreviewFocus('test-preview');
    }
    expect(shouldTriggerGlobalSlashComposer(bare)).toBe(true);
  });
});

describe('slash-hub-whats-new storage', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('migrates legacy single-string values, tolerates malformed JSON, and deduplicates seen batches', () => {
    window.localStorage.setItem(WHATS_NEW_STORAGE_KEY, WHATS_NEW_CURRENT_BATCH.id);
    expect(readSeenWhatsNewBatchIds()).toEqual([WHATS_NEW_CURRENT_BATCH.id]);
    expect(isWhatsNewUnread()).toBe(false);

    window.localStorage.setItem(WHATS_NEW_STORAGE_KEY, '{not-json');
    expect(readSeenWhatsNewBatchIds()).toEqual(['{not-json']);
    expect(isWhatsNewUnread()).toBe(true);

    markWhatsNewSeen();
    markWhatsNewSeen();
    const seen = readSeenWhatsNewBatchIds();
    expect(seen.filter((id) => id === WHATS_NEW_CURRENT_BATCH.id)).toHaveLength(1);
    expect(isWhatsNewUnread()).toBe(false);
  });
});

describe('slash-hub-items view & gating rules', () => {
  const resolveView = (
    controller: SlashHubController,
    query: string,
    opts: { scope?: SlashHubScope | null; whatsNewUnread?: boolean; hasBodyText?: boolean } = {}
  ) =>
    resolveSlashHubView({
      scope: opts.scope ?? null,
      controller,
      availableCommands: [],
      query,
      hasBodyText: opts.hasBodyText ?? false,
      whatsNewUnread: opts.whatsNewUnread ?? false,
      t: testI18n.t,
    });

  it('groups session actions under Conversation actions in root and deprioritizes Agent Role', () => {
    const sessionController = createSessionController({
      reasoning: {
        configId: 'thought_level',
        label: 'Reasoning',
        currentValue: 'high',
        currentLabel: 'High',
        options: [{ value: 'high', label: 'High' }],
        onSelect: vi.fn(),
      },
      permission: {
        currentValue: 'ask',
        currentLabel: 'Ask',
        options: [{ value: 'ask', label: 'Ask' }],
        onSelect: vi.fn(),
      },
      onAttach: vi.fn(),
      sessionActions: {
        isArchived: false,
        getStatusGroup: () => 'focus',
        onSettle: vi.fn(),
        onSnooze: vi.fn(),
        copy: { onCopyMarkdown: vi.fn() },
        onArchive: vi.fn(),
        onRename: vi.fn(),
      },
    });

    const newChatIds = resolveView(createNewChatController(), '').items.map((item) => item.id);
    expect(newChatIds[0]).toBe('cat:role');

    const sessionIds = resolveView(sessionController, '').items.map((item) => item.id);
    const roleIdx = sessionIds.indexOf('cat:role');
    expect(sessionIds[0]).toBe('cat:model');
    expect(sessionIds).not.toContain('action:session-settle');
    expect(sessionIds).not.toContain('cat:session-snooze');
    expect(sessionIds).not.toContain('action:session-archive');
    for (const higherId of [
      'cat:model',
      'cat:reasoning',
      'cat:usage',
      'cat:permission',
      'cat:mcp',
      'action:attach',
      'toggle:plan',
      'cat:session-actions',
    ]) {
      expect(roleIdx).toBeGreaterThan(sessionIds.indexOf(higherId));
    }
  });

  it('gates all Conversation actions cleanly and makes them searchable via English, Chinese, and Pinyin', () => {
    const noop = () => {};
    const buildActions = (
      statusGroup: 'focus' | 'later' | 'settled',
      extra: Partial<Extract<SlashHubSessionActions, { isArchived: false }>> = {}
    ): SlashHubSessionActions => ({
      isArchived: false,
      getStatusGroup: () => statusGroup,
      onSettle: noop,
      onMoveToFocus: noop,
      onSnooze: noop,
      onOpenCustomSnooze: noop,
      onOpenInfo: noop,
      fullWidth: { enabled: false, onToggle: noop },
      pin: { pinned: false, onToggle: noop },
      onMarkUnread: noop,
      onOpenSearch: noop,
      fork: {
        isForking: false,
        options: [
          { id: 'shared', label: 'In this workspace' },
          { id: 'new-worktree', label: 'In new worktree' },
        ],
        onFork: noop,
      },
      automation: {
        disabled: false,
        unavailable: false,
        items: [
          {
            key: 'recoverCapacity',
            label: 'Continue after capacity recovers',
            description: 'Retry when rate limit resets',
            enabled: true,
            onToggle: noop,
          },
        ],
      },
      share: {
        onPublicLink: noop,
        onShareAsImage: noop,
      },
      copy: {
        onCopyMarkdown: noop,
        onCopyPath: noop,
        onCopyUrl: noop,
        onCopyDeepLink: noop,
      },
      openIn: {
        ideOptions: [{ id: 'cursor', label: 'Open in Cursor', onOpen: noop }],
        fileManager: { label: 'Open in Finder', onOpen: noop },
      },
      parent: { onOpenPicker: noop, onDetach: noop },
      onArchive: noop,
      onRename: noop,
      aiRename: { status: 'available', onGenerate: noop },
      autoDelivery: { status: 'off', onStart: noop },
      ...extra,
    });

    const focusController = createSessionController({ sessionActions: buildActions('focus') });
    const focusMenu = resolveView(focusController, '', { scope: 'session-actions' }).items;
    expect(focusMenu.some((i) => i.id === 'action:session-settle')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'action:session-focus')).toBe(false);
    expect(focusMenu.some((i) => i.id === 'cat:session-snooze')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'action:session-pin')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'action:session-unread')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'action:session-search')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'toggle:session-full-width')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'action:session-info')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'cat:session-fork')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'cat:session-automation')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'cat:session-open')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'cat:session-share')).toBe(true);
    expect(focusMenu.some((i) => i.id === 'cat:session-copy')).toBe(true);
    expect(focusMenu.find((i) => i.id === 'action:session-auto-delivery')?.description).toContain(
      'Off'
    );

    const searchCases: Array<[string, string]> = [
      ['settle', 'action:session-settle'],
      ['稍后', 'cat:session-snooze'],
      ['shaohou', 'cat:session-snooze'],
      ['归档', 'action:session-archive'],
      ['guidang', 'action:session-archive'],
      ['置顶', 'action:session-pin'],
      ['zhiding', 'action:session-pin'],
      ['宽屏', 'toggle:session-full-width'],
      ['kuanping', 'toggle:session-full-width'],
      ['分叉', 'cat:session-fork'],
      ['fencha', 'cat:session-fork'],
      ['截图', 'share:image'],
      ['jietu', 'share:image'],
      ['fuzhilujing', 'copy:path'],
      ['访达', 'open:file-manager'],
      ['搜', 'action:session-search'],
      ['detach', 'action:session-detach-parent'],
    ];
    for (const [query, expectedId] of searchCases) {
      expect(
        resolveView(focusController, query).items.some((i) => i.id === expectedId),
        `query "${query}" should surface "${expectedId}"`
      ).toBe(true);
    }

    const snoozedController = createSessionController({
      sessionActions: buildActions('later', {
        aiRename: { status: 'unavailable', reason: 'Machine is offline.' },
        autoDelivery: { status: 'disabled', enabled: false, reason: 'Encrypted workspace' },
      }),
    });
    const snoozeScope = resolveView(snoozedController, '', { scope: 'snooze' });
    expect(snoozeScope.items.map((i) => i.id)).toEqual([
      'snooze:cancel',
      'snooze:preset:oneHour',
      'snooze:preset:laterToday',
      'snooze:preset:tomorrowMorning',
      'snooze:preset:nextWeek',
      'snooze:custom',
    ]);
    const snoozedMenu = resolveView(snoozedController, '', { scope: 'session-actions' }).items;
    expect(snoozedMenu.some((i) => i.id === 'action:session-focus')).toBe(true);
    expect(snoozedMenu.find((i) => i.id === 'action:session-ai-rename')).toMatchObject({
      disabled: true,
      description: 'Machine is offline.',
    });
    expect(snoozedMenu.find((i) => i.id === 'action:session-auto-delivery')).toMatchObject({
      disabled: true,
      description: 'Encrypted workspace',
    });

    const noDetachSearch = resolveView(
      createSessionController({
        sessionActions: buildActions('focus', { parent: { onOpenPicker: noop } }),
      }),
      'detach'
    );
    expect(noDetachSearch.items.some((i) => i.id === 'action:session-detach-parent')).toBe(false);

    const archivedMenu = resolveView(
      createSessionController({
        sessionActions: {
          isArchived: true,
          onCopyMarkdown: noop,
          onUnarchive: noop,
          onDelete: noop,
        },
      }),
      '',
      { scope: 'session-actions' }
    ).items;
    expect(archivedMenu.some((i) => i.id === 'action:session-unarchive')).toBe(true);
    expect(archivedMenu.some((i) => i.id === 'action:session-copy-markdown')).toBe(true);
    expect(archivedMenu.some((i) => i.id === 'action:session-delete')).toBe(true);
    expect(archivedMenu.some((i) => i.id === 'action:session-settle')).toBe(false);
    expect(archivedMenu.some((i) => i.id === 'action:session-rename')).toBe(false);
  });

  it.each<{
    label: string;
    displayState: SlashHubCloudMachinePower['displayState'];
    lifecycleState: SlashHubCloudMachinePower['lifecycleState'];
    canSleep: boolean;
    wakeDisabled: boolean;
    sleepDisabled: boolean;
  }>([
    {
      label: 'asleep admin',
      displayState: 'asleep',
      lifecycleState: 'ready',
      canSleep: true,
      wakeDisabled: false,
      sleepDisabled: true,
    },
    {
      label: 'stopping admin',
      displayState: 'stopping',
      lifecycleState: 'ready',
      canSleep: true,
      wakeDisabled: false,
      sleepDisabled: true,
    },
    {
      label: 'awake admin',
      displayState: 'awake',
      lifecycleState: 'ready',
      canSleep: true,
      wakeDisabled: true,
      sleepDisabled: false,
    },
    {
      label: 'awake non-admin',
      displayState: 'awake',
      lifecycleState: 'ready',
      canSleep: false,
      wakeDisabled: true,
      sleepDisabled: true,
    },
    {
      label: 'waking admin',
      displayState: 'waking',
      lifecycleState: 'ready',
      canSleep: true,
      wakeDisabled: true,
      sleepDisabled: false,
    },
    {
      label: 'provisioning admin',
      displayState: 'provisioning',
      lifecycleState: 'provisioning',
      canSleep: true,
      wakeDisabled: true,
      sleepDisabled: true,
    },
  ])(
    'gates Cloud Machine Wake/Sleep/Shut down for $label',
    ({ displayState, lifecycleState, canSleep, wakeDisabled, sleepDisabled }) => {
      const onSleep = vi.fn();
      const controller = createSessionController({
        cloudMachine: {
          machineId: machineA,
          machineName: 'Cloud Box',
          displayState,
          lifecycleState,
          canSleep,
          onWake: vi.fn(),
          onSleep,
        },
      });
      const view = resolveView(controller, '', { scope: 'cloud-machine' });
      const wake = view.items.find((i) => i.id === 'cloud:wake');
      const sleep = view.items.find((i) => i.id === 'cloud:sleep');
      const stop = view.items.find((i) => i.id === 'cloud:stop');

      expect(Boolean(wake?.disabled)).toBe(wakeDisabled);
      expect(Boolean(sleep?.disabled)).toBe(sleepDisabled);
      expect(Boolean(stop?.disabled)).toBe(sleepDisabled);
      if (!canSleep && displayState === 'awake') {
        expect(sleep?.description).toContain('Only workspace admins');
      }
      if (!sleepDisabled && stop?.kind === 'action') {
        stop.onExecute?.();
        expect(onSleep).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('surfaces shutdown search at root and uses unified Used % copy without left/remaining phrasing', () => {
    const controller = createSessionController({
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake: vi.fn(),
        onSleep: vi.fn(),
      },
    });
    expect(resolveView(controller, 'shutdown').items.some((i) => i.id === 'cloud:stop')).toBe(true);

    const usageText = resolveView(controller, '', { scope: 'usage' })
      .items.map((i) => `${i.label} ${i.description ?? ''}`)
      .join(' ');
    expect(usageText).toContain('36% used');
    expect(usageText).toContain('22% used');
    expect(usageText.toLowerCase()).not.toContain('left');
    expect(usageText.toLowerCase()).not.toContain('remaining');

    const agentText = resolveView(controller, '', { scope: 'agent' })
      .items.map((i) => `${i.label} ${i.description ?? ''}`)
      .join(' ');
    expect(agentText).toContain('High weekly usage');
    expect(agentText.toLowerCase()).not.toContain('running low');
    expect(agentText.toLowerCase()).not.toContain('left');
  });

  it('uses distinct icons for GitHub, GitLab, group, local, and none projects across root, scope, and search', () => {
    const options = [
      { id: 'none', label: 'No project', kind: 'none' as const, selected: false },
      { id: 'local:m:p1', label: 'my-local', detail: '/tmp/my-local', kind: 'local' as const, selected: false },
      { id: 'github:LodyAI/Lody', label: 'LodyAI/Lody', kind: 'github' as const, selected: true },
      { id: 'gitlab:gl|org/repo', label: 'org/repo', kind: 'gitlab' as const, selected: false },
      { id: 'group:g1', label: 'Core Group', kind: 'group' as const, selected: false },
    ];
    const controller = createNewChatController({
      project: {
        currentLabel: 'LodyAI/Lody',
        options,
        onSelect: vi.fn(),
      },
    });

    const rootProject = resolveView(controller, '').items.find((i) => i.id === 'cat:project');
    expect(rootProject?.icon).toBe('github');

    const scopeItems = resolveView(controller, '', { scope: 'project' }).items;
    expect(Object.fromEntries(scopeItems.map((i) => [i.id, i.icon]))).toEqual({
      'project:none': 'project-none',
      'project:local:m:p1': 'project',
      'project:github:LodyAI/Lody': 'github',
      'project:gitlab:gl|org/repo': 'gitlab',
      'project:group:g1': 'project-group',
    });

    const searchGithub = resolveView(controller, 'LodyAI').items.find(
      (i) => i.id === 'val:project:github:LodyAI/Lody'
    );
    expect(searchGithub?.icon).toBe('github');

    const noneSelectedController = createNewChatController({
      project: {
        currentLabel: null,
        options: options.map((opt) => ({ ...opt, selected: opt.id === 'none' })),
        onSelect: vi.fn(),
      },
    });
    expect(
      resolveView(noneSelectedController, '').items.find((i) => i.id === 'cat:project')?.icon
    ).toBe('project');
  });
});

describe('DesktopSlashCommandHub component behavior', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  function Harness({
    initialValue,
    controller,
    availableCommands = [
      { name: 'compact', description: 'Compact conversation history' },
      { name: 'clear', description: 'Clear session' },
    ],
    globalShortcutEnabled = true,
    onInsertAgentRoleMention,
  }: {
    initialValue: string;
    controller: SlashHubController;
    availableCommands?: Array<{ name: string; description?: string }>;
    globalShortcutEnabled?: boolean;
    onInsertAgentRoleMention?: (item: SlashHubRoleItem, start: number, end: number) => boolean;
  }) {
    const [value, setValue] = useState(initialValue);
    const [el, setEl] = useState<HTMLTextAreaElement | null>(null);
    const [refObj] = useState(() => ({
      current: null as null | import('../src/components/mentions/desktop-slash-command-hub').DesktopSlashCommandHubHandle,
    }));

    return (
      <div data-mention-frame="">
        <textarea
          ref={setEl}
          data-testid="hub-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            refObj.current?.handleKeyDown(e);
          }}
        />
        <DesktopSlashCommandHub
          ref={refObj}
          controller={controller}
          promptValue={value}
          onPromptChange={setValue}
          promptElement={el}
          availableCommands={availableCommands}
          globalShortcutEnabled={globalShortcutEnabled}
          onInsertAgentRoleMention={onInsertAgentRoleMention}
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
    const input = getInput();
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })
      );
    });
  };

  it('hides What’s New from root items, search, and inline scopes while highlighting the first normal item', async () => {
    const controller = createNewChatController();
    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '/', controller }), testI18n));
    });

    const hub = getHub();
    expect(hub).not.toBeNull();
    const firstRow = hub?.querySelector('[data-slash-index="0"]');
    expect(firstRow?.getAttribute('data-slash-item-id')).toBe('cat:role');
    expect(firstRow?.hasAttribute('data-highlighted')).toBe(true);
    expect(hub?.querySelector('[data-slash-item-id="cat:whats-new"]')).toBeNull();
    expect(hub?.querySelector('[data-testid="whats-new-unread-dot"]')).toBeNull();

    expect(detectSlashHubTrigger('/whats-new ', 11)).toBeNull();
    expect(detectSlashHubTrigger('/new ', 5)).toBeNull();
    expect(
      resolveSlashHubView({
        scope: null,
        query: 'whats',
        controller,
        availableCommands: [],
        hasBodyText: false,
        whatsNewUnread: true,
        t: testI18n.t,
      }).items.some((i) => i.id === 'cat:whats-new')
    ).toBe(false);
  });

  it('activates composer and opens Slash Hub on global /, while strictly yielding to inputs, editors, modals, and disabled hubs', async () => {
    const controller = createNewChatController();

    function GlobalShortcutHarness({ enabled }: { enabled: boolean }) {
      return (
        <>
          <CommandShortcutHost />
          <input data-testid="other-input" />
          <div data-testid="editable-div" contentEditable tabIndex={0} />
          <div className="monaco-editor">
            <div data-testid="monaco-inner" tabIndex={0} />
          </div>
          <div data-today-node="">
            <div data-testid="today-inner" tabIndex={0} />
          </div>
          <Harness initialValue="" controller={controller} globalShortcutEnabled={enabled} />
        </>
      );
    }

    await act(async () => {
      root.render(withTestI18n(createElement(GlobalShortcutHarness, { enabled: false }), testI18n));
    });
    const disabledEvent = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(disabledEvent);
    });
    expect(disabledEvent.defaultPrevented).toBe(false);
    expect(getHub()).toBeNull();

    await act(async () => {
      root.render(withTestI18n(createElement(GlobalShortcutHarness, { enabled: true }), testI18n));
    });

    const otherInput = container.querySelector<HTMLInputElement>('[data-testid="other-input"]')!;
    const editableDiv = container.querySelector<HTMLDivElement>('[data-testid="editable-div"]')!;
    const monacoInner = container.querySelector<HTMLDivElement>('[data-testid="monaco-inner"]')!;
    const todayInner = container.querySelector<HTMLDivElement>('[data-testid="today-inner"]')!;

    for (const target of [otherInput, editableDiv, monacoInner, todayInner]) {
      target.focus();
      const blockedEvent = new KeyboardEvent('keydown', {
        key: '/',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        target.dispatchEvent(blockedEvent);
      });
      expect(blockedEvent.defaultPrevented).toBe(false);
      expect(getHub()).toBeNull();
      expect(getInput().value).toBe('');
    }

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('data-open', '');
    document.body.appendChild(modal);
    try {
      (document.activeElement as HTMLElement | null)?.blur?.();
      const modalEvent = new KeyboardEvent('keydown', {
        key: '/',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.body.dispatchEvent(modalEvent);
      });
      expect(modalEvent.defaultPrevented).toBe(false);
      expect(getHub()).toBeNull();
    } finally {
      modal.remove();
    }

    (document.activeElement as HTMLElement | null)?.blur?.();
    const globalSlashEvent = new KeyboardEvent('keydown', {
      key: '/',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.body.dispatchEvent(globalSlashEvent);
    });
    expect(globalSlashEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(getInput());
    expect(getInput().value).toBe('/');
    expect(getHub()).not.toBeNull();
  });

  it('hides ACP Agent Commands when composer has body text while keeping config items and Roles', async () => {
    const controller = createNewChatController();
    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { initialValue: '/com', controller }), testI18n)
      );
    });
    expect(getHub()?.querySelector('[data-slash-item-id="command:compact"]')).not.toBeNull();

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'body-text',
            initialValue: '帮我分析一下 /com',
            controller,
          }),
          testI18n
        )
      );
    });
    expect(getHub()).not.toBeNull();
    expect(getHub()?.querySelector('[data-slash-item-id="command:compact"]')).toBeNull();
  });

  it('switches cross-machine Role in new chat, clears local folder, and supports ⌘/ open + Esc cleanup', async () => {
    const restoreSnapshot = vi.fn();
    const onSelectRole = vi.fn((item: SlashHubRoleItem) =>
      item.isCrossMachine
        ? { clearedLocalProject: true, machineName: item.machineName }
        : undefined
    );
    const controller = createNewChatController({
      captureUndoSnapshot: () => restoreSnapshot,
    });
    controller.roles = { ...controller.roles!, onSelectRole };

    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '', controller }), testI18n));
    });

    expect(getHub()).toBeNull();
    await dispatchKey('/', { metaKey: true });
    expect(getHub()).not.toBeNull();
    expect(getInput().value).toBe('/');
    await dispatchKey('Escape');
    expect(getHub()).toBeNull();
    expect(getInput().value).toBe('');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'role-new-chat', initialValue: '/role ', controller }),
          testI18n
        )
      );
    });
    await dispatchKey('ArrowDown');
    await dispatchKey('Enter');
    expect(onSelectRole).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: machineB, isCrossMachine: true })
    );
    expect(getInput().value).toBe('');

    await dispatchKey('z', { metaKey: true });
    expect(restoreSnapshot).toHaveBeenCalledTimes(1);
  });

  it('marks cross-machine Roles disabled & bottom-sorted in existing sessions and supports ⌥Enter @mention', async () => {
    const onInsertAgentRoleMention = vi.fn(() => true);
    const controller = createSessionController();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            initialValue: '/role ',
            controller,
            onInsertAgentRoleMention,
          }),
          testI18n
        )
      );
    });

    const rows = Array.from(getHub()?.querySelectorAll('[role="option"]') ?? []);
    expect(rows.map((r) => r.getAttribute('data-slash-item-id'))).toEqual([
      `role:role-1:${machineA}`,
      `role:role-2:${machineB}`,
    ]);
    expect(rows[0]?.getAttribute('aria-disabled')).toBeNull();
    expect(rows[1]?.getAttribute('aria-disabled')).toBe('true');
    expect(rows[0]?.textContent).toContain('CPU');
    expect(rows[0]?.textContent).toContain('5h 36%');

    await dispatchKey('Enter', { altKey: true });
    expect(onInsertAgentRoleMention).toHaveBeenCalledTimes(1);
    expect(controller.roles?.onSelectRole).not.toHaveBeenCalled();
  });

  it('supports MCP multi-select (Enter stays open, ⌘Enter finishes, Esc cleans /mcp)', async () => {
    const onSelectedIdsChange = vi.fn();
    const controller = createNewChatController();
    controller.mcp = {
      ...controller.mcp!,
      onSelectedIdsChange,
    };

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { initialValue: '/mcp ', controller }), testI18n)
      );
    });

    expect(getHub()?.getAttribute('data-slash-scope')).toBe('mcp');
    await dispatchKey('Enter');
    expect(onSelectedIdsChange).toHaveBeenCalledWith([]);
    expect(getHub()).not.toBeNull();
    expect(getInput().value).toBe('/mcp ');

    await dispatchKey('Enter', { metaKey: true });
    expect(onSelectedIdsChange).toHaveBeenCalledTimes(2);
    expect(getHub()).toBeNull();
    expect(getInput().value).toBe('');
  });

  it('supports Tab safe navigation, ⇧Enter chained config, and ⌘Z config undo', async () => {
    const restoreSnapshot = vi.fn();
    const onModelSelect = vi.fn();
    const controller = createNewChatController({
      captureUndoSnapshot: () => restoreSnapshot,
    });
    controller.model = {
      ...controller.model!,
      onSelect: onModelSelect,
    };

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { initialValue: '/model ', controller }), testI18n)
      );
    });

    await dispatchKey('Tab');
    expect(onModelSelect).not.toHaveBeenCalled();

    await dispatchKey('ArrowDown');
    await dispatchKey('Enter', { shiftKey: true });
    expect(onModelSelect).toHaveBeenCalledWith('claude-sonnet-4-6');
    expect(getInput().value).toBe('/');
    expect(getHub()?.getAttribute('data-slash-scope')).toBe('root');

    await dispatchKey('Escape');
    expect(getHub()).toBeNull();
    expect(getInput().value).toBe('/');

    await dispatchKey('z', { metaKey: true });
    expect(restoreSnapshot).toHaveBeenCalledTimes(1);
  });
});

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
import { DesktopSlashCommandHub } from '../src/components/mentions/desktop-slash-command-hub';
import type { SlashHubController, SlashHubRoleItem } from '../src/components/mentions/slash-hub-types';
import {
  detectSlashHubTrigger,
  shouldAutoDismissZeroMatches,
  shouldDefaultHighlightSlashMatch,
  shouldTriggerGlobalSlashComposer,
  stripSlashTriggerSpan,
} from '../src/lib/slash-hub-trigger';
import {
  isWhatsNewUnread,
  readSeenWhatsNewBatchIds,
  WHATS_NEW_CURRENT_BATCH_ID,
  WHATS_NEW_CURRENT_DATE,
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

  function createController(overrides: Partial<SlashHubController> = {}): SlashHubController {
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
      selectable: overrides.surface !== 'session',
      isCrossMachine: true,
      unavailableReason:
        overrides.surface === 'session' ? 'Different machine (unavailable)' : undefined,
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
      surface: 'new-chat',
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
        onSelectRole: vi.fn((item) =>
          item.isCrossMachine ? { clearedLocalProject: true, machineName: item.machineName } : undefined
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
      ...overrides,
    };
  }

  function Harness({
    initialValue,
    controller,
    availableCommands = [
      { name: 'compact', description: 'Compact conversation history' },
      { name: 'clear', description: 'Clear session' },
    ],
    onInsertAgentRoleMention,
  }: {
    initialValue: string;
    controller: SlashHubController;
    availableCommands?: Array<{ name: string; description?: string }>;
    onInsertAgentRoleMention?: (item: SlashHubRoleItem, start: number, end: number) => boolean;
  }) {
    const [value, setValue] = useState(initialValue);
    const [el, setEl] = useState<HTMLTextAreaElement | null>(null);
    const hubRef = { current: null as null | import('../src/components/mentions/desktop-slash-command-hub').DesktopSlashCommandHubHandle };
    const [refObj] = useState(() => hubRef);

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

  it('pins unread What’s New at top without default-highlighting it, and unpins after viewing or dismissing', async () => {
    const controller = createController();
    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '/', controller }), testI18n));
    });

    const hub = getHub();
    expect(hub).not.toBeNull();
    const firstRow = hub?.querySelector('[data-slash-index="0"]');
    const secondRow = hub?.querySelector('[data-slash-index="1"]');
    expect(firstRow?.getAttribute('data-slash-item-id')).toBe('cat:whats-new');
    expect(firstRow?.hasAttribute('data-highlighted')).toBe(false);
    expect(secondRow?.getAttribute('data-slash-item-id')).toBe('cat:role');
    expect(secondRow?.hasAttribute('data-highlighted')).toBe(true);
    expect(hub?.querySelector('[data-testid="whats-new-unread-dot"]')).not.toBeNull();

    await dispatchKey('ArrowUp');
    expect(getHub()?.querySelector('[data-slash-index="0"]')?.hasAttribute('data-highlighted')).toBe(true);

    await dispatchKey('Enter');
    expect(getHub()?.getAttribute('data-slash-scope')).toBe('whats-new');
    expect(getHub()?.querySelector('[data-testid="slash-hub-sub-header"]')?.textContent).toContain(
      WHATS_NEW_CURRENT_DATE
    );
    expect(isWhatsNewUnread()).toBe(false);
    expect(readSeenWhatsNewBatchIds()).toContain(WHATS_NEW_CURRENT_BATCH_ID);
    expect(window.localStorage.getItem(WHATS_NEW_STORAGE_KEY)).toContain(WHATS_NEW_CURRENT_BATCH_ID);

    await dispatchKey('ArrowLeft');
    expect(getHub()?.getAttribute('data-slash-scope')).toBe('root');
    expect(getHub()?.querySelector('[data-slash-index="0"]')?.getAttribute('data-slash-item-id')).toBe(
      'cat:role'
    );
    expect(getHub()?.querySelector('[data-testid="whats-new-unread-dot"]')).toBeNull();

    window.localStorage.clear();
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'dismiss-check', initialValue: '/', controller }),
          testI18n
        )
      );
    });
    expect(getHub()?.querySelector('[data-slash-index="0"]')?.getAttribute('data-slash-item-id')).toBe(
      'cat:whats-new'
    );
    await act(async () => {
      getHub()
        ?.querySelector<HTMLButtonElement>('[data-testid="whats-new-dismiss"]')
        ?.click();
    });
    expect(isWhatsNewUnread()).toBe(false);
    expect(getHub()?.querySelector('[data-slash-index="0"]')?.getAttribute('data-slash-item-id')).toBe(
      'cat:role'
    );
  });

  it('uses unified Used % semantics across Usage and Agent views without remaining/left copy', async () => {
    const controller = createController();
    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { initialValue: '/usage ', controller }), testI18n)
      );
    });
    const usageText = getHub()?.textContent ?? '';
    expect(usageText).toContain('36% used');
    expect(usageText).toContain('22% used');
    expect(usageText.toLowerCase()).not.toContain('left');
    expect(usageText.toLowerCase()).not.toContain('remaining');

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'agent-view', initialValue: '/agent ', controller }),
          testI18n
        )
      );
    });
    const agentText = getHub()?.textContent ?? '';
    expect(agentText).toContain('High weekly usage');
    expect(agentText.toLowerCase()).not.toContain('running low');
    expect(agentText.toLowerCase()).not.toContain('left');
  });

  it('lowers Agent Role priority in existing sessions and wires all session actions', async () => {
    const onSettle = vi.fn();
    const onMoveToFocus = vi.fn();
    const onSnooze = vi.fn();
    const onOpenCustomSnooze = vi.fn();
    const onOpenParentPicker = vi.fn();
    const onDetachParent = vi.fn();
    const onCopyMarkdown = vi.fn();
    const onArchive = vi.fn();
    const onRename = vi.fn();
    const onAiRename = vi.fn();
    const onOpenAutoDelivery = vi.fn();
    const onDisableAutoDelivery = vi.fn();

    const controller = createController({
      surface: 'session',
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
        statusGroup: 'focus',
        isArchived: false,
        hasParent: true,
        onSettle,
        onMoveToFocus,
        onSnooze,
        onOpenCustomSnooze,
        onOpenParentPicker,
        onDetachParent,
        onCopyMarkdown,
        onArchive,
        onRename,
        aiRename: { onGenerate: onAiRename },
        autoDelivery: {
          enabled: false,
          onOpenStartDialog: onOpenAutoDelivery,
          onDisable: onDisableAutoDelivery,
        },
      },
    });

    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '/', controller }), testI18n));
    });

    const ids = Array.from(getHub()?.querySelectorAll('[role="option"]') ?? []).map((row) =>
      row.getAttribute('data-slash-item-id')
    );
    expect(ids[0]).toBe('cat:whats-new');
    expect(ids[1]).toBe('cat:model');
    expect(getHub()?.querySelector('[data-slash-index="1"]')?.hasAttribute('data-highlighted')).toBe(
      true
    );

    const roleIndex = ids.indexOf('cat:role');
    expect(roleIndex).toBeGreaterThan(ids.indexOf('cat:model'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('cat:reasoning'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('cat:usage'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('cat:permission'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('cat:mcp'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('action:attach'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('toggle:plan'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('action:session-settle'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('action:session-copy-markdown'));
    expect(roleIndex).toBeGreaterThan(ids.indexOf('action:session-archive'));

    const clickItem = async (itemId: string) => {
      await act(async () => {
        getHub()?.querySelector<HTMLElement>(`[data-slash-item-id="${itemId}"]`)?.click();
      });
    };

    await clickItem('action:session-settle');
    expect(onSettle).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-copy', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-copy-markdown');
    expect(onCopyMarkdown).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-rename', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-rename');
    expect(onRename).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-ai', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-ai-rename');
    expect(onAiRename).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-parent', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-parent');
    expect(onOpenParentPicker).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-ad', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-auto-delivery');
    expect(onOpenAutoDelivery).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { key: 'act-arch', initialValue: '/', controller }), testI18n)
      );
    });
    await clickItem('action:session-archive');
    expect(onArchive).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'act-detach', initialValue: '/detach', controller }),
          testI18n
        )
      );
    });
    await clickItem('action:session-detach-parent');
    expect(onDetachParent).toHaveBeenCalledTimes(1);

    const snoozedController = createController({
      surface: 'session',
      sessionActions: {
        ...controller.sessionActions!,
        statusGroup: 'later',
        autoDelivery: {
          enabled: true,
          onOpenStartDialog: onOpenAutoDelivery,
          onDisable: onDisableAutoDelivery,
        },
      },
    });
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'act-snooze',
            initialValue: '/snooze ',
            controller: snoozedController,
          }),
          testI18n
        )
      );
    });
    expect(getHub()?.querySelector('[data-slash-item-id="snooze:cancel"]')).not.toBeNull();
    expect(getHub()?.querySelector('[data-slash-item-id="snooze:preset:oneHour"]')).not.toBeNull();
    await clickItem('snooze:preset:oneHour');
    expect(onSnooze).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'act-snooze-cancel',
            initialValue: '/snooze ',
            controller: snoozedController,
          }),
          testI18n
        )
      );
    });
    await clickItem('snooze:cancel');
    expect(onMoveToFocus).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'act-snooze-custom',
            initialValue: '/snooze ',
            controller: snoozedController,
          }),
          testI18n
        )
      );
    });
    await clickItem('snooze:custom');
    expect(onOpenCustomSnooze).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'act-status',
            initialValue: '/status ',
            controller: snoozedController,
          }),
          testI18n
        )
      );
    });
    expect(getHub()?.querySelector('[data-slash-item-id="status:focus"]')).not.toBeNull();
    expect(getHub()?.querySelector('[data-slash-item-id="status:snooze"]')).not.toBeNull();
    expect(getHub()?.querySelector('[data-slash-item-id="status:settled"]')).not.toBeNull();

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'act-ad-off',
            initialValue: '/',
            controller: snoozedController,
          }),
          testI18n
        )
      );
    });
    await clickItem('action:session-auto-delivery');
    expect(onDisableAutoDelivery).toHaveBeenCalledTimes(1);
  });

  it('exposes live-state Cloud Machine Wake, Sleep, and Shut down controls with permission gating', async () => {
    const onWake = vi.fn();
    const onSleep = vi.fn();
    const onStop = vi.fn();

    const asleepController = createController({
      surface: 'session',
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'asleep',
        lifecycleState: 'ready',
        canSleep: true,
        onWake,
        onSleep,
        onStop,
      },
    });

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { initialValue: '/cloud ', controller: asleepController }),
          testI18n
        )
      );
    });
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:wake"]')?.getAttribute('aria-disabled')
    ).toBeNull();
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:sleep"]')?.getAttribute('aria-disabled')
    ).toBe('true');
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:stop"]')?.getAttribute('aria-disabled')
    ).toBe('true');
    await act(async () => {
      getHub()?.querySelector<HTMLElement>('[data-slash-item-id="cloud:wake"]')?.click();
    });
    expect(onWake).toHaveBeenCalledTimes(1);

    const awakeAdminController = createController({
      surface: 'session',
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: true,
        onWake,
        onSleep,
        onStop,
      },
    });
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'cloud-awake-admin',
            initialValue: '/cloud ',
            controller: awakeAdminController,
          }),
          testI18n
        )
      );
    });
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:wake"]')?.getAttribute('aria-disabled')
    ).toBe('true');
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:sleep"]')?.getAttribute('aria-disabled')
    ).toBeNull();
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:stop"]')?.getAttribute('aria-disabled')
    ).toBeNull();
    await act(async () => {
      getHub()?.querySelector<HTMLElement>('[data-slash-item-id="cloud:sleep"]')?.click();
    });
    expect(onSleep).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'cloud-stop-search',
            initialValue: '/shutdown',
            controller: awakeAdminController,
          }),
          testI18n
        )
      );
    });
    await act(async () => {
      getHub()?.querySelector<HTMLElement>('[data-slash-item-id="cloud:stop"]')?.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    const awakeMemberController = createController({
      surface: 'session',
      cloudMachine: {
        machineId: machineA,
        machineName: 'Cloud Box',
        displayState: 'awake',
        lifecycleState: 'ready',
        canSleep: false,
        onWake,
        onSleep,
        onStop,
      },
    });
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, {
            key: 'cloud-awake-member',
            initialValue: '/cloud ',
            controller: awakeMemberController,
          }),
          testI18n
        )
      );
    });
    expect(
      getHub()?.querySelector('[data-slash-item-id="cloud:sleep"]')?.getAttribute('aria-disabled')
    ).toBe('true');
    expect(getHub()?.querySelector('[data-slash-item-id="cloud:sleep"]')?.textContent).toContain(
      'Only workspace admins'
    );
  });

  it('activates composer and opens Slash Hub on global /, while strictly yielding to inputs, editors, and modals', async () => {
    const controller = createController();

    function GlobalShortcutHarness() {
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
          <Harness initialValue="" controller={controller} />
        </>
      );
    }

    await act(async () => {
      root.render(withTestI18n(createElement(GlobalShortcutHarness), testI18n));
    });

    const otherInput = container.querySelector<HTMLInputElement>('[data-testid="other-input"]')!;
    const editableDiv = container.querySelector<HTMLDivElement>('[data-testid="editable-div"]')!;
    const monacoInner = container.querySelector<HTMLDivElement>('[data-testid="monaco-inner"]')!;
    const todayInner = container.querySelector<HTMLDivElement>('[data-testid="today-inner"]')!;

    for (const target of [otherInput, editableDiv, monacoInner, todayInner]) {
      target.focus();
      const blockedEvent = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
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
      const modalEvent = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      await act(async () => {
        document.body.dispatchEvent(modalEvent);
      });
      expect(modalEvent.defaultPrevented).toBe(false);
      expect(getHub()).toBeNull();
    } finally {
      modal.remove();
    }

    (document.activeElement as HTMLElement | null)?.blur?.();
    const composingEvent = new KeyboardEvent('keydown', {
      key: '/',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    expect(shouldTriggerGlobalSlashComposer(composingEvent)).toBe(false);

    const modEvent = new KeyboardEvent('keydown', {
      key: '/',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(shouldTriggerGlobalSlashComposer(modEvent)).toBe(false);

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
    const controller = createController();
    await act(async () => {
      root.render(withTestI18n(createElement(Harness, { initialValue: '/com', controller }), testI18n));
    });
    expect(getHub()?.querySelector('[data-slash-item-id="command:compact"]')).not.toBeNull();

    await act(async () => {
      root.render(
        withTestI18n(
          createElement(Harness, { key: 'body-text', initialValue: '帮我分析一下 /com', controller }),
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
      item.isCrossMachine ? { clearedLocalProject: true, machineName: item.machineName } : undefined
    );
    const controller = createController({
      surface: 'new-chat',
      captureUndoSnapshot: () => restoreSnapshot,
    });
    controller.roles = { ...controller.roles!, onSelectRole };

    await act(async () => {
      root.render(
        withTestI18n(createElement(Harness, { initialValue: '', controller }), testI18n)
      );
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
    const controller = createController({ surface: 'session' });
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
    const controller = createController();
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
    const controller = createController({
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

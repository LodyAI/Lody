/** @vitest-environment jsdom */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ACPSessionId, AgentConfigId, AgentRoleId, McpServerId } from '@lody/shared';
import {
  findLatestCapacityFailureNoticeId,
  resolveCapacityRetryRunConfig,
  type CapacityRetryControl,
  useCapacityAutoRetry,
} from '../src/components/sessions/use-capacity-auto-retry';

const capacityFailure = (id: string) => ({
  id,
  role: 'system',
  items: [
    {
      type: 'system_notice',
      name: 'chat_failed',
      meta: { reason: 'acp_provider_overloaded' },
    },
  ],
});

const ordinaryFailure = (id: string) => ({
  id,
  role: 'system',
  items: [
    {
      type: 'system_notice',
      name: 'chat_failed',
      meta: { reason: 'acp_internal_error' },
    },
  ],
});

describe('capacity auto retry', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('only selects a capacity failure when no newer user turn supersedes it', () => {
    expect(findLatestCapacityFailureNoticeId([capacityFailure('capacity-1')])).toBe('capacity-1');
    expect(
      findLatestCapacityFailureNoticeId([
        capacityFailure('capacity-1'),
        { id: 'user-2', role: 'user', items: [] },
      ])
    ).toBeNull();
    expect(
      findLatestCapacityFailureNoticeId([
        capacityFailure('capacity-1'),
        ordinaryFailure('failure-2'),
      ])
    ).toBeNull();
  });

  it('requires one click, then retries a later capacity failure after the countdown', async () => {
    const onRetry = vi.fn().mockResolvedValue(true);
    let history = [capacityFailure('capacity-1')];
    let control: CapacityRetryControl | null = null;

    function Consumer() {
      control = useCapacityAutoRetry({
        sessionId: 'session-1',
        history,
        canRetry: true,
        onRetry,
      });
      return null;
    }

    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(onRetry).not.toHaveBeenCalled();

    await act(async () => control?.retry());
    expect(onRetry).toHaveBeenCalledTimes(1);

    history = [
      capacityFailure('capacity-1'),
      { id: 'continuation-1', role: 'user', items: [] },
      capacityFailure('capacity-2'),
    ];
    await act(async () => root.render(<Consumer />));
    expect(control?.retryInSeconds).toBe(5);
    expect(control?.retryRemainingRatio).toBe(1);

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(control?.retryRemainingRatio).toBeCloseTo(0.8, 1);
    await act(async () => vi.advanceTimersByTimeAsync(3_999));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('does not keep auto-retrying when dispatch rejects the continuation', async () => {
    const onRetry = vi.fn().mockResolvedValue(false);
    let control: CapacityRetryControl | null = null;

    function Consumer() {
      control = useCapacityAutoRetry({
        sessionId: 'session-1',
        history: [capacityFailure('capacity-1')],
        canRetry: true,
        onRetry,
      });
      return null;
    }

    await act(async () => root.render(<Consumer />));
    await act(async () => control?.retry());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(control?.autoRetryEnabled).toBe(false);

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('leaves automatic recovery to the Host while keeping manual retry available', async () => {
    const onRetry = vi.fn().mockResolvedValue(true);
    let history = [capacityFailure('capacity-1')];
    let control: CapacityRetryControl | null = null;
    function Consumer() {
      control = useCapacityAutoRetry({
        sessionId: 'session-1',
        history,
        canRetry: true,
        onRetry,
        hostRecoveryEnabled: true,
      });
      return null;
    }
    await act(async () => root.render(<Consumer />));
    await act(async () => control?.retry());
    history = [
      capacityFailure('capacity-1'),
      { id: 'continuation-1', role: 'user' },
      capacityFailure('capacity-2'),
    ];
    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(control?.retryInSeconds).toBeNull();
  });

  it('lets the user stop automatic retries during a countdown', async () => {
    const onRetry = vi.fn().mockResolvedValue(true);
    let history = [capacityFailure('capacity-1')];
    let control: CapacityRetryControl | null = null;

    function Consumer() {
      control = useCapacityAutoRetry({
        sessionId: 'session-1',
        history,
        canRetry: true,
        onRetry,
      });
      return null;
    }

    await act(async () => root.render(<Consumer />));
    await act(async () => control?.retry());
    history = [
      capacityFailure('capacity-1'),
      { id: 'continuation-1', role: 'user', items: [] },
      capacityFailure('capacity-2'),
    ];
    await act(async () => root.render(<Consumer />));
    expect(control?.retryInSeconds).toBe(5);

    await act(async () => control?.stopAutoRetry());
    expect(control?.autoRetryEnabled).toBe(false);
    expect(control?.retryInSeconds).toBeNull();
    expect(control?.retryRemainingRatio).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('freezes committed-agent failed-turn run config while ignoring foreign turns and stopping at agent_switched', () => {
    const agentAId = 'cfg-a' as AgentConfigId;
    const agentBId = 'cfg-b' as AgentConfigId;
    const roleA = 'role-a' as AgentRoleId;
    const mcpA = ['mcp-a' as McpServerId];
    const mcpB = ['mcp-b' as McpServerId];
    const notice = capacityFailure('notice-cap-1');

    expect(
      resolveCapacityRetryRunConfig({
        session: {
          agentConfigId: agentAId,
          cliType: 'builtin',
          agentType: 'codex',
          acpSessionId: 'acp-a-1' as ACPSessionId,
        },
        history: [
          {
            id: 'u-0',
            role: 'user',
            inputConfig: {
              agentConfigId: agentAId,
              cliType: 'builtin',
              agentType: 'codex',
              agentRoleId: roleA,
              agentRoleRevision: 4,
              modeId: 'plan',
              modelId: 'model-a',
              configOptionValues: { effort: 'high' },
              mcpServerIds: mcpA,
            },
          },
          {
            id: 'u-foreign',
            role: 'user',
            inputConfig: {
              agentConfigId: agentBId,
              cliType: 'builtin',
              agentType: 'claude',
              modeId: 'auto',
              modelId: 'model-b',
              configOptionValues: { fast: true },
              mcpServerIds: mcpB,
            },
          },
          notice,
        ],
      })
    ).toEqual({
      agentConfigOverride: {
        agentConfigId: agentAId,
        cliType: 'builtin',
        agentType: 'codex',
        resume: 'acp-a-1',
      },
      modeIdOverride: 'plan',
      modelIdOverride: 'model-a',
      configOptionValuesOverride: { effort: 'high' },
      agentRole: { agentRoleId: roleA, agentRoleRevision: 4 },
      mcpServerIds: mcpA,
    });

    expect(
      resolveCapacityRetryRunConfig({
        session: {
          agentConfigId: agentBId,
          cliType: 'builtin',
          agentType: 'claude',
          acpSessionId: 'acp-b-1' as ACPSessionId,
        },
        history: [
          {
            id: 'u-a1',
            role: 'user',
            inputConfig: {
              agentConfigId: agentAId,
              cliType: 'builtin',
              agentType: 'codex',
              agentRoleId: roleA,
              agentRoleRevision: 2,
            },
          },
          {
            id: 'agent-switched:u-b1',
            role: 'system',
            items: [{ type: 'system_notice', name: 'agent_switched' }],
          },
          {
            id: 'u-b1',
            role: 'user',
            inputConfig: {
              agentConfigId: agentBId,
              cliType: 'builtin',
              agentType: 'claude',
              modelId: 'model-b-1',
            },
          },
          notice,
        ],
      })
    ).toEqual({
      agentConfigOverride: {
        agentConfigId: agentBId,
        cliType: 'builtin',
        agentType: 'claude',
        resume: 'acp-b-1',
      },
      modeIdOverride: null,
      modelIdOverride: 'model-b-1',
      configOptionValuesOverride: {},
      agentRole: null,
      mcpServerIds: [],
    });
  });
});

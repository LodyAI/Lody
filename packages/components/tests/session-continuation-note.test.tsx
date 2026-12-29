// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionContinuationNote } from '../src/components/sessions/session-continuation-note';
import { SessionContinuationTweaks } from '../src/components/sessions/session-continuation-tweaks';
import {
  AutoDeliveryDialog,
  autoDeliveryStatusLabel,
  SessionAutoDeliveryNote,
} from '../src/components/sessions/session-auto-delivery';
import type { SessionContinuationView } from '../src/components/sessions/session-continuation';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ language: 'zh-CN' });

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_700_000_000_000;

function view(patch: Partial<SessionContinuationView> = {}): SessionContinuationView {
  return {
    id: 'wait-1',
    reason: '等 CI 通过后继续',
    phase: 'waiting',
    nextCheckAt: NOW + 20_000,
    ...patch,
  };
}

describe('SessionContinuationNote', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('turns a stopped continuation into a direct nudge with a resume action', () => {
    const onResume = vi.fn();
    act(() => {
      root.render(
        withTestI18n(
          <SessionContinuationNote
            view={view({ phase: 'matched', continuation: 'blocked', block: 'stopped' })}
            now={NOW}
            onCancel={() => {}}
            onResume={onResume}
          />,
          testI18n
        )
      );
    });

    expect(container.textContent).toContain('可以继续了，但会话已停止');
    expect(container.textContent).toContain('等 CI 通过后继续');
    const resume = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === '恢复会话'
    );
    expect(resume).toBeDefined();
    act(() => {
      resume?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onResume).toHaveBeenCalledWith('wait-1');
  });

  it('never announces an uncertain delivery as success', () => {
    act(() => {
      root.render(
        withTestI18n(
          <SessionContinuationNote
            view={view({ phase: 'matched', continuation: 'unknown' })}
            now={NOW}
            onCancel={() => {}}
            onAskAgent={() => {}}
          />,
          testI18n
        )
      );
    });

    expect(container.textContent).toContain('正在确认是否送达');
    expect(container.textContent).not.toContain('完成');
    expect(container.textContent).not.toContain('已继续');
  });

  it('renders Auto delivery with the shared automation nudge when stalled by a stopped session', () => {
    const onResume = vi.fn();
    const onTurnOff = vi.fn();
    act(() => {
      root.render(
        withTestI18n(
          <SessionAutoDeliveryNote
            status={{ state: 'stalled', reason: 'stopped', updatedAt: NOW }}
            now={NOW}
            onResume={onResume}
            onTurnOff={onTurnOff}
          />,
          testI18n
        )
      );
    });

    expect(container.textContent).toContain('停住了，等你：stopped');
    const resume = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === '恢复会话'
    );
    expect(resume).toBeDefined();
    act(() => {
      resume?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('renders Auto delivery as the shared automation note chip with an inline action', () => {
    const onTurnOff = vi.fn();
    act(() => {
      root.render(
        withTestI18n(
          <SessionAutoDeliveryNote
            status={{ state: 'fix', attempt: 2, updatedAt: NOW }}
            now={NOW}
            onTurnOff={onTurnOff}
          />,
          testI18n
        )
      );
    });

    const note = container.querySelector('[data-auto-delivery-state="fix"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain('修复 CI 中');
    const turnOff = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Turn off'
    );
    expect(turnOff).toBeDefined();
    act(() => {
      turnOff?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onTurnOff).toHaveBeenCalledTimes(1);
  });

  it('guides PR creation inside AutoDeliveryDialog when no PR is linked yet', async () => {
    const onStart = vi.fn();
    const onCreatePrOnly = vi.fn();
    const onOpenChange = vi.fn();

    // Case 1: has local/branch changes, no PR linked yet
    act(() => {
      root.render(
        withTestI18n(
          <AutoDeliveryDialog
            open
            mode="start"
            prState={{ kind: 'no-pr-has-changes', onCreatePrOnly }}
            onOpenChange={onOpenChange}
            onStart={onStart}
          />,
          testI18n
        )
      );
    });

    const findBtn = (label: string) =>
      Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes(label)
      );

    expect(findBtn('Create PR only')).toBeDefined();
    expect(findBtn('Create PR & Start')).toBeDefined();

    await act(async () => {
      findBtn('Create PR only')?.click();
    });
    expect(onCreatePrOnly).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onStart).not.toHaveBeenCalled();

    await act(async () => {
      findBtn('Create PR & Start')?.click();
    });
    expect(onStart).toHaveBeenCalledWith({
      fixCi: true,
      resolveConflicts: true,
      merge: true,
      mergeMethod: 'auto',
    });

    // Case 2: clean branch with no changes and no PR linked yet -> blocks start
    act(() => {
      root.render(
        withTestI18n(
          <AutoDeliveryDialog
            open
            mode="start"
            prState={{ kind: 'no-pr-no-changes' }}
            onOpenChange={onOpenChange}
            onStart={onStart}
          />,
          testI18n
        )
      );
    });

    const blockedBtn = findBtn('Create changes or a PR first');
    expect(blockedBtn?.disabled).toBe(true);
    await act(async () => {
      blockedBtn?.click();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('allows turning off an active Auto delivery from AutoDeliveryDialog', async () => {
    const onTurnOff = vi.fn();
    const onOpenChange = vi.fn();

    act(() => {
      root.render(
        withTestI18n(
          <AutoDeliveryDialog
            open
            mode="manage"
            openPullRequests={[{ url: 'https://github.com/o/r/pull/1', label: 'o/r#1' }]}
            onOpenChange={onOpenChange}
            onSave={vi.fn()}
            onTurnOff={onTurnOff}
          />,
          testI18n
        )
      );
    });

    expect(document.body.querySelector('[data-auto-delivery-no-pr]')).toBeNull();
    const turnOffBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Turn off')
    );
    expect(turnOffBtn).toBeDefined();
    await act(async () => {
      turnOffBtn?.click();
    });
    expect(onTurnOff).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps the idle-compact row clean and shows detected facts on hover details', async () => {
    const onChange = vi.fn();
    const detection = {
      nativeCompact: 'supported' as const,
      context: { used: 42_000, size: 200_000 },
      promptCache: {
        retention: 'short' as const,
        ttlMs: 300_000,
        warm: true,
        compactedSince: false,
      },
    };
    const renderWith = (props: Parameters<typeof SessionContinuationTweaks>[0]) =>
      act(() => {
        root.render(
          withTestI18n(
            <SessionContinuationTweaks
              value={{
                recoverCapacity: false,
                archiveAfterMerge: false,
                compactWhenIdle: false,
                autoDeliver: false,
              }}
              onChange={onChange}
              compactDetection={detection}
              {...props}
            />,
            testI18n
          )
        );
      });
    renderWith({});
    const row = container.querySelector('[data-session-continuation-tweak="compactWhenIdle"]');
    expect(row?.textContent).not.toContain('已识别 /compact');
    expect(row?.textContent).not.toContain('5m');
    expect(row?.textContent).not.toContain('·');
    const trigger = row?.querySelector<HTMLButtonElement>(
      'button[aria-label="查看空闲压缩配置与识别结果"]'
    );
    expect(trigger).toBeDefined();
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('阈值');
    expect(document.body.textContent).toContain('16万');
    expect(document.body.textContent).toContain('缓存');
    expect(document.body.textContent).toContain('5m（已上报）');
    expect(document.body.textContent).toContain('提前');
    expect(document.body.textContent).toContain('1m');
    expect(document.body.textContent).toContain('上下文');
    expect(document.body.textContent).toContain('4.2万 / 20万');
    expect(document.body.textContent).toContain('/compact');
    expect(document.body.textContent).toContain('可用');
    expect(document.body.textContent).not.toContain('·');
    renderWith({
      value: {
        recoverCapacity: false,
        archiveAfterMerge: false,
        compactWhenIdle: true,
        autoDeliver: false,
      },
      compactWhenIdleOptions: {
        contextTokens: 240_000,
        cacheTtlMs: 300_000,
        leadTimeMs: 60_000,
      },
    });
    const updatedRow = container.querySelector(
      '[data-session-continuation-tweak="compactWhenIdle"]'
    );
    expect(updatedRow?.textContent).toContain('阈值超过上下文窗口');
    expect(updatedRow?.textContent).not.toContain('240K');
  });

  it('disables the idle-compact switch when the Agent does not offer /compact', () => {
    act(() => {
      root.render(
        withTestI18n(
          <SessionContinuationTweaks
            value={{
              recoverCapacity: false,
              archiveAfterMerge: false,
              compactWhenIdle: false,
              autoDeliver: false,
            }}
            onChange={() => {}}
            compactDetection={{ nativeCompact: 'unavailable' }}
          />,
          testI18n
        )
      );
    });
    const row = container.querySelector('[data-session-continuation-tweak="compactWhenIdle"]');
    expect(row?.textContent).toContain('当前 Agent 未提供原生 /compact');
    const toggle = row?.querySelector<HTMLButtonElement>('button[aria-label="空闲时自动压缩"]');
    expect(toggle?.disabled).toBe(true);
  });

  it('formats blocked Auto delivery labels for localized, unknown, and omitted block reasons', () => {
    const localizedI18n = createTestI18n({ language: 'zh-CN' });
    localizedI18n.addResourceBundle('zh-CN', 'translation', {
      'sessions.autoDelivery.state.stalled': '停住了，等你：{{reason}}',
      'sessions.autoDelivery.reason.request_blocked': '请求被阻塞，暂无法下发',
      'sessions.autoDelivery.blockReason.permission_denied': '已失去该会话的编辑权限',
    });
    const t = localizedI18n.t.bind(localizedI18n);

    expect(
      autoDeliveryStatusLabel(
        {
          state: 'stalled',
          reason: 'request_blocked',
          blockReason: 'permission_denied',
          updatedAt: NOW,
        },
        t
      )
    ).toBe('停住了，等你：已失去该会话的编辑权限');

    expect(
      autoDeliveryStatusLabel(
        {
          state: 'stalled',
          reason: 'request_blocked',
          blockReason: 'custom_block_code',
          updatedAt: NOW,
        },
        t
      )
    ).toBe('停住了，等你：请求被阻塞，暂无法下发 (custom_block_code)');

    expect(
      autoDeliveryStatusLabel({ state: 'stalled', reason: 'request_blocked', updatedAt: NOW }, t)
    ).toBe('停住了，等你：请求被阻塞，暂无法下发');

    expect(autoDeliveryStatusLabel({ state: 'pr', updatedAt: NOW }, t)).toBe('等待创建 PR');
    expect(
      autoDeliveryStatusLabel(
        { state: 'pr', prUrl: 'https://github.com/o/r/pull/1', updatedAt: NOW },
        t
      )
    ).toBe('正在将 PR 标记为可审阅');

    localizedI18n.addResourceBundle('zh-CN', 'translation', {
      'sessions.autoDelivery.state.mr': '等待创建 MR',
      'sessions.autoDelivery.state.markingReadyMr': '正在将 MR 标记为可审阅',
      'sessions.autoDelivery.reason.merge_blocked_mr': 'GitLab 要求审查或批准',
      'sessions.autoDelivery.currentMr': '当前 MR',
      'sessions.autoDelivery.state.ready': '已就绪，等你合入',
    });
    expect(autoDeliveryStatusLabel({ state: 'pr', updatedAt: NOW }, t, 'gitlab')).toBe(
      '等待创建 MR'
    );
    expect(
      autoDeliveryStatusLabel(
        {
          state: 'pr',
          prUrl: 'https://gitlab.com/team/app/-/merge_requests/3',
          updatedAt: NOW,
        },
        t
      )
    ).toBe('正在将 MR 标记为可审阅');
    expect(
      autoDeliveryStatusLabel(
        {
          state: 'stalled',
          reason: 'merge_blocked',
          prUrl: 'https://git.corp.internal/gitlab/team/app/-/merge_requests/9',
          updatedAt: NOW,
        },
        t,
        'gitlab'
      )
    ).toBe('停住了，等你：GitLab 要求审查或批准');
    expect(
      autoDeliveryStatusLabel(
        {
          state: 'stalled',
          reason: 'merge_blocked',
          prUrl: 'https://git.corp.internal/team/app/-/merge_requests/9',
          updatedAt: NOW,
        },
        t,
        'github',
        [
          {
            id: 'gitlab:git.corp.internal',
            kind: 'gitlab',
            baseUrl: 'https://git.corp.internal',
            authMode: 'auto',
          },
        ]
      )
    ).toBe('停住了，等你：GitLab 要求审查或批准');
    expect(autoDeliveryStatusLabel({ state: 'ready', updatedAt: NOW }, t)).toBe('已就绪，等你合入');
  });
});

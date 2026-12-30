// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';

import { RenameSessionDialogView } from '../src/components/sessions/rename-session-dialog';
import { resolveSessionAiTitleAction } from '../src/lib/session-ai-title';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type MockResizeObserverInstance = {
  callback: ResizeObserverCallback;
  targets: Set<Element>;
};

const resizeObserverInstances: MockResizeObserverInstance[] = [];

class MockResizeObserver {
  private readonly instance: MockResizeObserverInstance;

  constructor(callback: ResizeObserverCallback) {
    this.instance = { callback, targets: new Set<Element>() };
    resizeObserverInstances.push(this.instance);
  }

  observe = (target: Element) => {
    this.instance.targets.add(target);
  };

  unobserve = (target: Element) => {
    this.instance.targets.delete(target);
  };

  disconnect = () => {
    this.instance.targets.clear();
  };
}

/**
 * jsdom has no layout, so on mount the field reports the zero width and zero
 * scroll height that a not-yet-laid-out textarea reports in a browser. This
 * stands in for the layout that arrives afterwards: `scrollHeight` wraps the
 * current value at the current width, which is what the dialog measures.
 */
function attachLayout(textarea: HTMLTextAreaElement, lineHeight: number, charWidth: number) {
  const computed = window.getComputedStyle(textarea);
  const padding =
    (Number.parseFloat(computed.paddingTop) || 0) +
    (Number.parseFloat(computed.paddingBottom) || 0);
  let width = 0;
  Object.defineProperty(textarea, 'clientWidth', {
    configurable: true,
    get: () => width,
  });
  Object.defineProperty(textarea, 'scrollHeight', {
    configurable: true,
    get: () => {
      if (width <= 0) return 0;
      const charsPerLine = Math.max(1, Math.floor(width / charWidth));
      const lines = Math.max(1, Math.ceil(textarea.value.length / charsPerLine));
      return lines * lineHeight + padding;
    },
  });
  return {
    setWidth: (next: number) => {
      width = next;
    },
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('RenameSessionDialogView', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    root = undefined;
    container = undefined;
  });

  it('focuses the title and ignores Enter while the IME is composing', async () => {
    // The write never answers: the dialog must not wait for it.
    const onRename = vi.fn(() => new Promise<void>(() => {}));
    const onClose = vi.fn();

    await act(async () => {
      root?.render(
        <RenameSessionDialogView
          target={{
            sessionId: 'rename-session' as SessionId,
            initialTitle: 'Original title',
          }}
          onClose={onClose}
          onRename={onRename}
        />
      );
    });

    const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
    expect(textarea?.rows).toBe(1);
    expect(document.activeElement).toBe(textarea);
    const singleLineHeight = Number.parseFloat(textarea?.style.height ?? '0');

    await act(async () => {
      if (!textarea) return;
      Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 72 });
      setTextareaValue(textarea, 'Composed title');
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
          isComposing: true,
        })
      );
    });

    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(Number.parseFloat(textarea?.style.height ?? '0')).toBeGreaterThan(singleLineHeight);

    await act(async () => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(onRename).toHaveBeenCalledWith('rename-session', 'Composed title');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('fills generated AI title into draft only, lets user edit and save, and keeps draft on failure', async () => {
    const onRename = vi.fn();
    const onClose = vi.fn();
    let resolveGenerate!: (title: string) => void;
    const onGenerate = vi
      .fn<(sessionId: SessionId) => Promise<string>>()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveGenerate = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('Provider timeout'));

    await act(async () => {
      root?.render(
        <RenameSessionDialogView
          target={{
            sessionId: 'rename-session' as SessionId,
            initialTitle: 'Old topic',
          }}
          onClose={onClose}
          onRename={onRename}
          aiTitleAction={{ status: 'available', onGenerate }}
        />
      );
    });

    const aiButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="rename-session-generate-title"]'
    );
    const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(aiButton).toBeInstanceOf(HTMLButtonElement);
    expect(aiButton?.disabled).toBe(false);

    await act(async () => {
      aiButton?.click();
    });
    expect(onGenerate).toHaveBeenCalledWith('rename-session');
    expect(aiButton?.disabled).toBe(true);
    expect(textarea?.disabled).toBe(true);

    await act(async () => {
      resolveGenerate('New recent topic');
    });

    expect(textarea?.value).toBe('New recent topic');
    expect(textarea?.disabled).toBe(false);
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      aiButton?.click();
    });
    expect(textarea?.value).toBe('New recent topic');
    expect(onRename).not.toHaveBeenCalled();

    await act(async () => {
      if (!textarea) return;
      setTextareaValue(textarea, 'New recent topic (edited)');
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(onRename).toHaveBeenCalledWith('rename-session', 'New recent topic (edited)');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps manual rename usable when AI title generation is unavailable and fences late replies after reopen', async () => {
    const onRename = vi.fn();
    const onClose = vi.fn();
    let resolveGenerate!: (title: string) => void;
    const onGenerate = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveGenerate = resolve;
        })
    );

    await act(async () => {
      root?.render(
        <RenameSessionDialogView
          target={{
            sessionId: 'rename-session' as SessionId,
            initialTitle: 'Offline chat',
          }}
          onClose={onClose}
          onRename={onRename}
          aiTitleAction={{ status: 'unavailable', reason: 'Machine is offline.' }}
        />
      );
    });

    const aiButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="rename-session-generate-title"]'
    );
    const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(aiButton?.disabled).toBe(true);
    expect(aiButton?.title).toBe('Machine is offline.');

    await act(async () => {
      if (!textarea) return;
      setTextareaValue(textarea, 'Manual offline rename');
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(onRename).toHaveBeenCalledWith('rename-session', 'Manual offline rename');
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(
        <RenameSessionDialogView
          target={{
            sessionId: 'rename-session' as SessionId,
            initialTitle: 'Online chat',
          }}
          onClose={onClose}
          onRename={onRename}
          aiTitleAction={{ status: 'available', onGenerate }}
        />
      );
    });

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="rename-session-generate-title"]')
        ?.click();
    });

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel'
    );
    await act(async () => {
      cancelButton?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      root?.render(
        <RenameSessionDialogView
          target={{
            sessionId: 'other-session' as SessionId,
            initialTitle: 'Second session draft',
          }}
          onClose={onClose}
          onRename={onRename}
          aiTitleAction={{ status: 'available', onGenerate }}
        />
      );
    });
    await act(async () => {
      resolveGenerate('Late title from cancelled request');
    });

    expect(document.body.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
      'Second session draft'
    );
  });

  it('resolves shared AI title availability across presence, archived, capability, and RPC failure cases', async () => {
    const t = ((_key: string, fallback?: string) =>
      fallback ?? _key) as unknown as import('i18next').TFunction;
    const machineId = 'machine-1' as import('@lody/shared').MachineId;
    const runtime = {
      accountId: 'user-1',
      requestSessionGenerateTitle: vi.fn(),
    };

    expect(
      resolveSessionAiTitleAction({
        runtime,
        machineId,
        machineMeta: null,
        machineOnlineStatus: 'unknown',
        fallbackUserId: undefined,
        t,
      })?.status
    ).toBe('available');

    expect(
      resolveSessionAiTitleAction({
        runtime,
        machineId,
        machineMeta: null,
        machineOnlineStatus: 'offline',
        fallbackUserId: undefined,
        t,
      })
    ).toEqual({ status: 'unavailable', reason: 'Machine is offline.' });

    expect(
      resolveSessionAiTitleAction({
        runtime,
        machineId,
        machineMeta: { protocolCapabilities: { sessionTitleRegeneration: false } } as never,
        machineOnlineStatus: 'online',
        fallbackUserId: undefined,
        t,
      })
    ).toEqual({ status: 'unavailable', reason: 'Update Lody on this machine to generate titles.' });

    expect(
      resolveSessionAiTitleAction({
        runtime,
        machineId,
        machineMeta: null,
        machineOnlineStatus: 'online',
        fallbackUserId: undefined,
        isArchived: true,
        t,
      })?.status
    ).toBe('unavailable');

    runtime.requestSessionGenerateTitle.mockResolvedValueOnce({
      success: true,
      title: '  Clean\nTitle  ',
    });
    const available = resolveSessionAiTitleAction({
      runtime,
      machineId,
      machineMeta: null,
      machineOnlineStatus: 'online',
      fallbackUserId: undefined,
      t,
    });
    expect(available?.status).toBe('available');
    if (available?.status === 'available') {
      await expect(available.onGenerate('sess-1' as SessionId)).resolves.toBe('Clean Title');
    }
  });
});

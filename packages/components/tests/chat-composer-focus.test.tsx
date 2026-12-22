// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionMentionItems: () => [],
}));

vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

import { ChatComposer } from '../src/components/chat/chat-composer';
import { initI18n } from '../src/i18n';
import { commands } from '../src/lib/commands';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('ChatComposer focus', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query === '(pointer: fine)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }))
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('hides the focus shortcut until the agent switch banner is dismissed', async ({
    onTestFinished,
  }) => {
    onTestFinished(
      commands.register({
        id: 'session.focusInput',
        title: 'Focus input',
        keybindings: ['Ctrl+l'],
        run: () => {},
      })
    );
    const render = (switching: boolean) =>
      act(async () => {
        root.render(
          <ChatComposer
            promptValue=""
            onPromptChange={() => {}}
            headerStrip={switching && <button>Revert</button>}
          />
        );
      });
    const hint = () => container.querySelector('[title="Press Ctrl+L to focus"]');

    await render(true);
    expect(hint()).toBeNull();
    await render(false);
    expect(hint()).not.toBeNull();
  });

  it('does not steal focus from an embedded input', async () => {
    const promptRef = createRef<HTMLTextAreaElement>();
    const customInputRef = createRef<HTMLInputElement>();

    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptRef,
          promptValue: '',
          onPromptChange: () => undefined,
          focusOnContainerClick: true,
          footerSelector: createElement('input', {
            ref: customInputRef,
            'aria-label': 'custom-input',
          }),
        })
      );
    });

    const input = customInputRef.current;
    expect(input).not.toBeNull();

    await act(async () => {
      input?.focus();
      input?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(promptRef.current);
  });
});

describe('ChatComposer image attachment peek', () => {
  let root: Root;
  let container: HTMLDivElement;

  const drainFrames = () =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  const peekImage = () => document.body.querySelector<HTMLImageElement>('img[alt="Image preview"]');

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptValue: '',
          onPromptChange: () => undefined,
          imageItems: [
            {
              id: 'image-1',
              name: 'mockup.png',
              previewUrl: 'blob:mockup',
              status: 'uploaded',
              progress: 100,
            },
          ],
        })
      );
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('opens a non-modal card beside the thumbnail and closes it on Escape', async () => {
    const thumbnail = container.querySelector<HTMLButtonElement>('button[aria-label="mockup.png"]');
    expect(thumbnail).not.toBeNull();
    expect(peekImage()).toBeNull();

    await act(async () => {
      thumbnail!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await drainFrames();

    const image = peekImage();
    expect(image?.getAttribute('src')).toBe('blob:mockup');
    expect(thumbnail!.getAttribute('aria-expanded')).toBe('true');
    // A peek, not a lightbox: nothing modal covers the draft.
    expect(document.body.querySelector('[aria-modal="true"]')).toBeNull();
    expect(image!.parentElement?.textContent).toContain('mockup.png');

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    await drainFrames();

    expect(thumbnail!.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('ChatComposer draft attachments', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders a single pending-upload label for draft file and image cards', async () => {
    const onFileRemove = vi.fn();
    const onFileRetry = vi.fn();

    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptValue: '',
          onPromptChange: () => undefined,
          imageItems: [
            {
              id: 'img-draft',
              name: 'mockup.png',
              previewUrl: 'blob:mockup',
              status: 'draft',
              progress: 0,
            },
          ],
          fileItems: [
            {
              id: 'file-draft',
              name: '6e75228a05aac516.mp4',
              sizeLabel: '12.4 MB',
              status: 'draft',
              progress: 0,
            },
            {
              id: 'file-failed',
              name: 'broken.zip',
              sizeLabel: '4.0 MB',
              status: 'failed',
              progress: 0,
              error: 'Upload failed',
            },
          ],
          onFileRemove,
          onFileRetry,
        })
      );
    });

    const draftMatches = (container.textContent ?? '').match(/Waiting to upload/g) ?? [];
    // One for the draft image card, one for the draft file card — never duplicated.
    expect(draftMatches).toHaveLength(2);

    const draftCard = container.querySelector<HTMLDivElement>('[title="6e75228a05aac516.mp4"]');
    expect(draftCard).not.toBeNull();
    expect(draftCard?.textContent).toContain('6e75228a05aac516.mp4');
    expect(draftCard?.textContent).toContain('MP4 · Waiting to upload');

    const removeButton = draftCard?.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove attachment"]'
    );
    expect(removeButton).not.toBeNull();
    await act(async () => {
      removeButton?.click();
    });
    expect(onFileRemove).toHaveBeenCalledWith('file-draft');

    const retryButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry upload"]'
    );
    expect(retryButton).not.toBeNull();
    await act(async () => {
      retryButton?.click();
    });
    expect(onFileRetry).toHaveBeenCalledWith('file-failed');
  });
});

/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotInboxAttachment, SessionId } from '@lody/shared';
import { BotAttachmentList } from '../src/components/bot/bot-attachment-list';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sessionId = 'sess-1' as SessionId;

describe('BotAttachmentList', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const active = root;
    root = null;
    try {
      if (active) await act(async () => active.unmount());
    } finally {
      container?.remove();
      container = null;
      vi.restoreAllMocks();
    }
  });

  it('renders safe links as clickable and session refs as non-navigating chips', async () => {
    const onOpenLink = vi.fn(() => true);
    const attachments: BotInboxAttachment[] = [
      { label: 'Screenshot', ref: 'image:img-1', kind: 'image' },
      { label: 'Test plan', ref: 'file:file-1', kind: 'file' },
      { label: 'PR', ref: 'https://github.com/LodyAI/Lody/pull/1', kind: 'link' },
    ];
    await act(async () => {
      root!.render(
        <BotAttachmentList
          attachments={attachments}
          sessionId={sessionId}
          onOpenLink={onOpenLink}
        />
      );
    });
    const items = container!.querySelectorAll('[data-bot-attachment]');
    expect(items).toHaveLength(3);
    expect(items[0]?.tagName).toBe('SPAN');
    expect(items[1]?.tagName).toBe('SPAN');
    expect(items[2]?.tagName).toBe('BUTTON');
    expect(items[0]?.textContent).toContain('Screenshot');
    await act(async () => {
      (items[2] as HTMLButtonElement).click();
    });
    expect(onOpenLink).toHaveBeenCalledWith('https://github.com/LodyAI/Lody/pull/1', 'PR');
    expect(container!.textContent).not.toContain('file:file-1');
  });

  it('opens resolvable session refs through onOpenAttachment', async () => {
    const onOpenAttachment = vi.fn(() => true);
    const attachments: BotInboxAttachment[] = [
      { label: 'Screenshot', ref: 'image:img-1', kind: 'image' },
      { label: 'Missing file', ref: 'file:file-missing', kind: 'file' },
    ];
    await act(async () => {
      root!.render(
        <BotAttachmentList
          attachments={attachments}
          sessionId={sessionId}
          resolvableRefs={new Set(['image:img-1'])}
          onOpenAttachment={onOpenAttachment}
        />
      );
    });
    const items = container!.querySelectorAll('[data-bot-attachment]');
    expect(items[0]?.tagName).toBe('BUTTON');
    expect(items[1]?.tagName).toBe('SPAN');
    await act(async () => {
      (items[0] as HTMLButtonElement).click();
    });
    expect(onOpenAttachment).toHaveBeenCalledWith(attachments[0]);
  });

  it('renders nothing for an empty attachment list', async () => {
    await act(async () => {
      root!.render(<BotAttachmentList attachments={[]} sessionId={sessionId} />);
    });
    expect(container!.querySelector('[data-bot-attachment-list]')).toBeNull();
  });

  it('renders collapsible media tray with resolved image/recording tiles and opens Lightbox & video modals', async () => {
    const attachments: BotInboxAttachment[] = [
      { label: 'After screenshot', ref: 'image:img-1', kind: 'image' },
      { label: 'Test recording', ref: 'file:rec-1', kind: 'recording' },
      { label: 'Design doc', ref: 'https://example.com/spec', kind: 'link' },
    ];
    const resolvedMediaUrls = new Map<string, string>([
      ['image:img-1', 'blob:https://lody.local/img-1'],
      ['file:rec-1', 'blob:https://lody.local/rec-1'],
    ]);

    await act(async () => {
      root!.render(
        <BotAttachmentList
          attachments={attachments}
          sessionId={sessionId}
          showPreviews
          collapsible
          resolvedMediaUrls={resolvedMediaUrls}
        />
      );
    });

    const toggle = container!.querySelector(
      '[data-bot-attachment-tray-toggle]'
    ) as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    const imgTile = container!.querySelector(
      '[data-bot-attachment-media="image"]'
    ) as HTMLButtonElement | null;
    const videoTile = container!.querySelector(
      '[data-bot-attachment-media="recording"]'
    ) as HTMLButtonElement | null;
    expect(imgTile?.querySelector('img')?.getAttribute('src')).toBe(
      'blob:https://lody.local/img-1'
    );
    expect(videoTile?.querySelector('video')?.getAttribute('src')).toBe(
      'blob:https://lody.local/rec-1'
    );

    // Clicking the recording tile opens the built-in video Lightbox modal.
    await act(async () => {
      videoTile!.click();
    });
    const videoModal = document.body.querySelector('[data-bot-attachment-lightbox="recording"]');
    expect(videoModal).not.toBeNull();
    expect(videoModal?.querySelector('video')?.hasAttribute('controls')).toBe(true);

    // Collapsing the tray hides media tiles while keeping the toggle pill visible.
    await act(async () => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container!.querySelector('[data-bot-attachment-media-grid]')).toBeNull();
  });
});

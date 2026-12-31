// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LodyAgentSpotlightDialog } from '../src/components/feature-spotlight';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Lody Agent spotlight', () => {
  it('names no provider, and every way out answers', async () => {
    await initI18n('en');
    let configured = 0;
    const openChanges: boolean[] = [];
    await act(async () =>
      root.render(
        <TestCloudPlatformProvider>
          <LodyAgentSpotlightDialog
            open
            onOpenChange={(next) => openChanges.push(next)}
            onConfigure={() => {
              configured += 1;
            }}
          />
        </TestCloudPlatformProvider>
      )
    );

    const dialog = document.body.querySelector('[data-lody-dialog-content]')!;
    expect(dialog.textContent).not.toMatch(/claude|chatgpt|gpt|openai|anthropic|deepseek/i);
    const button = (name: string) =>
      [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (candidate) =>
          candidate.textContent?.trim() === name || candidate.getAttribute('aria-label') === name
      );
    await act(async () => button('Set up Lody Agent')?.click());
    expect(configured).toBe(1);
    await act(async () => button('Later')?.click());
    await act(async () => button('Close')?.click());
    expect(openChanges).toEqual([false, false]);
  });
});

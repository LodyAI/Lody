/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationLoadFailed } from '../src/components/ai-gui/conversation-sync-placeholders';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('disables Retry while a retry runs and allows another after it fails', async () => {
  const attempt = Promise.withResolvers<void>();
  const onRetry = vi.fn(() => attempt.promise);
  await act(async () => root.render(<ConversationLoadFailed onRetry={onRetry} />));
  const button = container.querySelector('button')!;

  await act(async () => button.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);

  await act(async () => attempt.reject(new Error('still unavailable')));
  expect(button.disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/toast', () => ({ toast: { error: toastError, dismiss: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

import { LocalProjectNameField } from '../src/components/local-projects/local-project-name-field';

let root: Root;
let container: HTMLElement;
let stored: string;
let fail: Error | null;

function Host() {
  const [name, setName] = useState('app');
  stored = name;
  return (
    <LocalProjectNameField
      project={{ name, rootPath: 'C:\\work\\app' }}
      onRename={async (next) => {
        if (fail) throw fail;
        setName(next);
      }}
    />
  );
}

const input = () => container.querySelector('input')!;
async function type(value: string, key: 'Enter' | 'Escape') {
  await act(async () => {
    input().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(async () => {
  fail = null;
  toastError.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Host />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('saves a trimmed name, drops an edit on Escape and restores the folder name when emptied', async () => {
  await type('  My   app ', 'Enter');
  expect(stored).toBe('My app');
  await type('Other', 'Escape');
  expect([stored, input().value]).toEqual(['My app', 'My app']);
  await type('', 'Enter');
  expect([stored, input().value]).toEqual(['app', 'app']);
});

it('rolls back a failed rename and offers it again', async () => {
  fail = new Error('gone');
  await type('My app', 'Enter');
  expect(input().value).toBe('app');
  const { action } = toastError.mock.calls[0]![1] as { action: { onClick: () => void } };
  fail = null;
  await act(async () => action.onClick());
  expect(input().value).toBe('My app');
});

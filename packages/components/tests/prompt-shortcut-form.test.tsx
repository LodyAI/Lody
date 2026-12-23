import {
  hasDistinctPromptName,
  PromptShortcutsList,
} from '../src/components/settings/prompt-shortcuts-setting';
import { projectShortcutIndex } from '@lody/shared/prompt-shortcuts';
// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import type { PromptShortcut } from '@lody/shared/prompt-shortcuts/model';
import { PromptShortcutForm } from '../src/components/settings/prompt-shortcut-form';
import { initI18n } from '../src/i18n';

const shortcut = (overrides: Partial<PromptShortcut> = {}): PromptShortcut => ({
  v: 1,
  id: 'shortcut-1',
  workspaceId: 'workspace-1',
  ownerUserId: 'user-1',
  name: 'Review PR',
  slug: 'review-pr',
  prompt: 'Review the current diff.',
  mentions: [],
  scope: {},
  revision: 'rev-1',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const RULE_TEXT = 'Lowercase letters, numbers and dashes';

describe('PromptShortcutForm command field', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  const renderForm = async (
    initial: PromptShortcut,
    isNew = false,
    onSave: (value: PromptShortcut) => Promise<void> = vi.fn(async () => {})
  ) => {
    await act(async () => {
      root?.render(
        <PromptShortcutForm
          initial={initial}
          options={{ projects: [], machines: [], providers: [] }}
          saving={false}
          isNew={isNew}
          onSave={onSave}
          onCancel={vi.fn()}
        />
      );
    });
  };

  const slugInput = () => {
    const input = document.body.querySelector<HTMLInputElement>('#shortcut-slug');
    if (!input) throw new Error('shortcut command field missing');
    return input;
  };

  const type = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const warningVisible = () =>
    Array.from(document.body.querySelectorAll('div')).some((el) =>
      el.textContent?.includes(RULE_TEXT)
    );

  it('shows owned encrypted prompts as read-only and exposes no guest mutation actions', async () => {
    await act(async () =>
      root?.render(
        <PromptShortcutsList
          entries={[projectShortcutIndex(shortcut(), 'body')]}
          currentUserId="user-1"
          loading={false}
          busy={false}
          canCreate={false}
          onCreate={() => {
            throw new Error('guest create');
          }}
          onOpen={() => {}}
          onDelete={() => {
            throw new Error('guest delete');
          }}
        />
      )
    );
    expect(container?.textContent).toContain('Read-only');
    expect(container?.querySelector('[aria-label="Edit"]')).toBeNull();
    expect(container?.querySelector('[aria-label="Delete Prompt"]')).toBeNull();
    const create = [...container!.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('New Prompt')
    );
    expect(create?.disabled).toBe(true);
    expect(container?.querySelector('[aria-label="View"]')).not.toBeNull();
  });

  it('sorts rows by slug, leads with /command, and elides matching names while keeping distinct ones', async () => {
    const entries = [
      projectShortcutIndex(shortcut({ id: '1', name: '主动完成任务', slug: 'gogogo' }), 'b1'),
      projectShortcutIndex(shortcut({ id: '2', name: 'Fact Check', slug: 'fact-check' }), 'b2'),
      projectShortcutIndex(
        shortcut({
          id: '3',
          name: 'Excalidraw 仙人',
          slug: 'excalidraw',
          description: '画成一张真正的 Excalidraw 示意图',
        }),
        'b3'
      ),
      projectShortcutIndex(shortcut({ id: '4', name: 'any-ui', slug: 'any-ui' }), 'b4'),
      projectShortcutIndex(shortcut({ id: '5', name: 'CTFer', slug: 'ctfer' }), 'b5'),
      projectShortcutIndex(
        shortcut({ id: '6', name: 'Team standup summary', slug: 'standup' }),
        'b6'
      ),
    ];

    expect(hasDistinctPromptName('any-ui', 'any-ui')).toBe(false);
    expect(hasDistinctPromptName('Fact Check', 'fact-check')).toBe(false);
    expect(hasDistinctPromptName('CTFer', 'ctfer')).toBe(false);
    expect(hasDistinctPromptName('Excalidraw 仙人', 'excalidraw')).toBe(true);
    expect(hasDistinctPromptName('主动完成任务', 'gogogo')).toBe(true);

    await act(async () =>
      root?.render(
        <PromptShortcutsList
          entries={entries}
          currentUserId="user-1"
          loading={false}
          busy={false}
          canCreate
          onCreate={vi.fn()}
          onOpen={vi.fn()}
          onDelete={vi.fn()}
        />
      )
    );

    const rowButtons = [...container!.querySelectorAll('button[aria-label="Edit"]')];
    const rowTexts = rowButtons.map((button) => button.textContent ?? '');
    expect(rowTexts).toHaveLength(6);
    expect(rowTexts[0]).toContain('/any-ui');
    expect(rowTexts[0]).not.toContain('any-uiReview');
    expect(rowTexts[1]).toContain('/ctfer');
    expect(rowTexts[1]).not.toContain('CTFer');
    expect(rowTexts[2]).toContain('/excalidraw');
    expect(rowTexts[2]).toContain('Excalidraw 仙人');
    expect(rowTexts[2]).toContain('画成一张真正的 Excalidraw 示意图');
    expect(rowTexts[2]?.indexOf('/excalidraw')).toBeLessThan(
      rowTexts[2]!.indexOf('Excalidraw 仙人')
    );
    expect(rowTexts[2]?.indexOf('Excalidraw 仙人')).toBeLessThan(
      rowTexts[2]!.indexOf('画成一张真正的 Excalidraw 示意图')
    );
    expect(rowTexts[3]).toContain('/fact-check');
    expect(rowTexts[3]).not.toContain('Fact Check');
    expect(rowTexts[4]).toContain('/gogogo');
    expect(rowTexts[4]).toContain('主动完成任务');
    expect(rowTexts[5]).toContain('/standup');
    expect(rowTexts[5]).toContain('Team standup summary');
  });

  it('renders an out-of-scope badge when a dependency mismatches scope and omits scope container when unscoped', async () => {
    const unscoped = projectShortcutIndex(
      shortcut({ id: '1', name: 'Review PR', slug: 'review-pr', scope: {} }),
      'b1'
    );
    const conflicting = projectShortcutIndex(
      shortcut({
        id: '2',
        name: 'Check repo',
        slug: 'check-repo',
        scope: { project: { kind: 'github', repository: 'lody-dev/lody' } },
        mentions: [
          {
            start: 0,
            end: 8,
            label: '@main.ts',
            target: {
              kind: 'file',
              project: { kind: 'github', repository: 'lody-dev/site' },
              path: 'main.ts',
            },
          },
        ],
      }),
      'b2'
    );

    await act(async () =>
      root?.render(
        <PromptShortcutsList
          entries={[unscoped, conflicting]}
          options={{
            projects: [
              { value: { kind: 'github', repository: 'lody-dev/lody' }, label: 'lody-dev/lody' },
            ],
            machines: [],
            providers: [],
          }}
          currentUserId="user-1"
          loading={false}
          busy={false}
          canCreate
          onCreate={vi.fn()}
          onOpen={vi.fn()}
          onDelete={vi.fn()}
        />
      )
    );

    const rowButtons = [...container!.querySelectorAll('button[aria-label="Edit"]')];
    expect(rowButtons[0]?.textContent).toContain('/check-repo');
    expect(rowButtons[0]?.querySelector('[aria-label="Applies to"]')?.textContent).toContain(
      'lody-dev/lody'
    );
    expect(rowButtons[0]?.textContent).toContain('A reference is outside this scope');
    expect(rowButtons[1]?.textContent).toContain('/review-pr');
    expect(rowButtons[1]?.querySelector('[aria-label="Applies to"]')).toBeNull();
    expect(rowButtons[1]?.textContent).not.toContain('A reference is outside this scope');
  });

  it('keeps a mid-token dash while typing a command', async () => {
    await renderForm(shortcut());
    const input = slugInput();
    for (const draft of ['a', 'a-', 'a-b']) {
      await type(input, draft);
    }
    expect(input.value).toBe('a-b');
    expect(warningVisible()).toBe(false);
  });

  it('warns over an invalid command without resetting the field', async () => {
    await renderForm(shortcut());
    const input = slugInput();
    await type(input, 'bad slug');
    expect(input.value).toBe('bad slug');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(warningVisible()).toBe(true);

    // Leaving the field neither clears the draft nor the warning.
    await act(async () => {
      input.dispatchEvent(new FocusEvent('blur'));
    });
    expect(input.value).toBe('bad slug');
    expect(warningVisible()).toBe(true);

    // A valid draft dismisses the warning on its own.
    await type(input, 'a-b');
    expect(warningVisible()).toBe(false);
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('does not warn on an untouched new Shortcut still following the name', async () => {
    await renderForm(shortcut({ name: '', slug: '', prompt: '' }), true);
    const input = slugInput();
    expect(input.value).toBe('');
    expect(warningVisible()).toBe(false);

    const nameInput = document.body.querySelector<HTMLInputElement>('#shortcut-name');
    if (!nameInput) throw new Error('shortcut name field missing');
    await type(nameInput, 'My Command');
    expect(input.value).toBe('my-command');
    expect(warningVisible()).toBe(false);
  });

  it('keeps an unnamed Prompt unsaved and says so beside the name', async () => {
    const saved: PromptShortcut[] = [];
    await renderForm(shortcut({ name: '', slug: 'draft' }), true, async (value) => {
      saved.push(value);
    });
    const form = document.body.querySelector('form');
    if (!form) throw new Error('shortcut form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const nameInput = document.body.querySelector<HTMLInputElement>('#shortcut-name');
    expect(saved).toEqual([]);
    expect(nameInput?.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'Give this Prompt a name.'
    );

    await type(nameInput!, 'Draft');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(saved.map((value) => value.name)).toEqual(['Draft']);
  });

  it('reveals name error on blur when empty and focuses invalid command on submit', async () => {
    const saved: PromptShortcut[] = [];
    await renderForm(shortcut({ name: '', slug: '', prompt: '' }), true, async (value) => {
      saved.push(value);
    });
    const nameInput = document.body.querySelector<HTMLInputElement>('#shortcut-name')!;
    const commandInput = slugInput();

    expect(document.body.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();

    // Blurring an empty name shows the inline error immediately.
    await act(async () => {
      nameInput.focus();
      nameInput.blur();
    });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'Give this Prompt a name.'
    );

    // Entering a non-ASCII name leaves slug empty; submitting focuses the command field instead of failing with a generic error.
    await type(nameInput, '代码审查');
    expect(commandInput.value).toBe('');
    const form = document.body.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(saved).toEqual([]);
    expect(commandInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(commandInput);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps auto-deriving slash command from name after blurring an untouched empty command field', async () => {
    await renderForm(shortcut({ name: '', slug: '', prompt: '' }), true);
    const nameInput = document.body.querySelector<HTMLInputElement>('#shortcut-name')!;
    const commandInput = slugInput();

    await act(async () => {
      commandInput.focus();
      commandInput.blur();
    });
    expect(commandInput.getAttribute('aria-invalid')).toBe('true');

    await type(nameInput, 'Code Review');
    expect(commandInput.value).toBe('code-review');
    expect(commandInput.getAttribute('aria-invalid')).toBeNull();
    expect(warningVisible()).toBe(false);
  });
});

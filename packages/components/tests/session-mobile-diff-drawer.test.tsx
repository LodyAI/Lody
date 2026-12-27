/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initI18n } from '../src/i18n';
import {
  SessionMobileDiffDrawer,
  type MobileDiffView,
} from '../src/components/sessions/session-mobile-diff-drawer';
import type { SessionChangesSidebarProps } from '../src/components/sessions/session-changes-sidebar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entries = [
  { filePath: 'src/setup.ts', add: 26, del: 21 },
  { filePath: 'docs/setup.md', add: 30, del: 0 },
  { filePath: 'tests/setup.test.ts', add: 16, del: 0 },
];
const paths = entries.map((entry) => entry.filePath);

describe('mobile changes navigation', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (
    view: MobileDiffView,
    options: {
      changes?: Partial<SessionChangesSidebarProps>;
      children?: ReactNode;
      onBack?: () => void;
      onOpenChange?: (open: boolean) => void;
    } = {}
  ) => {
    act(() =>
      root.render(
        <SessionMobileDiffDrawer
          open
          onOpenChange={options.onOpenChange ?? (() => {})}
          view={view}
          onBackToFiles={options.onBack ?? (() => {})}
          changes={{
            ready: true,
            synced: true,
            changeEntries: entries,
            changeFilePaths: paths,
            onOpenChangesDiff: () => {},
            ...options.changes,
          }}
        >
          {options.children ?? <textarea aria-label="Draft comment" />}
        </SessionMobileDiffDrawer>
      )
    );
  };
  const button = (text: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.trim() === text
    )!;

  it.each([
    { add: 12, del: 0, expected: '+12' },
    { add: 0, del: 7, expected: '−7' },
    { add: 0, del: 0, expected: '' },
  ])(
    'shows only nonzero counts for +$add −$del in both lists and their totals',
    ({ add, del, expected }) => {
      const filePath = 'docs/guide.md';
      render('files', {
        changes: { changeEntries: [{ filePath, add, del }], changeFilePaths: [filePath] },
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('1 file' + expected);
      expect(dialog.textContent).not.toMatch(/[+−-]0/);
      expect(dialog.querySelector('button[title="docs/guide.md"]')?.textContent).toContain(
        'docs/' + expected
      );
      expect(dialog.querySelector('button[aria-expanded]')?.textContent).toBe('Docs1' + expected);
      act(() => button('Files').click());
      expect(button('Files').getAttribute('aria-pressed')).toBe('true');
      expect(dialog.textContent).not.toMatch(/[+−-]0/);
      const tree = dialog.querySelector('[role="tree"]')!;
      expect(tree.textContent).toContain('guide.md' + expected);
    }
  );

  it('names the drawer once and navigates from the selected file back to the list and out', () => {
    let selected: string | undefined;
    let open = true;
    const options = {
      changes: {
        onOpenChangesDiff: (filePath: string) => {
          selected = filePath;
        },
      },
      onBack: () => {
        selected = undefined;
      },
      onOpenChange: (next: boolean) => {
        open = next;
      },
    };
    render('files', options);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent?.match(/Changes/g)).toHaveLength(1);
    expect(dialog.textContent).toContain('3 files+72−21');
    expect(dialog.textContent).not.toMatch(/[+−-]0/);
    act(() => dialog.querySelector<HTMLButtonElement>('button[title="docs/setup.md"]')!.click());
    expect(selected).toBe('docs/setup.md');
    render('diff', options);
    act(() => button('Back').click());
    expect(selected).toBeUndefined();
    render('files-with-diff', options);
    expect(button('Types').closest('[inert]')).toBeNull();
    act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(open).toBe(false);
  });

  it('keeps the diff draft and chosen list mode while returning between levels', () => {
    render('files');
    act(() => button('Files').click());
    render('diff');
    const draft = document.querySelector<HTMLTextAreaElement>('textarea')!;
    draft.value = 'Keep this comment';
    render('files-with-diff');
    expect(document.querySelector('textarea')).toBe(draft);
    expect(draft.value).toBe('Keep this comment');
    expect(draft.closest('[inert]')).not.toBeNull();
    expect(document.querySelector('[role="tree"]')).not.toBeNull();
    render('diff');
    expect(document.querySelector('textarea')).toBe(draft);
    expect(draft.closest('[inert]')).toBeNull();
  });

  it('keeps missing stats unknown and retains the existing loading/error states', () => {
    render('files', { changes: { changeEntries: [{ filePath: 'src/setup.ts' }] } });
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('--');
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toContain('+0');
    render('files', { changes: { ready: false } });
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Loading changes');
    render('files', { changes: { unavailableMessage: 'Owner machine unavailable' } });
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'Owner machine unavailable'
    );
  });

  it('opens a direct diff without adding a file-list step', () => {
    act(() =>
      root.render(
        <SessionMobileDiffDrawer
          open
          onOpenChange={() => {}}
          changes={{
            ready: true,
            synced: true,
            changeEntries: entries,
            changeFilePaths: paths,
            onOpenChangesDiff: () => {},
          }}
        >
          <textarea aria-label="Direct diff comment" />
        </SessionMobileDiffDrawer>
      )
    );
    expect(document.querySelector('textarea')!.closest('[inert]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toContain('Types');
    expect(button('Back')).toBeUndefined();
  });
});

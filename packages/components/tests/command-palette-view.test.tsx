// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CommandPaletteView,
  type PaletteResult,
} from '../src/components/commands/command-palette-view';
import { createTestI18n } from './test-i18n';
import {
  buildCommandPaletteResults,
  formatSearchCoverage,
} from '../src/components/commands/command-palette';
import { fuzzyMatchRanges } from '../src/components/commands/fuzzy-match';
import {
  clearCommandPaletteReturnFocus,
  getCommandPaletteReturnFocus,
  setCommandPaletteOpen,
  type Command,
} from '../src/lib/commands';
import type { SessionListEntry } from '../src/lib/session-visibility';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS = {
  placeholder: 'Search',
  empty: 'Nothing here',
  emptyTitle: 'No matching results',
  emptyForQuery: (query: string) => `No commands or chats match “${query}”.`,
  clearSearch: 'Clear search',
  navigate: 'Navigate',
  select: 'Select',
  close: 'Close',
};

describe('CommandPaletteView', () => {
  let root: Root;
  let container: HTMLDivElement;
  const ran: string[] = [];
  const openChanges: boolean[] = [];

  const result = (key: string, group?: string): PaletteResult => ({
    kind: 'command',
    key,
    title: key,
    subtitle: null,
    shortcut: null,
    group,
    run: () => ran.push(key),
  });

  const render = async (results: PaletteResult[]) => {
    await act(async () => {
      root.render(
        createElement(CommandPaletteView, {
          open: true,
          onOpenChange: (open: boolean) => openChanges.push(open),
          query: '',
          onQueryChange: () => undefined,
          results,
          labels: LABELS,
        })
      );
    });
  };

  function StatefulPalette({ results }: { results: PaletteResult[] }) {
    const [open, setOpen] = useState(true);
    return createElement(CommandPaletteView, {
      open,
      onOpenChange: setOpen,
      query: '',
      onQueryChange: () => {},
      results,
      labels: LABELS,
    });
  }

  const selectedTitle = () =>
    document.body.querySelector('[cmdk-item][aria-selected="true"]')?.textContent;
  const press = async (key: string) => {
    const input = document.body.querySelector<HTMLInputElement>('[cmdk-input]')!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  };
  const pressOnDialogSurface = async (key: string, isComposing = false) => {
    const dialog = document.body.querySelector<HTMLElement>('[data-lody-dialog-content]')!;
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing }));
    });
  };

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined;
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    ran.length = 0;
    openChanges.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    setCommandPaletteOpen(false);
    clearCommandPaletteReturnFocus();
  });

  it('moves the highlight with the arrow keys and runs the highlighted row on Enter', async () => {
    await render([
      result('back', 'Navigation'),
      result('new', 'Session'),
      result('pin', 'Session'),
    ]);
    expect(selectedTitle()).toBe('back');
    await press('ArrowDown');
    await press('ArrowDown');
    expect(selectedTitle()).toBe('pin');
    await press('Enter');
    expect(ran).toEqual(['pin']);
  });

  it('closes on Escape but lets an active IME composition handle Escape first', async () => {
    await act(async () => {
      root.render(createElement(StatefulPalette, { results: [result('back')] }));
    });

    const input = document.body.querySelector<HTMLInputElement>('[cmdk-input]')!;
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    await pressOnDialogSurface('Escape', true);
    expect(document.body.querySelector('[cmdk-input]')).not.toBeNull();
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

    await pressOnDialogSurface('Escape');
    expect(document.body.querySelector('[cmdk-input]')).toBeNull();
  });

  it('echoes the search query in the empty state, keeps aria-controls mounted, and clears + refocuses input', async () => {
    function SearchablePalette() {
      const [query, setQuery] = useState('zzznomatch');
      return createElement(CommandPaletteView, {
        open: true,
        onOpenChange: () => {},
        query,
        onQueryChange: setQuery,
        results: query.trim() ? [] : [result('New Chat', 'Session')],
        labels: LABELS,
      });
    }

    await act(async () => {
      root.render(createElement(SearchablePalette));
    });

    const inputBeforeClear = document.body.querySelector<HTMLInputElement>('[cmdk-input]')!;
    const controlsId = inputBeforeClear.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)).not.toBeNull();

    const empty = document.body.querySelector<HTMLElement>('[data-testid="command-palette-empty"]');
    expect(empty).not.toBeNull();
    expect(empty?.getAttribute('role')).toBe('status');
    expect(empty?.textContent).toContain('No matching results');
    expect(empty?.textContent).toContain('No commands or chats match “zzznomatch”.');

    const inlineClearBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="command-palette-input-clear"]'
    )!;
    expect(inlineClearBtn).not.toBeNull();

    const clearBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="command-palette-clear-search"]'
    )!;
    expect(clearBtn.textContent).toBe('Clear search');

    // Enter on the empty-state Clear button must not be default-prevented by Cmdk.
    const emptyEnterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      clearBtn.focus();
      clearBtn.dispatchEvent(emptyEnterEvent);
    });
    expect(emptyEnterEvent.defaultPrevented).toBe(false);

    await act(async () => {
      clearBtn.click();
    });

    const input = document.body.querySelector<HTMLInputElement>('[cmdk-input]')!;
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(document.body.querySelector('[data-testid="command-palette-empty"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="command-palette-input-clear"]')).toBeNull();
    expect(selectedTitle()).toBe('New Chat');
  });

  it('does not let Cmdk hijack Enter on the inline clear button to run the highlighted row', async () => {
    function FilteredPalette() {
      const [query, setQuery] = useState('new');
      return createElement(CommandPaletteView, {
        open: true,
        onOpenChange: () => {},
        query,
        onQueryChange: setQuery,
        results: [result('New Chat', 'Session')],
        labels: LABELS,
      });
    }

    await act(async () => {
      root.render(createElement(FilteredPalette));
    });

    const inlineClearBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="command-palette-input-clear"]'
    )!;
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      inlineClearBtn.focus();
      inlineClearBtn.dispatchEvent(enterEvent);
    });

    expect(enterEvent.defaultPrevented).toBe(false);
    expect(ran).toEqual([]);
  });

  it('restores focus to composer on Esc, yields focus to executed commands, and still restores on subsequent Esc', async () => {
    const composerTextarea = document.createElement('textarea');
    const settingsInput = document.createElement('input');
    document.body.append(composerTextarea, settingsInput);
    composerTextarea.focus();
    expect(document.activeElement).toBe(composerTextarea);

    let setOpenRef: ((next: boolean) => void) | null = null;
    function ControlledPalette() {
      const [open, setOpen] = useState(false);
      setOpenRef = setOpen;
      return createElement(CommandPaletteView, {
        open,
        onOpenChange: setOpen,
        query: '',
        onQueryChange: () => {},
        results: [
          {
            kind: 'command',
            key: 'settings',
            title: 'Open Settings',
            subtitle: null,
            shortcut: null,
            group: 'Workspace',
            run: () => {
              setOpen(false);
              settingsInput.focus();
            },
          },
        ],
        labels: LABELS,
      });
    }

    try {
      await act(async () => {
        root.render(createElement(ControlledPalette));
      });
      expect(document.activeElement).toBe(composerTextarea);

      // 1. Open while Composer holds focus, dismiss with Escape -> focus returns to Composer.
      await act(async () => {
        setOpenRef?.(true);
      });
      const input = document.body.querySelector<HTMLInputElement>('[cmdk-input]')!;
      await act(async () => {
        input.focus();
      });
      expect(document.activeElement).toBe(input);

      await pressOnDialogSurface('Escape');
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.body.querySelector('[cmdk-input]')).toBeNull();
      expect(document.activeElement).toBe(composerTextarea);

      // 2. Open again and execute command -> destination owns focus, not stolen back to Composer.
      await act(async () => {
        setOpenRef?.(true);
      });
      await press('Enter');
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.body.querySelector('[cmdk-input]')).toBeNull();
      expect(document.activeElement).toBe(settingsInput);

      // 3. Refocus composer, reopen externally (without onOpenChange(true)), dismiss via Esc ->
      // focus restoration must NOT remain permanently suppressed after step 2.
      composerTextarea.focus();
      await act(async () => {
        setOpenRef?.(true);
      });
      await pressOnDialogSurface('Escape');
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(composerTextarea);
    } finally {
      composerTextarea.remove();
      settingsInput.remove();
    }
  });

  it('captures focused control on setCommandPaletteOpen(true) and ignores document.body', () => {
    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    try {
      composer.focus();
      setCommandPaletteOpen(true);
      expect(getCommandPaletteReturnFocus()).toBe(composer);

      setCommandPaletteOpen(false);
      clearCommandPaletteReturnFocus();
      expect(getCommandPaletteReturnFocus()).toBeNull();

      composer.blur();
      setCommandPaletteOpen(true);
      expect(getCommandPaletteReturnFocus()).toBeNull();
    } finally {
      composer.remove();
    }
  });
});

describe('conversation search coverage in the command palette', () => {
  it.each([
    ['zh_CN', 'zh-CN'],
    ['zh_Hant', 'zh-Hant'],
    ['en', 'en'],
  ])('renders the index date for %s', (language, locale) => {
    const i18n = createTestI18n({ language });
    const counts = { indexedSessions: 2, totalReadableSessions: 3 };
    const coveredSince = new Date(2026, 10, 3, 12).getTime();
    const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(
      coveredSince
    );
    expect(formatSearchCoverage(i18n.t, language, { ...counts, coveredSince })).toBe(
      `2 of 3 sessions indexed · since ${date}`
    );
    expect(formatSearchCoverage(i18n.t, language, { ...counts, coveredSince: null })).toBe(
      '2 of 3 sessions indexed'
    );
  });
});

describe('buildCommandPaletteResults', () => {
  const sampleCommands: Command[] = [
    {
      id: 'palette.toggle',
      title: 'Open Command Palette',
      category: 'View',
      paletteVisibility: 'never',
      run: () => {},
    },
    {
      id: 'session.switchToVisible1',
      title: 'Switch to Session 1',
      category: 'Navigation',
      paletteVisibility: 'searchOnly',
      run: () => {},
    },
    {
      id: 'session.switchToVisible2',
      title: 'Switch to Session 2',
      category: 'Navigation',
      paletteVisibility: 'searchOnly',
      run: () => {},
    },
    {
      id: 'session.archiveCurrent',
      title: 'Archive Current Chat',
      category: 'Session',
      run: () => {},
    },
    {
      id: 'session.new',
      title: 'New Chat',
      category: 'Session',
      run: () => {},
    },
    {
      id: 'schedules.new',
      title: 'New Schedule',
      category: 'Workspace',
      run: () => {},
    },
    {
      id: 'schedules.open',
      title: 'Open Schedules',
      category: 'Workspace',
      run: () => {},
    },
  ];

  const sampleSessions = [
    {
      id: 'sess-old',
      title: 'Older refactor',
      lastMessageAt: '2026-10-10T10:00:00Z',
    },
    {
      id: 'sess-recent',
      title: 'Fix Command Palette focus',
      lastMessageAt: '2026-10-16T10:00:00Z',
    },
    {
      id: 'sess-sub',
      title: 'Child sub-session',
      parentSessionId: 'sess-recent',
      lastMessageAt: '2026-10-16T11:00:00Z',
    },
  ] as unknown as SessionListEntry[];

  const build = (query: string) =>
    buildCommandPaletteResults({
      query,
      commands: sampleCommands,
      sessions: sampleSessions,
      localProjects: new Map(),
      recentSessionsHeading: 'Recent chats',
      resolveLabel: (cmd) => cmd.title,
      toCommandResult: (cmd, grouped) => ({
        kind: 'command',
        key: `command:${cmd.id}`,
        title: cmd.title,
        subtitle: null,
        shortcut: null,
        group: grouped ? cmd.category : undefined,
        run: () => {},
      }),
      toSessionResult: (session, group) => ({
        kind: 'session',
        key: `session:${session.id}`,
        title: session.title ?? 'Untitled',
        subtitle: null,
        shortcut: null,
        group,
        run: () => {},
      }),
    });

  it('excludes palette.toggle and Switch to Session 1..9 from default results while lifting recent root chats and flagship actions', () => {
    const results = build('');
    const keys = results.map((r) => r.key);

    expect(keys).toEqual([
      'session:sess-recent',
      'session:sess-old',
      'command:session.new',
      'command:session.archiveCurrent',
      'command:schedules.open',
      'command:schedules.new',
    ]);
    expect(results[0]?.group).toBe('Recent chats');
    expect(results[0]?.title).toBe('Fix Command Palette focus');
    expect(keys).not.toContain('command:palette.toggle');
    expect(keys).not.toContain('command:session.switchToVisible1');
    expect(keys).not.toContain('command:session.switchToVisible2');
    expect(keys).not.toContain('session:sess-sub');
  });

  it('finds searchOnly slot commands when explicitly searched while still hiding palette.toggle', () => {
    const slotMatches = build('Switch to Session 2').map((r) => r.key);
    expect(slotMatches).toContain('command:session.switchToVisible2');

    const paletteMatches = build('Open Command Palette').map((r) => r.key);
    expect(paletteMatches).not.toContain('command:palette.toggle');
  });

  it('computes merged highlight ranges for substring and subsequence matches', () => {
    expect(fuzzyMatchRanges('co', 'Command palette')).toEqual([[0, 2]]);
    expect(fuzzyMatchRanges('cp', 'Command palette')).toEqual([
      [0, 1],
      [8, 9],
    ]);
    expect(fuzzyMatchRanges('xyz', 'Command palette')).toBeNull();
  });
});

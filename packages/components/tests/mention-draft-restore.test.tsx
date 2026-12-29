// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let knownFileTokens = new Set<string>();
let knownSkillTokens = new Set<string>();
let sessionItems: Array<{ sessionId: string; title: string; slug: string }> = [];
let issueItems = new Map<number, { type: 'issue' | 'pr'; title: string; url?: string }>();

vi.mock('../src/components/mentions/mention-project-file-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMentionProjectFiles: () => ({
    fileData: { entry: null, status: 'ready' as const },
    initializeLazyDirectory: async () => undefined,
    getKnownFileTokens: () => knownFileTokens,
  }),
}));

vi.mock('../src/components/mentions/mention-skill-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMentionProjectSkills: () => ({
    skillState: { status: 'ready' as const },
    skillItems: [],
    knownSkillTokens,
  }),
}));

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionMentionItems: () => sessionItems,
}));

// Agent Roles read the visible-machine index, which needs the authenticated
// Convex context; the same reason the session source above is stubbed.
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

vi.mock('../src/components/mentions/issue-pr-hash-mention', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useKnownIssuePrItems: () => ({
    knownItems: issueItems,
    issuePrData: { entry: null, status: 'ready' as const, refresh: async () => undefined },
  }),
}));

import { CombinedMentionTextarea } from '../src/components/mentions/combined-mention-textarea';
import { getComposerMentionChip } from '../src/components/mentions/mention-chips';
import {
  toPersistedMentionRanges,
  type PersistedMentionRange,
} from '../src/components/mentions/mention-persistence';
import { initI18n } from '../src/i18n';
import { composerIn } from './composer-test-utils';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Leaving a composer and coming back must not cost a draft its mention
 * decoration. Both failures these cover were invisible until a remount: the
 * ranges a menu commits are correct while the composer stays mounted, and only
 * hydration — which runs on the way back — could lose them.
 */
describe('mention ranges survive leaving and returning to a draft', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    knownFileTokens = new Set<string>();
    knownSkillTokens = new Set<string>();
    sessionItems = [];
    issueItems = new Map();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const kinds = () =>
    Array.from(container.querySelectorAll('[data-mention-kind]')).map((node) =>
      node.getAttribute('data-mention-kind')
    );

  async function render(props: {
    value: string;
    persisted?: readonly PersistedMentionRange[];
    draftKey?: string;
    resetOnEmpty?: boolean;
    onRanges?: (
      ranges: Array<{ start: number; end: number; value: string; kind?: string }>
    ) => void;
  }) {
    await act(async () => {
      root.render(
        <CombinedMentionTextarea
          value={props.value}
          onValueChange={() => undefined}
          mentionSource={{ kind: 'local', localProjectId: 'p1' } as never}
          persistedMentions={props.persisted}
          draftKey={props.draftKey}
          onMentionRangesChange={props.onRanges as never}
          getMentionChip={getComposerMentionChip}
          resetOnEmpty={props.resetOnEmpty ?? false}
        />
      );
    });
  }

  it('closes an open mention menu on external clear and keeps it closed for the next draft', async () => {
    knownFileTokens = new Set(['src/app.ts']);
    let setText!: React.Dispatch<React.SetStateAction<string>>;
    function Composer() {
      const [value, setValue] = React.useState('');
      setText = setValue;
      return (
        <CombinedMentionTextarea
          value={value}
          onValueChange={setValue}
          mentionSource={{ kind: 'local', localProjectId: 'p1' } as never}
        />
      );
    }
    await act(async () => root.render(<Composer />));
    const textarea = composerIn(container).element;
    composerIn(container).focus();
    composerIn(container).edit('@', 1);
    await act(async () => {});
    expect(textarea.getAttribute('aria-expanded')).toBe('true');
    await act(async () => setText(''));
    expect(composerIn(container).element).toBe(textarea);
    expect(textarea.getAttribute('aria-expanded')).toBe('false');
    await act(async () => setText('next draft'));
    expect(textarea.getAttribute('aria-expanded')).toBe('false');
  });

  it('clears and rehydrates mention data without replacing or blurring the input', async () => {
    knownFileTokens = new Set(['src/app.ts']);
    const props = { resetOnEmpty: true };
    await render({ ...props, value: 'look at @src/app.ts' });
    const textarea = composerIn(container).element;
    act(() => textarea.focus());
    expect(kinds()).toContain('file');
    await render({ ...props, value: '' });
    expect(composerIn(container).element).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(kinds()).toEqual([]);
    await render({ ...props, value: 'look at @src/app.ts' });
    expect(composerIn(container).element).toBe(textarea);
    expect(kinds()).toContain('file');
  });

  it('restores the range from the persisted draft when the file index is cold', async () => {
    const text = 'look at @src/app.ts thanks';
    knownFileTokens = new Set(['src/app.ts']);

    let reported: PersistedMentionRange[] = [];
    await render({
      value: text,
      onRanges: (ranges) => {
        reported = toPersistedMentionRanges(ranges as never);
      },
    });
    expect(kinds()).toContain('file');
    expect(reported).toHaveLength(1);

    // Leave the view and come back: the composer remounts, the file index has
    // not been rebuilt yet, and only the persisted ranges are available.
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    knownFileTokens = new Set<string>();

    await render({ value: text, persisted: reported });
    expect(kinds()).toContain('file');
  });

  // Hydrators all fire in one effect flush. Resolving each update against the
  // last *rendered* value made them overwrite rather than merge, so a mixed
  // draft came back holding only whichever hydrator rendered last.
  it('restores BOTH a file and a session mention on return', async () => {
    const text = 'compare @src/app.ts with @fix-ci please';
    knownFileTokens = new Set(['src/app.ts']);
    sessionItems = [
      { sessionId: 'sess_1', title: 'Fix CI', slug: 'fix-ci', activityAt: 1 } as never,
    ];

    let reported: PersistedMentionRange[] = [];
    await render({
      value: text,
      onRanges: (ranges) => {
        reported = toPersistedMentionRanges(ranges as never);
      },
    });
    expect(Array.from(new Set(kinds())).sort()).toEqual(['file', 'session']);
    expect(reported).toHaveLength(2);

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await render({ value: text, persisted: reported });
    expect(Array.from(new Set(kinds())).sort()).toEqual(['file', 'session']);
  });

  it('restores a session-only draft on return (cold session list)', async () => {
    const text = 'see @fix-ci';
    sessionItems = [
      { sessionId: 'sess_1', title: 'Fix CI', slug: 'fix-ci', activityAt: 1 } as never,
    ];

    let reported: PersistedMentionRange[] = [];
    await render({
      value: text,
      onRanges: (ranges) => {
        reported = toPersistedMentionRanges(ranges as never);
      },
    });
    expect(kinds()).toContain('session');

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    sessionItems = [];

    await render({ value: text, persisted: reported });
    expect(kinds()).toContain('session');
  });

  // The session composer swaps drafts without remounting, so a swap has to be
  // told apart from an edit; otherwise the outgoing ranges stay committed and
  // the incoming draft never hydrates.
  it('re-hydrates when the draft is swapped in place (session switch)', async () => {
    knownFileTokens = new Set(['src/app.ts', 'src/other.ts']);
    const draftA = 'A talks about @src/app.ts';
    const draftB = 'B talks about @src/other.ts';

    let reportedA: PersistedMentionRange[] = [];
    await render({
      value: draftA,
      draftKey: 'A',
      onRanges: (ranges) => {
        reportedA = toPersistedMentionRanges(ranges as never);
      },
    });
    expect(kinds()).toContain('file');

    // Switching sessions swaps text + persisted ranges without remounting.
    await render({ value: draftB, persisted: reportedA, draftKey: 'B' });
    const spans = Array.from(container.querySelectorAll('[data-mention-value]')).map((node) =>
      node.getAttribute('data-mention-value')
    );
    expect(spans).not.toContain('src/app.ts');
    expect(spans).toContain('src/other.ts');
  });
});

/**
 * One kind of mention must not cost another its decoration.
 */
describe('a draft with several kinds of mention keeps all of them', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    knownFileTokens = new Set(['src/app.ts']);
    knownSkillTokens = new Set(['review']);
    sessionItems = [
      { sessionId: 'sess_fix', title: 'Fix CI', slug: 'fix-ci', activityAt: 1 } as never,
    ];
    issueItems = new Map([[123, { type: 'issue' as const, title: 'Bug' }]]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const kinds = () =>
    Array.from(
      new Set(
        Array.from(container.querySelectorAll('[data-mention-kind]')).map((n) =>
          n.getAttribute('data-mention-kind')
        )
      )
    ).sort();

  async function render(props: {
    value: string;
    persisted?: readonly PersistedMentionRange[];
    onRanges?: (ranges: never) => void;
  }) {
    await act(async () => {
      root.render(
        <CombinedMentionTextarea
          value={props.value}
          onValueChange={() => undefined}
          mentionSource={
            { kind: 'local', localProjectId: 'p1', githubRepoFullName: 'o/r' } as never
          }
          skillAgent={{ machineId: 'm1' } as never}
          persistedMentions={props.persisted}
          onMentionRangesChange={props.onRanges as never}
          getMentionChip={getComposerMentionChip}
          resetOnEmpty={false}
        />
      );
    });
  }

  const roundTrip = async (text: string, expected: string[]) => {
    let reported: PersistedMentionRange[] = [];
    await render({
      value: text,
      onRanges: ((r: never) => {
        reported = toPersistedMentionRanges(r);
      }) as never,
    });
    expect(kinds()).toEqual(expected);

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await render({ value: text, persisted: reported });
    expect(kinds()).toEqual(expected);
  };

  it('keeps all four kinds at once', async () => {
    await roundTrip('see @fix-ci @src/app.ts $review #123', ['file', 'issue', 'session', 'skill']);
  });

  it('keeps all four when the session mention comes last in the text', async () => {
    await roundTrip('see @src/app.ts $review #123 @fix-ci', ['file', 'issue', 'session', 'skill']);
  });

  it('keeps Slash Hub closed for a restored command mention when availableCommands is empty, and re-enables /fork after clearing', async () => {
    const onFork = vi.fn();
    const slashHub = {
      surface: 'session' as const,
      currentMachineId: 'm1' as import('@lody/shared').MachineId,
      sessionActions: {
        isArchived: false as const,
        getStatusGroup: () => 'focus' as const,
        fork: {
          isForking: false,
          options: [{ id: 'current' as const, label: 'Current branch' }],
          onFork,
        },
      },
    };

    function RestoredSlashComposer() {
      const [value, setValue] = React.useState('/fork ');
      const [persisted, setPersisted] = React.useState<PersistedMentionRange[]>([
        { start: 0, end: 5, value: 'fork', kind: 'command' },
      ]);
      return (
        <div data-mention-frame="">
          <CombinedMentionTextarea
            value={value}
            onValueChange={setValue}
            persistedMentions={persisted}
            onMentionRangesChange={(ranges) => {
              const next = toPersistedMentionRanges(ranges);
              if (next.length === 0) {
                setPersisted((current) => (current.length === 0 ? current : []));
              }
            }}
            getMentionChip={getComposerMentionChip}
            availableCommands={[]}
            slashHub={slashHub}
          />
          <button type="button" data-testid="clear-draft" onClick={() => setValue('')}>
            Clear
          </button>
          <button type="button" data-testid="retype-fork" onClick={() => setValue('/fork')}>
            Retype
          </button>
        </div>
      );
    }

    await act(async () => {
      root.render(<RestoredSlashComposer />);
    });

    expect(document.body.querySelector('[data-testid="desktop-slash-command-hub"]')).toBeNull();
    const editor = composerIn(container).element;
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onFork).not.toHaveBeenCalled();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="clear-draft"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retype-fork"]')!.click();
    });

    const hub = document.body.querySelector('[data-testid="desktop-slash-command-hub"]');
    expect(hub).not.toBeNull();
    expect(hub?.querySelector('[data-slash-item-id="cat:session-fork"]')).not.toBeNull();
  });
});

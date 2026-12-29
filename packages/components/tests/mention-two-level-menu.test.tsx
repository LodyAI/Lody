// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Mention, MentionInput, useMentionContext } from '../src/ui/mention';

import type { Mention as MentionRange } from '../src/ui/mention/mention-root';
import {
  MentionTwoLevelMenu,
  MentionTwoLevelMenuBody,
  useMentionCategoryActivation,
} from '../src/components/mentions/mention-two-level-menu';
import {
  getMentionViewCandidates,
  selectMentionMenuViewForTrigger,
  useMentionCategories,
  type MentionCandidate,
  type MentionCandidateDetail,
  type MentionCategory,
  type MentionMenuView,
} from '../src/components/mentions/mention-registry';
import {
  formatAttachmentMentionToken,
  type ComposerAttachmentMentionItem,
} from '../src/components/mentions/mention-attachment-source';
import { MessageTextWithChips } from '../src/components/mentions/message-text-chips';
import { initI18n } from '../src/i18n';
import { composerIn } from './composer-test-utils';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const latest: {
  inputValue: string;
  mentions: readonly MentionRange[];
  onMentionAdd: ((value: string, triggerIndex: number) => void) | null;
} = { inputValue: '', mentions: [], onMentionAdd: null };

function Probe() {
  const context = useMentionContext('Probe');
  latest.inputValue = context.inputValue;
  latest.mentions = context.mentions;
  latest.onMentionAdd = context.onMentionAdd;
  return null;
}

function issueCandidate(number: number, title: string): MentionCandidate {
  return {
    value: `#${number}`,
    label: String(number),
    insertText: `#${number}`,
    kind: 'issue',
    icon: 'issue',
    title,
    trailing: `#${number}`,
  };
}

function makeCategories(): MentionCategory[] {
  return [
    {
      id: 'file',
      namespace: 'file',
      label: 'Files',
      icon: 'file',
      status: 'ready',
      getCandidates: (term) =>
        [
          {
            value: 'src/',
            label: 'src/',
            insertText: '@src',
            navigateText: '@src/',
            kind: 'dir' as const,
            icon: 'dir' as const,
            title: 'src/',
          },
        ].filter((entry) => entry.value.includes(term)),
    },
    {
      id: 'issue',
      namespace: 'issue',
      label: 'Issues',
      icon: 'issue',
      status: 'ready',
      getCandidates: (term) =>
        [issueCandidate(3312, 'Broken menu'), issueCandidate(3298, 'Slow switch')].filter((entry) =>
          entry.label.includes(term)
        ),
    },
  ];
}

function Harness({
  initialValue,
  categories,
  detail,
  followHighlight = false,
}: {
  initialValue: string;
  categories: MentionCategory[];
  detail?: MentionCandidateDetail | null;
  followHighlight?: boolean;
}) {
  const [value, setValue] = React.useState(initialValue);
  const [mentions, setMentions] = React.useState<MentionRange[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);
  const view = selectMentionMenuViewForTrigger(categories, value[0] ?? '@', value.slice(1));

  return (
    <Mention
      trigger={value[0] === '/' || value[0] === '、' ? value[0] : '@'}
      defaultOpen
      inputValue={value}
      onInputValueChange={setValue}
      mentions={mentions}
      onMentionsChange={setMentions}
      value={selected}
      onValueChange={setSelected}
      onFilter={(options) => options}
      autoCloseOnEmpty={false}
    >
      <Probe />
      <MentionInput value={value} onChange={() => {}} />
      {view ? <MenuBody view={view} detail={detail} followHighlight={followHighlight} /> : null}
    </Mention>
  );
}

function MenuBody({
  view,
  detail,
  followHighlight,
}: {
  view: MentionMenuView;
  detail?: MentionCandidateDetail | null;
  followHighlight: boolean;
}) {
  const { highlightedItem } = useMentionContext('MenuBody');
  const candidates = getMentionViewCandidates(view);
  const highlighted =
    candidates.find((candidate) => candidate.value === highlightedItem?.value) ?? candidates[0];
  return (
    <MentionTwoLevelMenuBody
      view={view}
      onBack={() => {}}
      showBack
      onCategoryNavigate={(category) => category.activation?.activate()}
      detail={followHighlight ? highlighted?.detail : detail}
    />
  );
}

function ActivationHarness({
  open,
  search,
  categories,
  navigateTo,
}: {
  open: boolean;
  search: string;
  categories: MentionCategory[];
  navigateTo?: string;
}) {
  // Derived exactly as MentionTwoLevelMenu does, so the harness cannot pass on
  // a view the real menu would never produce.
  const view = open ? selectMentionMenuViewForTrigger(categories, '@', search) : null;
  const activateCategory = useMentionCategoryActivation(open, view, categories);
  React.useEffect(() => {
    if (!navigateTo) return;
    const category = categories.find((entry) => entry.id === navigateTo);
    if (category) activateCategory(category);
  }, [activateCategory, categories, navigateTo]);
  return null;
}

/** The shared-source pair the menu must activate once: Issues and PRs. */
function makeIssuePrActivationCategories() {
  const activate = vi.fn();
  const activation = { sourceKey: 'issuePr' as const, activate };
  const categories = makeCategories();
  const issue = categories.find((category) => category.id === 'issue');
  if (!issue) throw new Error('makeCategories must include the issue category');
  issue.activation = activation;
  categories.push({
    id: 'pr',
    namespace: 'pr',
    label: 'Pull Requests',
    icon: 'pr',
    status: 'ready',
    activation,
    getCandidates: () => [],
  });
  return { categories, activate };
}

function setupMenuTestHost() {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let originalRequestAnimationFrame: typeof requestAnimationFrame | undefined;
  let originalCancelAnimationFrame: typeof cancelAnimationFrame | undefined;
  let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined;

  beforeEach(async () => {
    // The menu's copy interpolates (a typed term, a category name).
    await initI18n('en');
    originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
    originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = () => {};
    globalThis.requestAnimationFrame = ((callback) => {
      callback(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = () => {};
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    if (originalRequestAnimationFrame) {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    }
    if (originalCancelAnimationFrame) {
      globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
    }
    if (originalScrollIntoView) {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  return {
    container: () => container!,
    renderNode: (element: React.ReactNode) => {
      act(() => {
        root?.render(element);
      });
    },
  };
}

/** Queue rAF callbacks like a browser, honoring real `cancelAnimationFrame` removal. */
function createFrameQueue() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = ((callback) => {
    const id = nextId++;
    queued.set(id, callback);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id) => {
    queued.delete(id);
  }) as typeof cancelAnimationFrame;
  return () => {
    act(() => {
      while (queued.size > 0) {
        const entries = Array.from(queued.entries());
        queued.clear();
        for (const [, callback] of entries) {
          callback(0);
        }
      }
    });
  };
}

describe('MentionTwoLevelMenuBody', () => {
  const host = setupMenuTestHost();

  function render(
    initialValue: string,
    categories = makeCategories(),
    detail?: MentionCandidateDetail | null
  ) {
    host.renderNode(
      <Harness initialValue={initialValue} categories={categories} detail={detail} />
    );
    const input = composerIn(host.container());
    input.setSelectionRange(initialValue.length, initialValue.length);
    return input;
  }

  function renderActivation(
    open: boolean,
    search: string,
    categories: MentionCategory[],
    navigateTo?: string
  ) {
    host.renderNode(
      <ActivationHarness
        open={open}
        search={search}
        categories={categories}
        navigateTo={navigateTo}
      />
    );
  }

  function rowTitles() {
    return Array.from(host.container().querySelectorAll('[data-slot="mention-item"]')).map((node) =>
      (node.textContent ?? '').trim()
    );
  }

  it.each(['click', 'Enter', 'Tab', 'direct'] as const)(
    'shows disabled role reasons and blocks %s selection',
    (action) => {
      const candidate: MentionCandidate = {
        value: 'offline-role',
        label: 'Offline',
        insertText: '@Offline',
        kind: 'agent_role',
        icon: 'agent_role',
        title: 'Offline Reviewer',
        disabled: true,
        subtitle: 'Unavailable: its machine is offline',
      };
      const categories: MentionCategory[] = [
        {
          id: 'agent_role',
          namespace: 'role',
          label: 'Agent Roles',
          icon: 'agent_role',
          status: 'ready',
          getCandidates: () => [candidate],
        },
      ];
      const input = render('@Offline', categories);
      const row = host.container().querySelector<HTMLElement>('[data-disabled]');
      expect(row?.textContent).toContain('Unavailable: its machine is offline');
      expect(row?.getAttribute('aria-disabled')).toBe('true');
      act(() => {
        if (action === 'click') row?.click();
        else if (action === 'direct') latest.onMentionAdd?.('offline-role', 0);
        else input.dispatchEvent(new KeyboardEvent('keydown', { key: action, bubbles: true }));
      });
      expect(latest.mentions).toEqual([]);
      expect(latest.inputValue).toBe('@Offline');
    }
  );

  it('descends into a category without recording a mention', () => {
    render('@');

    act(() => latest.onMentionAdd?.('category:issue', 0));

    expect(latest.inputValue).toBe('@issue:');
    expect(latest.mentions).toEqual([]);
  });

  it('commits a candidate with its own insert text', () => {
    render('@issue:');

    act(() => latest.onMentionAdd?.('#3312', 0));

    // Reaching the issue through `@` still writes the GitHub form.
    expect(latest.inputValue).toBe('#3312 ');
    expect(latest.mentions).toEqual([{ value: '#3312', start: 0, end: 5, kind: 'issue' }]);
  });

  it('shows matching results with their source when a bare term is typed', () => {
    render('@3312');

    const titles = rowTitles();
    expect(titles).toContain('Broken menuIssues · #3312');
    // Only the issue category matched, so the file group is absent.
    expect(titles.some((title) => title.startsWith('src/'))).toBe(false);
  });

  it.each(['click', 'Enter'] as const)(
    'puts Roles before cross-source matches and category links, then selects by %s',
    (action) => {
      const categories = makeCategories();
      categories[0]!.getCandidates = () => [
        {
          value: 'src/review.md',
          label: 'src/review.md',
          title: 'review.md',
          insertText: '@src/review.md',
          kind: 'file',
          icon: 'file',
        },
      ];
      categories.push({
        id: 'agent_role',
        namespace: 'role',
        label: 'Review Roles',
        icon: 'agent_role',
        status: 'ready',
        getCandidates: () => [
          {
            value: 'reviewer-role',
            label: 'Reviewer',
            title: 'Reviewer',
            insertText: '@Reviewer',
            kind: 'agent_role',
            icon: 'agent_role',
          },
        ],
      });
      const input = render('@review', categories);
      expect(rowTitles()).toEqual(['ReviewerReview Roles', 'review.mdFiles', 'Review Roles']);
      act(() => {
        if (action === 'click') {
          host.container().querySelector<HTMLElement>('[data-slot="mention-item"]')?.click();
        } else {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }
      });
      expect(latest.inputValue).toBe('@Reviewer ');
      expect(latest.mentions).toEqual([
        { value: 'reviewer-role', start: 0, end: 9, kind: 'agent_role' },
      ]);
    }
  );

  it('renders a typed slash query as ranked rows with their sources', () => {
    const shortcuts: MentionCategory = {
      id: 'prompt_shortcut',
      namespace: 'shortcut',
      directTrigger: '/',
      label: 'Prompt Shortcuts',
      icon: 'prompt_shortcut',
      status: 'ready',
      getCandidates: () =>
        ['create-intro-video', 'videoer'].map((name) => ({
          value: `prompt-shortcut:${name}`,
          label: name,
          insertText: `/${name}`,
          kind: 'prompt_shortcut' as const,
          icon: 'prompt_shortcut' as const,
          title: `/${name}`,
        })),
    };
    const command: MentionCategory = {
      id: 'command',
      namespace: 'cmd',
      directTrigger: '/',
      label: 'Agent Commands',
      icon: 'command',
      status: 'ready',
      getCandidates: () => [
        {
          value: 'acp-command:video',
          label: 'video',
          insertText: '/video',
          kind: 'command',
          icon: 'command',
          title: '/video',
        },
      ],
    };

    render('/video', [shortcuts, command]);
    expect(rowTitles()).toEqual([
      '/videoAgent Commands',
      '/videoerPrompt Shortcuts',
      '/create-intro-videoPrompt Shortcuts',
    ]);

    const rows = host.container().querySelectorAll<HTMLElement>('[data-slot="mention-item"]');
    act(() => rows[1]?.click());
    expect(latest.inputValue).toBe('/videoer ');
    expect(latest.mentions).toEqual([
      { value: 'prompt-shortcut:videoer', start: 0, end: 8, kind: 'prompt_shortcut' },
    ]);
  });

  it('renders a category message instead of rows when the source cannot answer', () => {
    const categories = makeCategories();
    const issue = categories.find((entry) => entry.id === 'issue');
    if (!issue) throw new Error('expected issue category');
    issue.status = 'error';
    issue.message = 'Failed to load issues and PRs.';
    issue.getCandidates = vi.fn(() => []);

    render('@issue:', categories);

    expect(host.container().textContent).toContain('Failed to load issues and PRs.');
    expect(rowTitles()).toEqual([]);
  });

  it.each(['click', 'Enter'] as const)(
    'keeps a scrolled Role reachable as hover opens and closes its detail, then selects by %s',
    (action) => {
      const categories: MentionCategory[] = [
        {
          id: 'issue',
          namespace: 'issue',
          label: 'Issues',
          icon: 'issue',
          status: 'ready',
          getCandidates: () =>
            Array.from({ length: 4 }, (_, index) => issueCandidate(index + 1, `Review ${index}`)),
        },
        {
          id: 'agent_role',
          namespace: 'role',
          label: 'Agent Roles',
          icon: 'agent_role',
          status: 'ready',
          getCandidates: () => [
            {
              value: 'reviewer-role',
              label: 'Reviewer',
              title: 'Reviewer',
              insertText: '@Reviewer',
              kind: 'agent_role',
              icon: 'agent_role',
              detail: { title: 'Reviewer', description: 'Review the changes.' },
            },
          ],
        },
      ];
      host.renderNode(<Harness initialValue="@review" categories={categories} followHighlight />);
      const input = composerIn(host.container());
      const rows = host.container().querySelectorAll<HTMLElement>('[data-slot="mention-item"]');
      const issue = rows[3];
      const role = rows[0];
      if (!issue || !role) throw new Error('Expected issue and Role candidates');
      const scroller = role.parentElement;
      if (!scroller) throw new Error('Expected candidate scroller');
      scroller.scrollTop = 240;
      input.setSelectionRange(7, 7);

      for (const row of [role, issue, role]) {
        act(() => {
          row.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
        });
        const currentRole = host.container().querySelectorAll('[data-slot="mention-item"]')[0];
        expect(currentRole?.parentElement?.scrollTop).toBe(240);
        expect(currentRole).toBe(role);
        expect(row.hasAttribute('data-highlighted')).toBe(true);
        expect(Boolean(host.container().querySelector('[data-mention-detail]'))).toBe(row === role);
      }

      act(() => {
        if (action === 'click') role.click();
        else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(latest.inputValue).toBe('@Reviewer ');
      expect(latest.mentions).toEqual([
        { value: 'reviewer-role', start: 0, end: 9, kind: 'agent_role' },
      ]);
    }
  );

  it('says nothing matched instead of keeping the list', () => {
    render('@issue:zzz');

    expect(rowTitles()).toEqual([]);
    expect(host.container().textContent).toContain('Nothing matches “zzz”');
  });

  it('pins unreferenced draft attachments at the top of bare @ and collapses >4 items into the category', () => {
    const items: ComposerAttachmentMentionItem[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `att-${idx + 1}`,
      kind: idx === 4 ? 'file' : 'image',
      name: `shot-${idx + 1}.png`,
      sizeLabel: `${100 + idx} KB`,
      ordinal: idx + 1,
      attachmentIndex: idx,
    }));
    let capturedCategories: MentionCategory[] = [];
    function AttachmentMenuHarness({ pinOnRoot }: { pinOnRoot: boolean }) {
      const attachmentCategories = useMentionCategories({
        attachment: {
          enabled: true,
          status: 'ready',
          items,
          referencedIds: new Set(['att-1']),
          pinOnRoot,
        },
      });
      const all = React.useMemo(
        () => [...attachmentCategories, ...makeCategories()],
        [attachmentCategories]
      );
      capturedCategories = all;
      return <Harness initialValue="@" categories={all} />;
    }

    host.renderNode(<AttachmentMenuHarness pinOnRoot />);
    const pinnedOptions = Array.from(
      host.container().querySelectorAll<HTMLElement>('[data-slot="mention-item"]')
    );
    expect(pinnedOptions.slice(0, 4).map((el) => el.textContent)).toEqual([
      expect.stringContaining('shot-2.png'),
      expect.stringContaining('shot-3.png'),
      expect.stringContaining('shot-4.png'),
      expect.stringContaining('shot-5.png'),
    ]);
    expect(host.container().textContent).toContain('Current attachments');

    act(() => {
      pinnedOptions[0]?.click();
    });
    const insertedToken = formatAttachmentMentionToken('shot-2.png');
    expect(latest.inputValue).toBe(`${insertedToken} `);
    expect(latest.mentions).toEqual([
      { value: 'att-2', start: 0, end: insertedToken.length, kind: 'attachment' },
    ]);

    host.renderNode(<AttachmentMenuHarness pinOnRoot={false} />);
    const rootView = selectMentionMenuViewForTrigger(capturedCategories, '@', '');
    expect(rootView?.level).toBe('categories');
    if (rootView?.level === 'categories') {
      expect(rootView.pinnedGroups ?? []).toEqual([]);
      expect(rootView.categories.map((c) => c.id)).toContain('attachment');
    }
  });

  it('renders sent inline attachment chips with smart duplicate sizes and preview activation', () => {
    let activatedIndex: number | null = null;
    const text = 'Compare [Image #1: image.png] and [Image #2: image.png]';
    host.renderNode(
      <MessageTextWithChips
        text={text}
        spans={[
          { start: 8, end: 29, kind: 'attachment', label: 'image.png', target: '0' },
          { start: 34, end: 55, kind: 'attachment', label: 'image.png', target: '1' },
        ]}
        inlineAttachments={[
          {
            kind: 'image',
            name: 'image.png',
            sizeLabel: '646 KB',
            ordinal: 1,
            icon: <span data-testid="thumb-0" />,
            onActivate: () => {
              activatedIndex = 0;
            },
          },
          {
            kind: 'image',
            name: 'image.png',
            sizeLabel: '713 KB',
            ordinal: 2,
            icon: <span data-testid="thumb-1" />,
            onActivate: () => {
              activatedIndex = 1;
            },
          },
        ]}
      />
    );

    expect(host.container().textContent).toContain('646 KB');
    expect(host.container().textContent).toContain('713 KB');
    expect(host.container().querySelector('[data-testid="thumb-0"]')).toBeTruthy();
    const secondChip = host
      .container()
      .querySelector<HTMLElement>('[data-inline-attachment-index="1"]');
    expect(secondChip).toBeTruthy();
    act(() => {
      secondChip?.click();
    });
    expect(activatedIndex).toBe(1);
  });
});

describe('MentionTwoLevelMenu navigation highlight and motion', () => {
  const host = setupMenuTestHost();

  function makeFullCategories(): MentionCategory[] {
    return [
      ...makeCategories(),
      {
        id: 'pr',
        namespace: 'pr',
        label: 'Pull Requests',
        icon: 'pr',
        status: 'ready',
        getCandidates: () => [
          {
            value: '#4862',
            label: '4862',
            insertText: '#4862',
            kind: 'pr',
            icon: 'pr',
            title: 'Rust Engine switch',
            trailing: '#4862',
          },
        ],
      },
      {
        id: 'skill',
        namespace: 'skill',
        label: 'Skills',
        icon: 'skill',
        status: 'ready',
        getCandidates: () => [
          {
            value: '$motion',
            label: 'motion',
            insertText: '$motion',
            kind: 'skill',
            icon: 'skill',
            title: 'motion',
          },
        ],
      },
    ];
  }

  function MenuHarness({
    open: openProp,
    categories,
    menuSide = 'top',
  }: {
    open?: boolean;
    categories: MentionCategory[];
    menuSide?: 'top' | 'bottom';
  }) {
    const [value, setValue] = React.useState('@');
    const [openState, setOpenState] = React.useState(openProp ?? true);

    return (
      <Mention
        trigger="@"
        open={openProp ?? openState}
        onOpenChange={setOpenState}
        inputValue={value}
        onInputValueChange={setValue}
        onFilter={(options) => options}
        autoCloseOnEmpty={false}
      >
        <Probe />
        <MentionInput value={value} onChange={() => {}} />
        <MentionTwoLevelMenu categories={categories} menuSide={menuSide} />
      </Mention>
    );
  }

  function renderMenu(
    categories = makeFullCategories(),
    options?: { open?: boolean; menuSide?: 'top' | 'bottom'; flush?: () => void }
  ) {
    host.renderNode(
      <MenuHarness categories={categories} open={options?.open} menuSide={options?.menuSide} />
    );
    options?.flush?.();
    const input = composerIn(host.container());
    input.focus();
    input.setSelectionRange(1, 1);
    return input;
  }

  function highlightedOptionText() {
    return (
      document
        .querySelector<HTMLElement>('[data-slot="mention-item"][data-highlighted]')
        ?.textContent?.trim() ?? null
    );
  }

  function pressKey(input: ReturnType<typeof composerIn>, key: string, init?: KeyboardEventInit) {
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      );
    });
  }

  function clickBack(ariaLabel: string) {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
    expect(button).toBeTruthy();
    act(() => {
      button?.click();
    });
    return button!;
  }

  it('restores highlight on the active category when returning via Backspace, ArrowLeft, or Back button', () => {
    const flushFrames = createFrameQueue();
    const input = renderMenu(makeFullCategories(), { flush: flushFrames });

    expect(highlightedOptionText()).toBe('Files');

    // Navigate down to Issues, enter it, then return with Backspace.
    pressKey(input, 'ArrowDown');
    expect(highlightedOptionText()).toBe('Issues');
    pressKey(input, 'Enter');
    flushFrames();
    expect(latest.inputValue).toBe('@issue:');
    expect(highlightedOptionText()).toContain('Broken menu');

    pressKey(input, 'Backspace');
    flushFrames();
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Issues');

    // Navigate down to Pull Requests, enter it, then return with ArrowLeft.
    pressKey(input, 'ArrowDown');
    expect(highlightedOptionText()).toBe('Pull Requests');
    pressKey(input, 'Enter');
    flushFrames();
    expect(latest.inputValue).toBe('@pr:');
    expect(highlightedOptionText()).toContain('Rust Engine switch');

    pressKey(input, 'ArrowLeft');
    flushFrames();
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Pull Requests');

    // Navigate down to Skills, enter it, then click the Back button.
    pressKey(input, 'ArrowDown');
    expect(highlightedOptionText()).toBe('Skills');
    pressKey(input, 'Enter');
    flushFrames();
    expect(latest.inputValue).toBe('@skill:');

    clickBack('Skills, back to all categories');
    flushFrames();
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Skills');
  });

  it('resets highlight to the first category after closing and reopening the menu', () => {
    const input = renderMenu();

    pressKey(input, 'ArrowDown');
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@issue:');

    // Close directly from inside Issues via Escape, reset input to `@`, and reopen.
    pressKey(input, 'Escape');
    const positioner = document.querySelector<HTMLElement>('[data-slot="mention-content"]');
    expect(positioner === null || positioner.getAttribute('data-state') === 'closed').toBe(true);
    input.edit('', 0);
    input.edit('@', 1);
    expect(highlightedOptionText()).toBe('Files');
  });

  it('configures trigger-edge origin, viewport height cap, and non-blocking exit on the open/close surface', () => {
    const categories = makeFullCategories();
    const input = renderMenu(categories, { open: true, menuSide: 'top' });
    const surface = document.querySelector<HTMLElement>('[data-slot="mention-surface"]');
    expect(surface?.style.transformOrigin).toBe('left bottom');

    // Entering a category keeps the same mounted surface node with instant level switch.
    pressKey(input, 'ArrowDown');
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@issue:');
    expect(document.querySelector('[data-slot="mention-surface"]')).toBe(surface);

    // Closing immediately marks the positioner closed and non-interactive while exit runs.
    host.renderNode(<MenuHarness categories={categories} open={false} menuSide="top" />);
    const positioner = document.querySelector<HTMLElement>('[data-slot="mention-content"]');
    expect(positioner).not.toBeNull();
    expect(positioner?.getAttribute('data-state')).toBe('closed');
    expect(positioner?.style.pointerEvents).toBe('none');

    // Bottom-placed caret menus inherit Floating UI's `--dice-available-height` cap.
    host.renderNode(<MenuHarness categories={categories} open menuSide="bottom" />);
    const bottomPositioner = document.querySelector<HTMLElement>('[data-slot="mention-content"]');
    expect(bottomPositioner?.style.getPropertyValue('--mention-available-height')).toBe(
      'var(--dice-available-height, 100vh)'
    );
  });

  it('unmounts immediately on close under prefers-reduced-motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const categories = makeFullCategories();

    renderMenu(categories, { open: true, menuSide: 'top' });
    expect(document.querySelector('[data-slot="mention-surface"]')).toBeTruthy();

    host.renderNode(<MenuHarness categories={categories} open={false} menuSide="top" />);
    expect(document.querySelector('[data-slot="mention-content"]')).toBeNull();
  });

  it('restores highlight on the active category after returning from an empty or filtered-empty category', () => {
    const flushFrames = createFrameQueue();
    const categories = makeFullCategories().map((entry) =>
      entry.id === 'pr' ? { ...entry, getCandidates: () => [] } : entry
    );
    const input = renderMenu(categories, { flush: flushFrames });

    // Enter empty Pull Requests via keyboard and return via Backspace.
    pressKey(input, 'ArrowDown');
    pressKey(input, 'ArrowDown');
    expect(highlightedOptionText()).toBe('Pull Requests');
    pressKey(input, 'Enter');
    flushFrames();
    expect(latest.inputValue).toBe('@pr:');
    expect(highlightedOptionText()).toBeNull();

    pressKey(input, 'Backspace');
    flushFrames();
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Pull Requests');

    // Re-enter empty Pull Requests, click Back with slight mouse jitter over row 0.
    pressKey(input, 'Enter');
    flushFrames();
    const backButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Pull Requests, back to all categories"]'
    );
    expect(backButton).toBeTruthy();
    act(() => {
      backButton?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 40,
          clientY: 20,
        })
      );
      backButton?.click();
    });
    flushFrames();
    const firstRow = document.querySelector<HTMLElement>('[data-slot="mention-item"]');
    act(() => {
      firstRow?.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 41,
          clientY: 21,
        })
      );
    });
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Pull Requests');

    // Enter Issues, filter to 0 matches, then click Back: Issues stays highlighted.
    pressKey(input, 'ArrowUp');
    expect(highlightedOptionText()).toBe('Issues');
    pressKey(input, 'Enter');
    flushFrames();
    input.edit('@issue:zzz', 10);
    flushFrames();
    expect(highlightedOptionText()).toBeNull();
    clickBack('Issues, back to all categories');
    flushFrames();
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Issues');
  });

  it('applies the fixed desktop height to second-level views without locking the root category list', () => {
    const input = renderMenu();
    const bodyNode = () =>
      document.querySelector<HTMLElement>('[data-slot="mention-surface"] > div');
    // Root list itself stays unconstrained so it sizes to the enabled categories.
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(false);

    // Entering Issues locks to the standard fixed panel height.
    pressKey(input, 'ArrowDown');
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@issue:');
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(true);

    // Returning to root drops the fixed height lock.
    pressKey(input, 'Backspace');
    expect(latest.inputValue).toBe('@');
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(false);
  });

  it('keeps file folder drill-downs inside Files with symmetric ArrowLeft/ArrowRight navigation and commits the current folder on click or Enter', () => {
    const categories: MentionCategory[] = [
      {
        id: 'file',
        namespace: 'file',
        label: 'Files',
        icon: 'file',
        status: 'ready',
        getCandidates: (term) =>
          [
            {
              value: 'src/components/mentions/',
              label: 'src/components/mentions/',
              insertText: '@src/components/mentions',
              navigateText: '@src/components/mentions/',
              kind: 'dir' as const,
              icon: 'dir' as const,
              title: 'mentions/',
              hint: 'src/components',
            },
            {
              value: 'src/components/mentions/mention-registry.ts',
              label: 'src/components/mentions/mention-registry.ts',
              insertText: '@src/components/mentions/mention-registry.ts',
              kind: 'file' as const,
              icon: 'file' as const,
              title: 'mention-registry.ts',
              hint: 'src/components/mentions',
            },
          ].filter((entry) => entry.label.includes(term)),
      },
      ...makeCategories().filter((entry) => entry.id !== 'file'),
    ];

    const input = renderMenu(categories);

    // ArrowRight descends into Files, then into mentions/.
    expect(highlightedOptionText()).toBe('Files');
    pressKey(input, 'ArrowRight');
    expect(latest.inputValue).toBe('@file:');
    expect(highlightedOptionText()).toContain('mentions/');

    pressKey(input, 'ArrowRight');
    expect(latest.inputValue).toBe('@src/components/mentions/');
    // Stays scoped to Files with a back button in the header and no redundant `Files` source labels.
    expect(document.querySelector('button[aria-label="Back to Files"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="mention-surface"]')?.textContent).toContain(
      'src/components/mentions/'
    );
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="mention-item"]'));
    expect(rows.every((row) => !row.textContent?.includes('Files'))).toBe(true);

    // Clicking the current-folder row commits `@src/components/mentions` instead of dead-clicking.
    act(() => {
      rows[0]?.click();
    });
    expect(latest.inputValue).toBe('@src/components/mentions ');
    expect(latest.mentions).toEqual([
      { value: 'src/components/mentions/', start: 0, end: 24, kind: 'dir' },
    ]);

    // Typing `@file:src/components/mentions/` also commits the current folder on Enter.
    input.edit('', 0);
    input.edit('@file:src/components/mentions/', 30);
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@src/components/mentions ');
    expect(latest.mentions).toEqual([
      { value: 'src/components/mentions/', start: 0, end: 24, kind: 'dir' },
    ]);

    // Typing `@file:src/components/foo` steps back cleanly via ArrowLeft and `< Files`.
    input.edit('', 0);
    input.edit('@file:src/components/foo', 24);
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@src/components/');
    clickBack('Back to Files');
    expect(latest.inputValue).toBe('@src/');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@file:');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Files');

    // ArrowLeft steps back from recorded drill-down and restores highlight on mentions/.
    pressKey(input, 'ArrowRight');
    pressKey(input, 'ArrowRight');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@file:');
    expect(highlightedOptionText()).toContain('mentions/');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Files');

    // Re-enter Files -> mentions/, commit the directory, remove trailing space,
    // and verify ArrowLeft steps back through the menu instead of jumping over the chip.
    pressKey(input, 'ArrowRight');
    pressKey(input, 'ArrowRight');
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@src/components/mentions ');
    input.edit('@src/components/mentions', 24);
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@src/components/');
    expect(latest.mentions).toEqual([]);
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@src/');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@file:');
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Files');

    // Re-enter Files -> mentions/, ArrowDown to the file, and confirm with ArrowRight.
    pressKey(input, 'ArrowRight');
    pressKey(input, 'ArrowRight');
    pressKey(input, 'ArrowDown');
    expect(highlightedOptionText()).toContain('mention-registry.ts');
    // Option+ArrowRight (altKey) must not commit the highlighted mention.
    pressKey(input, 'ArrowRight', { altKey: true });
    expect(latest.inputValue).toBe('@src/components/mentions/');
    pressKey(input, 'ArrowRight');
    expect(latest.inputValue).toBe('@src/components/mentions/mention-registry.ts ');
    expect(latest.mentions).toEqual([
      {
        value: 'src/components/mentions/mention-registry.ts',
        start: 0,
        end: 44,
        kind: 'file',
      },
    ]);
  });

  it('does not jump into @file: when clicking Back or pressing ArrowLeft on a slash-containing non-file query', () => {
    const input = renderMenu();

    // Enter Issues and type a query containing `/` (e.g. `@issue:ui/mention`).
    pressKey(input, 'ArrowDown');
    pressKey(input, 'Enter');
    input.edit('@issue:ui/mention', 17);

    // ArrowLeft stays inside the text rather than popping into `@file:`.
    pressKey(input, 'ArrowLeft');
    expect(latest.inputValue).toBe('@issue:ui/mention');

    // Clicking Back returns cleanly to `@` (never `@issue:ui/` or `@file:`).
    clickBack('Issues, back to all categories');
    expect(latest.inputValue).toBe('@');
    expect(highlightedOptionText()).toBe('Issues');
  });

  it('keeps the 536x280 detail frame steady across loading, loaded, and filtered-empty states without an empty divider', () => {
    let skillStatus: 'loading' | 'ready' = 'loading';
    const makeAsyncCategories = (): MentionCategory[] => [
      {
        id: 'skill',
        namespace: 'skill',
        label: 'Skills',
        icon: 'skill',
        hasDetail: true,
        status: skillStatus,
        getCandidates: (term) =>
          skillStatus === 'loading'
            ? []
            : [
                {
                  value: 'review',
                  label: 'review',
                  insertText: '$review',
                  kind: 'skill',
                  icon: 'skill',
                  title: 'Review',
                  detail: { title: 'Review', description: 'Review diff' },
                },
              ].filter((candidate) => candidate.label.includes(term)),
      },
    ];

    const input = renderMenu(makeAsyncCategories());
    const surfaceNode = () => document.querySelector<HTMLElement>('[data-slot="mention-surface"]');
    const bodyNode = () =>
      document.querySelector<HTMLElement>('[data-slot="mention-surface"] > div');
    const rootClass = surfaceNode()?.className;

    // Enter Skills while still loading: reserves the 536px width & fixed 280px height,
    // centers Loading… with role="status", and omits an empty right detail column.
    pressKey(input, 'Enter');
    expect(latest.inputValue).toBe('@skill:');
    const loadingClass = surfaceNode()?.className;
    expect(loadingClass).not.toBe(rootClass);
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(true);
    expect(document.querySelector('[data-mention-detail]')).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Loading');

    // Data settles: exact same surface width class and fixed height; real detail pane mounts.
    skillStatus = 'ready';
    host.renderNode(<MenuHarness categories={makeAsyncCategories()} />);
    expect(surfaceNode()?.className).toBe(loadingClass);
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(true);
    expect(document.querySelector('[data-mention-detail]')).not.toBeNull();

    // Filtering to zero matches keeps the same width & height without showing an empty right pane.
    input.edit('@skill:zzz', 10);
    expect(surfaceNode()?.className).toBe(loadingClass);
    expect(bodyNode()?.hasAttribute('data-mention-fixed-height')).toBe(true);
    expect(document.querySelector('[data-mention-detail]')).toBeNull();
  });
});

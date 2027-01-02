// @vitest-environment jsdom
import React, { act, useState } from 'react';
import {
  buildMentionFileIndex,
  getSuggestions,
} from '../src/components/mentions/file-search/engine';
import type {
  FileSearchRequest,
  FileSearchResponse,
} from '../src/components/mentions/file-search/client';

import type { AgentRoleMentionItem } from '../src/components/mentions/mention-agent-role-source';
import type { SkillMentionItem } from '../src/components/mentions/mention-skill-source';
import type {
  PromptShortcut,
  PromptShortcutIndexEntry,
  PromptShortcutRuntime,
} from '@lody/shared/prompt-shortcuts';
import { projectShortcutIndex } from '@lody/shared/prompt-shortcuts';
import type { Mention as MentionRange } from '../src/ui/mention/index';

const skillItems: SkillMentionItem[] = [];
const agentRoleItems: AgentRoleMentionItem[] = [];

let fileEntry: { paths: string[]; fetchedAt: number; truncated: boolean } | null = null;
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Records the `enabled` argument the composer passes to the skills scan. */
const skillScanEnabled: boolean[] = [];
const sessionItems: Array<{
  sessionId: string;
  title: string;
  slug: string;
  activityAt?: number;
  projectKey: 'chat' | `github:${string}` | `local:${string}:${string}`;
}> = [];

vi.mock('../src/components/mentions/mention-project-file-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMentionProjectFiles: () => ({
    fileData: { entry: fileEntry, status: 'ready' as const },
    initializeLazyDirectory: async () => undefined,
    getKnownFileTokens: () => new Set<string>(),
  }),
}));

vi.mock('../src/components/mentions/mention-skill-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMentionProjectSkills: (_source: unknown, enabled: boolean) => {
    skillScanEnabled.push(enabled);
    return {
      skillState: { status: enabled ? ('ready' as const) : ('idle' as const) },
      skillItems,
      knownSkillTokens: new Set<string>(),
    };
  },
}));

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionMentionItems: () => sessionItems,
}));

// Agent Roles read the visible-machine index, which needs the authenticated
// Convex context; the same reason the session source above is stubbed.
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => agentRoleItems,
}));

import { Provider, createStore } from 'jotai';
import { currentWorkspaceIdAtom } from '../src/atoms';
import { UserMessageEditor } from '../src/components/ai-gui/user-message-editor';
import { CombinedMentionTextarea } from '../src/components/mentions/combined-mention-textarea';
import { PromptShortcutRuntimeProvider } from '../src/providers/prompt-shortcut-provider';
import { __resetIssuePrFetchFreshnessForTests } from '../src/components/mentions/issue-pr-hash-mention';
import { composerIn } from './composer-test-utils';
import { initI18n } from '../src/i18n';
import { commands } from '../src/lib/commands';
import { __resetPlatformCacheForTests } from '../src/lib/commands/platform';
import { invalidateGitHubTokensForWorkspace } from '../src/lib/github-token';
import { installGitHubTokenPort } from '../src/lib/github-token-port';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('CombinedMentionTextarea mention enablement and activation', () => {
  let root: Root;
  let container: HTMLDivElement;
  let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined;

  beforeEach(async () => {
    await initI18n('en');
    originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    fileEntry = null;
    skillScanEnabled.length = 0;
    skillItems.length = 0;
    agentRoleItems.length = 0;
    sessionItems.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    __resetIssuePrFetchFreshnessForTests();
    vi.useRealTimers();
    container.remove();
    if (originalScrollIntoView) {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    } else {
      delete (
        HTMLElement.prototype as { scrollIntoView?: typeof HTMLElement.prototype.scrollIntoView }
      ).scrollIntoView;
    }
  });

  async function render(props: {
    value: string;
    workspaceId?: string;
    skillAgent?: { machineId?: string; cliType?: string; agentType?: string };
    mentionSource?: unknown;
    commandsEnabled?: boolean;
    availableCommands?: Array<{ name: string; description: string }>;
    enablePromptShortcuts?: boolean;
    shortcutRuntime?: PromptShortcutRuntime;
    onMentionRangesChange?: (ranges: MentionRange[]) => void;
  }) {
    const store = props.workspaceId ? createStore() : null;
    if (store && props.workspaceId) {
      store.set(currentWorkspaceIdAtom, props.workspaceId as never);
    }
    function ControlledComposer() {
      const [value, setValue] = React.useState(props.value);
      let content = (
        <CombinedMentionTextarea
          value={value}
          onValueChange={setValue}
          skillAgent={props.skillAgent as never}
          mentionSource={props.mentionSource as never}
          commandsEnabled={props.commandsEnabled}
          availableCommands={props.availableCommands}
          enablePromptShortcuts={props.enablePromptShortcuts}
          onMentionRangesChange={props.onMentionRangesChange}
          resetOnEmpty={false}
        />
      );
      if (props.shortcutRuntime) {
        content = (
          <PromptShortcutRuntimeProvider runtime={props.shortcutRuntime}>
            {content}
          </PromptShortcutRuntimeProvider>
        );
      }
      return store ? <Provider store={store}>{content}</Provider> : content;
    }

    await act(async () => {
      root.render(<ControlledComposer />);
    });
  }

  function textarea() {
    return container.querySelector('[data-composer-editor], textarea')
      ? composerIn(container)
      : null;
  }

  /**
   * The `<Mention>` tree renders a real `<label>`; the plain-textarea fallback
   * only sets `aria-label`. That is the observable difference between a
   * composer that can mention and one that silently cannot.
   */
  function mentionTreeMounted() {
    return container.querySelector('label') !== null;
  }

  function highlightedRowText() {
    return document.querySelector<HTMLElement>('[data-slot="mention-item"][data-highlighted]')
      ?.textContent;
  }

  /** Types into the composer the way the mention primitive observes it. */
  async function typeInto(value: string) {
    const input = textarea();
    if (!input) throw new Error('composer textarea missing');
    input.focus();
    input.edit(value, value.length);
    await act(async () => {});
  }

  it.each(['/', '、'])(
    'opens and filters commands from %s, then commits the slash form',
    async (trigger) => {
      await render({
        value: '',
        availableCommands: [
          { name: 'review', description: 'Review changes' },
          { name: 'compact', description: 'Compact history' },
        ],
      });
      await typeInto(trigger);
      expect(document.body.textContent).toContain('Review changes');
      expect(document.body.textContent).toContain('Compact history');
      await typeInto(`${trigger}rev`);
      expect(document.body.textContent).toContain('Review changes');
      expect(document.body.textContent).not.toContain('Compact history');
      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      });
      expect(textarea()!.value.trimEnd()).toBe('/review');
    }
  );

  it.each(['text 、rev', '、rev argument', 'text /rev', '/rev argument'])(
    'does not offer commands for mixed prompt %s',
    async (value) => {
      await render({
        value: '',
        availableCommands: [{ name: 'review', description: 'Review changes' }],
      });
      await typeInto(value);
      expect(document.querySelector('[data-slot="mention-item"]')).toBeNull();
      expect(textarea()!.value).toBe(value);
    }
  );

  it.each(['@file:', '@', '@other:'])(
    'shows asynchronous file search state and commits %s results through the composer',
    async (prefix) => {
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
      let respond: ((data: FileSearchResponse) => void) | undefined;
      let query: Extract<FileSearchRequest, { type: 'query' }> | undefined;
      vi.stubGlobal(
        'Worker',
        class {
          onmessage: ((event: { data: FileSearchResponse }) => void) | null = null;
          onerror = null;
          onmessageerror = null;
          constructor() {
            respond = (data) => this.onmessage?.({ data });
          }
          postMessage(message: FileSearchRequest) {
            if (message.type === 'query') query = message;
          }
          terminate() {}
        }
      );
      fileEntry = {
        paths:
          prefix === '@other:'
            ? ['src/other:Composer.tsx', 'src/other:Other.ts']
            : ['src/Composer.tsx', 'src/Other.ts'],
        fetchedAt: 1,
        truncated: false,
      };
      const selectedPath = prefix === '@other:' ? 'src/other:Other.ts' : 'src/Other.ts';
      // A file row reads its name, then the folder it sits in.
      const selectedRowText = `${selectedPath.slice(4)}src`;
      try {
        await render({ value: '', mentionSource: { kind: 'local', localProjectId: 'project-1' } });
        await typeInto(`${prefix}Composer`);
        expect(document.body.textContent).toContain('Loading');
        await act(async () => respond?.({ type: 'ready' }));
        if (!query) throw new Error('Expected file query');
        const initial = query;
        await typeInto(`${prefix}Other`);
        await act(async () =>
          respond?.({
            type: 'result',
            id: initial.id,
            term: initial.term,
            items: getSuggestions(buildMentionFileIndex(fileEntry)!, initial.term),
          })
        );
        expect(
          document.querySelector('[data-slot="mention-item"]')?.textContent ?? ''
        ).not.toContain('Composer.tsx');
        const current = query;
        await act(async () =>
          respond?.({
            type: 'result',
            id: current.id,
            term: current.term,
            items: getSuggestions(buildMentionFileIndex(fileEntry)!, current.term),
          })
        );
        const row = Array.from(
          document.querySelectorAll<HTMLElement>('[data-slot="mention-item"]')
        ).find((element) => element.textContent?.includes(selectedRowText));
        expect(row).toBeDefined();
        await act(async () => vi.advanceTimersToNextFrame());
        if (prefix === '@') {
          expect(highlightedRowText()).toContain('Other.tssrc');
          await act(async () =>
            textarea()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
          );
        } else {
          await act(async () => row?.click());
        }
        expect(textarea()?.value).toContain(`@${selectedPath}`);
        expect(textarea()?.value).not.toContain('file:');
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    }
  );

  it('expands and reanchors an edited session mention before saving and ignores IME submit', async () => {
    sessionItems.push({
      sessionId: 'other-session',
      title: 'Other session',
      slug: 'other-session',
      projectKey: 'chat',
    });
    let saved: Parameters<React.ComponentProps<typeof UserMessageEditor>['onSave']>[0] | undefined;
    function Editor() {
      const [value, setValue] = useState('  @other-session  ');
      return (
        <UserMessageEditor
          value={value}
          onChange={setValue}
          onCancel={() => undefined}
          onSave={(submission) => {
            saved = submission;
          }}
          isSaving={false}
          conversationFontSize={13}
        />
      );
    }
    await act(async () => root.render(<Editor />));
    await act(async () => {
      textarea()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(saved).toBeUndefined();
    await act(async () => {
      textarea()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(saved?.text).toContain('lody://session/other-session');
    expect(saved?.text).toBe(saved?.text.trim());
    expect(saved?.spans).toEqual([
      expect.objectContaining({ start: 0, kind: 'session', target: 'other-session' }),
    ]);
    expect(saved!.text.slice(saved!.spans![0]!.start, saved!.spans![0]!.end)).toContain(
      'lody://session/other-session'
    );
  });

  it('leaves a multiline quote before Escape cancels editing a sent message', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const draft = '> first\n> second\nQuestion';
    function Editor() {
      const [value, setValue] = useState(draft);
      const [editing, setEditing] = useState(true);
      return editing ? (
        <UserMessageEditor
          value={value}
          onChange={setValue}
          onCancel={() => setEditing(false)}
          onSave={() => undefined}
          isSaving={false}
          conversationFontSize={13}
        />
      ) : null;
    }
    await act(async () => root.render(<Editor />));
    const input = textarea()!;
    const escape = (isComposing = false) =>
      act(async () => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            isComposing,
          })
        );
      });
    // Let the editor place its initial caret before moving into the quote.
    await act(async () => vi.advanceTimersToNextFrame());
    input.setSelectionRange(4);
    await escape(true);
    expect(input.selectionStart).toBe(4);
    await escape();
    expect(textarea()!.value).toBe(draft);
    expect(input.selectionStart).toBe(draft.indexOf('Question'));
    await escape();
    expect(textarea()).toBeNull();
  });

  it('shows platform-appropriate decorative shortcut hints and handles Escape / Ctrl+Enter', async () => {
    try {
      vi.stubGlobal('__LODY_PLATFORM__', { os: 'darwin' });
      __resetPlatformCacheForTests();

      let canceled = 0;
      let savedText: string | undefined;

      const renderEditor = async (isSaving: boolean) => {
        await act(async () =>
          root.render(
            <UserMessageEditor
              value="please rerun"
              onChange={() => undefined}
              onCancel={() => {
                canceled += 1;
              }}
              onSave={(submission) => {
                savedText = submission.text;
              }}
              isSaving={isSaving}
              conversationFontSize={13}
            />
          )
        );
      };

      await renderEditor(false);

      const getHintKbds = () =>
        Array.from(container.querySelectorAll('kbd')).map((el) => el.textContent);
      expect(getHintKbds()).toEqual(['Esc', '⌘↵']);
      expect(container.querySelector('kbd')?.parentElement?.getAttribute('aria-hidden')).toBe(
        'true'
      );

      // Escape cancels when idle, but is ignored while saving.
      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });
      expect(canceled).toBe(1);

      await renderEditor(true);
      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });
      expect(canceled).toBe(1);

      // Non-Mac platforms show Ctrl+↵ and submit on Ctrl+Enter.
      vi.stubGlobal('__LODY_PLATFORM__', { os: 'linux' });
      __resetPlatformCacheForTests();
      await renderEditor(false);
      expect(getHintKbds()).toEqual(['Esc', 'Ctrl+↵']);

      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
      });
      expect(savedText).toBe('please rerun');
    } finally {
      vi.unstubAllGlobals();
      __resetPlatformCacheForTests();
    }
  });

  it('starts in the current project and toggles without losing query or focus', async () => {
    sessionItems.push(
      {
        sessionId: 'current',
        title: 'Current parser work',
        slug: 'current-parser-work',
        activityAt: 2,
        projectKey: 'github:lodyai/lody',
      },
      {
        sessionId: 'other',
        title: 'Other parser work',
        slug: 'other-parser-work',
        activityAt: 1,
        projectKey: 'github:lodyai/other',
      }
    );
    await render({
      value: '',
      mentionSource: { kind: 'github', repoFullName: ' LodyAI/Lody ' },
    });
    await typeInto('@session:parser');

    const input = textarea();
    if (!input) throw new Error('composer textarea missing');
    expect(document.body.textContent).toContain('Current parser work');
    expect(document.body.textContent).not.toContain('Other parser work');
    expect(document.body.textContent).toContain('Current project');

    const toggle = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Session project scope"] button'
      )
    ).find((button) => button.textContent === 'All projects');
    if (!toggle) throw new Error('scope toggle missing');
    await act(async () => {
      toggle.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      toggle.click();
    });

    expect(input.value).toBe('@session:parser');
    expect(document.activeElement).toBe(input.element);
    expect(document.body.textContent).toContain('Other parser work');
    expect(document.body.textContent).toContain('All projects');

    // Going back within the same open menu preserves the temporary scope.
    await typeInto('@');
    await typeInto('@session:parser');
    expect(document.body.textContent).toContain('Other parser work');

    // Closing the menu resets the next open to the current project.
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    await typeInto('');
    await typeInto('@session:parser');
    expect(document.body.textContent).not.toContain('Other parser work');
    expect(document.body.textContent).toContain('Current project');
  });

  it.each([
    { name: 'No project', projectKey: 'chat' as const, mentionSource: undefined },
    {
      name: 'GitHub project',
      projectKey: 'github:lodyai/lody' as const,
      mentionSource: { kind: 'github', repoFullName: 'lodyai/lody' },
    },
    {
      name: 'local project',
      projectKey: 'local:machine-1:project-1' as const,
      mentionSource: { kind: 'local', machineId: 'machine-1', localProjectId: 'project-1' },
    },
  ])(
    'distinguishes unmatched searches from an empty $name scope',
    async ({ projectKey, mentionSource }) => {
      for (let index = 0; index < 14; index++) {
        sessionItems.push({
          sessionId: `scoped-${index}`,
          title: `Scoped conversation ${index}`,
          slug: `scoped-conversation-${index}`,
          activityAt: 14 - index,
          projectKey,
        });
      }
      sessionItems.push({
        sessionId: 'other',
        title: 'Elsewhere parser work',
        slug: 'elsewhere-parser-work',
        activityAt: 1,
        projectKey: 'github:lodyai/other',
      });
      await render({ value: '', mentionSource });
      await typeInto('@');
      const category = Array.from(
        document.querySelectorAll<HTMLElement>('[data-slot="mention-item"]')
      ).find((row) => row.textContent === 'Sessions');
      if (!category) throw new Error('Sessions category missing');
      await act(async () => category.click());

      const rows = () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-slot="mention-item"]')).map(
          (row) => row.textContent
        );
      const initialRows = rows();
      expect(initialRows).toHaveLength(14);
      expect(textarea()!.value).toBe('@session:');

      for (const query of ['zzzzunmatched', 'elsewhere']) {
        await typeInto(`@session:${query}`);
        expect(rows()).toEqual([]);
        expect(document.body.textContent).toContain(`Nothing matches “${query}”`);
        expect(document.body.textContent).not.toContain('There are no other sessions');
        expect(textarea()!.value).toBe(`@session:${query}`);
        expect(document.activeElement).toBe(textarea()?.element);
        await typeInto('@session:');
        expect(rows()).toEqual(initialRows);
      }

      await typeInto('@session:elsewhere');
      await act(async () => {
        commands.execute('mention.toggleSessionProjectScope');
      });
      expect(textarea()!.value).toBe('@session:elsewhere');
      expect(document.activeElement).toBe(textarea()?.element);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toContain('Elsewhere parser work');
      await typeInto('@session:zzzzunmatched');
      expect(document.body.textContent).toContain('Nothing matches “zzzzunmatched”');
      await typeInto('@session:');
      expect(rows()).toHaveLength(15);
      await act(async () => {
        commands.execute('mention.toggleSessionProjectScope');
      });
      expect(rows()).toEqual(initialRows);
    }
  );

  it.each([
    { mentionSource: undefined, message: 'There are no other sessions without a project.' },
    {
      mentionSource: { kind: 'github', repoFullName: 'lodyai/lody' },
      message: 'There are no other sessions in the current project.',
    },
  ])('offers all projects from an empty scope: $message', async ({ mentionSource, message }) => {
    sessionItems.push({
      sessionId: 'other',
      title: 'Cross project session',
      slug: 'cross-project-session',
      activityAt: 1,
      projectKey: 'github:lodyai/other',
    });
    await render({
      value: '',
      mentionSource,
    });

    expect(commands.execute('mention.toggleSessionProjectScope')).toBe(false);
    await typeInto('@session:');
    expect(document.body.textContent).toContain(message);
    expect(document.body.textContent).toContain('View all projects');
    await typeInto('@session:cross');
    expect(document.body.textContent).toContain(message);
    expect(document.body.textContent).not.toContain('Cross project session');

    expect(commands.execute('mention.toggleSessionProjectScope')).toBe(true);
    await act(async () => Promise.resolve());
    expect(document.body.textContent).toContain('Cross project session');

    await typeInto('@');
    expect(commands.execute('mention.toggleSessionProjectScope')).toBe(false);
  });

  it('does not let a hidden retained composer own the scope command', async () => {
    sessionItems.push({
      sessionId: 'other',
      title: 'Other session',
      slug: 'other-session',
      activityAt: 1,
      projectKey: 'chat',
    });
    await render({ value: '', commandsEnabled: false });
    await typeInto('@session:');

    expect(commands.execute('mention.toggleSessionProjectScope')).toBe(false);
  });

  it.each(['$', '￥', '¥'])(
    'preloads on mount, opens skills from %s and commits the dollar form',
    async (trigger) => {
      for (const token of ['review', 'research']) {
        skillItems.push({
          token,
          dir: '.agents/skills',
          scope: 'project',
          skill: {
            id: token,
            name: token,
            relativePath: `.agents/skills/${token}/SKILL.md`,
            isSymlink: false,
          },
        });
      }
      await render({ value: '', skillAgent: { machineId: 'machine-1' } });
      expect(skillScanEnabled).toContain(true);
      await typeInto(`Use ${trigger}`);
      expect(document.body.textContent).toContain('review');
      expect(document.body.textContent).toContain('research');
      await typeInto(`Use ${trigger}rev`);
      expect(document.body.textContent).toContain('review');
      expect(document.body.textContent).not.toContain('research');
      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      });
      expect(textarea()!.value.trimEnd()).toBe('Use $review');
    }
  );

  it.each(['$', '￥', '¥'])('keeps %s plain when skills are unavailable', async (trigger) => {
    await render({ value: '', availableCommands: [{ name: 'review', description: 'Review' }] });
    await typeInto(`${trigger}review`);
    expect(document.querySelector('[data-slot="mention-item"]')).toBeNull();
    expect(textarea()!.value).toBe(`${trigger}review`);
  });

  it.each(['￥', '¥'])('preserves an unselected %s query on dismissal', async (trigger) => {
    await render({ value: '', skillAgent: { machineId: 'machine-1' } });
    await typeInto(`${trigger}unknown`);
    await act(async () => {
      textarea()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(textarea()!.value).toBe(`${trigger}unknown`);
    expect(document.querySelector('[data-slot="mention-item"]')).toBeNull();
  });

  it('hides Issues and Pull Requests for unlinked repositories and recovers once linked', async () => {
    let repoLinked = false;
    let tokenRequests = 0;
    const uninstallPort = installGitHubTokenPort({
      getRepoToken: async () => {
        tokenRequests += 1;
        if (!repoLinked) {
          return {
            success: false,
            errorCode: 'repo_not_linked',
            errorMessage:
              'Repository acme/unlinked is not linked to your workspace. Add it in Settings → Integrations → GitHub.',
          };
        }
        return {
          success: true,
          token: 'ghs_linked',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      },
      getOperationToken: async () => ({
        success: false,
        errorCode: 'repo_not_linked',
        errorMessage: 'not linked',
      }),
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify([
            {
              number: 42,
              title: 'Linked repo issue',
              state: 'open',
              updated_at: '2026-01-01T00:00:00Z',
              html_url: 'https://github.com/acme/unlinked/issues/42',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );

    try {
      await render({
        value: '',
        workspaceId: 'ws-1',
        mentionSource: {
          kind: 'github',
          repoFullName: 'acme/unlinked',
          issuePrEnabled: false,
        },
      });
      await typeInto('@');
      expect(document.body.textContent).toContain('Files');
      expect(document.body.textContent).not.toContain('Issues');
      expect(document.body.textContent).not.toContain('Pull Requests');
      expect(tokenRequests).toBe(0);

      await render({
        value: '',
        workspaceId: 'ws-1',
        mentionSource: {
          kind: 'local',
          machineId: 'machine-1',
          workspaceId: 'ws-1',
          localProjectId: 'project-1',
          githubRepoFullName: 'acme/unlinked',
        },
      });
      await typeInto('@linked');
      await act(async () => {
        await Promise.resolve();
      });

      expect(tokenRequests).toBe(1);
      expect(document.body.textContent).not.toContain('is not linked to your workspace');
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(document.body.textContent).not.toContain('Issues');
      expect(document.body.textContent).not.toContain('Pull Requests');

      await typeInto('');
      await typeInto('@again');
      await act(async () => {
        await Promise.resolve();
      });
      expect(tokenRequests).toBe(1);
      expect(document.body.textContent).not.toContain('Issues');

      repoLinked = true;
      await act(async () => {
        invalidateGitHubTokensForWorkspace('ws-1');
      });
      await typeInto('');
      await typeInto('@Linked');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain('Linked repo issue');
    } finally {
      fetchSpy.mockRestore();
      uninstallPort();
    }
  });

  it('lists and inserts prompt shortcuts whose bodies contain mentions', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const makeShortcut = (overrides: Partial<PromptShortcut>): PromptShortcut => ({
      v: 1,
      id: 'shortcut-1',
      workspaceId: 'ws-1',
      ownerUserId: 'user-1',
      name: 'Ask Reviewer',
      slug: 'ask-reviewer',
      prompt: 'Ask @Reviewer to inspect this.',
      mentions: [
        {
          start: 4,
          end: 13,
          label: '@Reviewer',
          target: { kind: 'agent_role', agentRoleId: 'role-1' },
        },
      ],
      scope: {},
      revision: 'rev-1',
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    });

    const localProject = { kind: 'local' as const, id: 'project-1', machineId: 'machine-1' };
    const shortcuts: PromptShortcut[] = [
      makeShortcut({}),
      makeShortcut({
        id: 'shortcut-offline',
        name: 'Ask Offline',
        slug: 'ask-offline',
        prompt: 'Ask @Offline to inspect.',
        mentions: [
          {
            start: 4,
            end: 12,
            label: '@Offline',
            target: { kind: 'agent_role', agentRoleId: 'role-offline' },
          },
        ],
      }),
      makeShortcut({
        id: 'shortcut-file',
        name: 'Check Entry',
        slug: 'check-entry',
        prompt: 'Inspect @src/index.ts carefully.',
        mentions: [
          {
            start: 8,
            end: 21,
            label: '@src/index.ts',
            target: { kind: 'file', project: localProject, path: 'src/index.ts' },
          },
        ],
        scope: { project: localProject, machineId: 'machine-1' },
      }),
    ];
    const entries: PromptShortcutIndexEntry[] = shortcuts.map((item) =>
      projectShortcutIndex(item, item.id)
    );
    const snapshot = { entries, pendingIds: [], errors: {}, loading: false };
    const shortcutRuntime = {
      workspaceId: 'ws-1',
      userId: 'user-1',
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      read: async (entry: PromptShortcutIndexEntry) =>
        shortcuts.find((item) => item.id === entry.id)!,
    } as unknown as PromptShortcutRuntime;

    agentRoleItems.push(
      {
        slug: 'Reviewer',
        value: 'role-1',
        label: 'Reviewer',
        role: {
          v: 1,
          id: 'role-1' as never,
          ownerUserId: 'user-1',
          visibility: 'workspace',
          name: 'Reviewer',
          machineId: 'machine-1' as never,
          agentConfigId: 'agent-1' as never,
          runConfig: {},
          createdAt: 0,
          updatedAt: 0,
          revision: 1,
        },
        availability: { kind: 'available' },
      },
      {
        slug: 'Offline',
        value: 'role-offline',
        label: 'Offline',
        role: {
          v: 1,
          id: 'role-offline' as never,
          ownerUserId: 'user-1',
          visibility: 'workspace',
          name: 'Offline',
          machineId: 'machine-2' as never,
          agentConfigId: 'agent-2' as never,
          runConfig: {},
          createdAt: 0,
          updatedAt: 0,
          revision: 1,
        },
        availability: { kind: 'unavailable', reason: 'machine_offline' },
      }
    );

    let committedRanges: MentionRange[] = [];
    await render({
      value: '',
      workspaceId: 'ws-1',
      enablePromptShortcuts: true,
      shortcutRuntime,
      mentionSource: {
        kind: 'local',
        workspaceId: 'ws-1',
        machineId: 'machine-1',
        localProjectId: 'project-1',
      },
      onMentionRangesChange: (ranges) => {
        committedRanges = ranges;
      },
    });

    // `@shortcut:` lists shortcuts with available role/file mentions and omits offline dependencies.
    await typeInto('@shortcut:');
    expect(document.body.textContent).toContain('/ask-reviewer');
    expect(document.body.textContent).toContain('/check-entry');
    expect(document.body.textContent).not.toContain('/ask-offline');

    // Exact match surfaces the offline dependency reason as disabled.
    await typeInto('@shortcut:ask-offline');
    expect(document.body.textContent).toContain('/ask-offline');
    expect(document.body.textContent).toContain('Required machine is offline.');

    // Selecting a shortcut with an Agent Role mention inserts its body and committed range.
    await typeInto('@shortcut:ask-reviewer');
    await act(async () => {
      vi.runAllTimers();
    });
    await act(async () => {
      textarea()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(textarea()!.value).toBe('Ask @Reviewer to inspect this.');
    expect(committedRanges).toEqual([{ start: 4, end: 13, kind: 'agent_role', value: 'role-1' }]);

    // Selecting a local-project file shortcut works via `/` even without an explicit skillAgent.
    await typeInto('/check-entry');
    await act(async () => {
      vi.runAllTimers();
    });
    await act(async () => {
      textarea()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(textarea()!.value).toBe('Inspect @src/index.ts carefully.');
    expect(committedRanges).toEqual([{ start: 8, end: 21, kind: 'file', value: 'src/index.ts' }]);
  });
});

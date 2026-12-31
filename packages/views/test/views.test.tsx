import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';
import { BrowserPreviewToolbar } from '../src/browser-preview/browser-preview-toolbar';
import {
  ComposerShell,
  FastModeToggleView,
  RepoBranchPickerBar,
  RunConfigTriggerChip,
  type FastModeTier,
} from '../src/composer/composer-view';
import {
  AssistantEditedFiles,
  ConversationStreamView,
  TerminalOutputCard,
  ThinkingBlockView,
  ToolCallCard,
  type ConversationMessage,
} from '../src/conversation';
import { ChangesFileList, DiffPatchView } from '../src/diff-viewer/diff-patch-view';
import { TreeView } from '../src/file-tree/tree-view';
import { MarkdownView } from '../src/markdown/markdown-view';
import { MentionMenuView, SlashCommandMenuView } from '../src/mentions/mention-menu-view';
import {
  AskUserQuestionCard,
  type AskUserQuestionAnswers,
  type AskUserQuestionPermissionMeta,
} from '../src/sessions/ask-user-question-card';
import { PullRequestSummaryView } from '../src/sessions/pr-summary-view';
import { PullRequestBadge } from '../src/sessions/pull-request-badge';
import { SessionGoalBanner } from '../src/sessions/session-goal-banner';
import type { SessionGoalCommand, SessionGoalView } from '../src/sessions/session-goal-status';
import { SessionInfoCard } from '../src/sessions/session-info-card';
import { SessionListRow } from '../src/sessions/session-list-row';
import { ConversationDropOverlay } from '../src/shared/conversation-drop-overlay';
import { WorktreeCheckboxPill } from '../src/shared/workdir-mode-selector';
import { QuotaCard } from '../src/usage/quota-card';
import { UsageCalendarView } from '../src/usage/usage-calendar-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = window.MouseEvent;
}

function createTestI18n() {
  const instance = createInstance();
  void instance.init({
    lng: 'en',
    fallbackLng: 'en',
    initImmediate: false,
    showSupportNotice: false,
    resources: { en: { translation: {} } },
    interpolation: { escapeValue: false },
  });
  return instance;
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;

async function renderIntoDom(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const i18n = createTestI18n();
  await act(async () => {
    root!.render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
  });
  return host;
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

describe('@lody/views standalone rendering and interactions', () => {
  test('SessionGoalBanner renders under SSR and dispatches goal commands without app providers', async () => {
    const goal: SessionGoalView = {
      type: 'goal',
      threadId: 'goal-1',
      objective: 'Ship pure view components',
      status: 'active',
      tokensUsed: 12_400,
      tokenBudget: 50_000,
      timeUsedSeconds: 16,
    };

    const i18n = createTestI18n();
    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SessionGoalBanner
          goal={goal}
          commands={['pause', 'resume', 'clear']}
          onGoalCommand={() => {}}
        />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('Ship pure view components');
    expect(ssrHtml).toContain('12.4K');

    const commands: SessionGoalCommand[] = [];
    const container = await renderIntoDom(
      <SessionGoalBanner
        goal={goal}
        commands={['pause', 'resume', 'clear']}
        onGoalCommand={(cmd) => commands.push(cmd)}
      />
    );

    const buttons = Array.from(container.querySelectorAll('button'));
    const pauseButton = buttons.find((b) => b.textContent?.includes('Pause'));
    expect(pauseButton).toBeTruthy();

    await act(async () => {
      pauseButton!.click();
    });
    expect(commands).toEqual(['pause']);
  });

  test('AskUserQuestionCard renders under SSR and submits single-select answers standalone', async () => {
    const meta: AskUserQuestionPermissionMeta = {
      source: 'lody',
      version: 1,
      allowCustomAnswer: true,
      questions: [
        {
          id: 'q1',
          header: 'Choice',
          question: 'Pick a target package',
          multiSelect: false,
          options: [
            { label: '@lody/views', description: 'Pure product views' },
            { label: '@lody/ui', description: 'Base primitives' },
          ],
        },
      ],
    };

    const i18n = createTestI18n();
    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <AskUserQuestionCard
          meta={meta}
          mode={{
            kind: 'interactive',
            isReady: true,
            isPendingSubmit: false,
            isPendingCancel: false,
            disabled: false,
            onSubmit: () => {},
            onCancel: () => {},
          }}
        />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('Pick a target package');
    expect(ssrHtml).toContain('@lody/views');

    let submitted: AskUserQuestionAnswers | null = null;
    const container = await renderIntoDom(
      <AskUserQuestionCard
        meta={meta}
        mode={{
          kind: 'interactive',
          isReady: true,
          isPendingSubmit: false,
          isPendingCancel: false,
          disabled: false,
          onSubmit: (answers) => {
            submitted = answers;
          },
          onCancel: () => {},
        }}
      />
    );

    const optionButton = Array.from(container.querySelectorAll('[role="button"]')).find((el) =>
      el.textContent?.includes('@lody/views')
    ) as HTMLElement | undefined;
    expect(optionButton).toBeTruthy();

    await act(async () => {
      optionButton!.click();
    });

    const submitButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Submit')
    );
    expect(submitButton?.disabled).toBe(false);

    await act(async () => {
      submitButton!.click();
    });
    expect(submitted).toEqual({ q1: '@lody/views' });

    const pendingReadonlySsr = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <AskUserQuestionCard meta={meta} mode={{ kind: 'readonly_pending' }} />
      </I18nextProvider>
    );
    expect(pendingReadonlySsr).toContain('Pick a target package');
    expect(pendingReadonlySsr).toContain('@lody/views');
    expect(pendingReadonlySsr).toContain('Waiting for the author');
    expect(pendingReadonlySsr).not.toContain('Answered');
    expect(pendingReadonlySsr).not.toContain('<input');
  });

  test('WorktreeCheckboxPill and ConversationDropOverlay render cleanly standalone', async () => {
    let checked = false;
    const container = await renderIntoDom(
      <>
        <WorktreeCheckboxPill
          checked={checked}
          onCheckedChange={(next) => {
            checked = next;
          }}
        />
        <ConversationDropOverlay active kind="files" />
      </>
    );

    expect(container.querySelector('[data-testid="conversation-drop-overlay"]')).toBeTruthy();
    const checkbox = container.querySelector('button[role="checkbox"]') as HTMLButtonElement | null;
    expect(checkbox).toBeTruthy();
    // Enabled WorktreeCheckboxPill wraps the pill in a Tooltip trigger as well as when disabledReason is passed.
    expect(checkbox!.closest('[data-popup-open], span')).toBeTruthy();
    await act(async () => {
      checkbox!.click();
    });
    expect(checked).toBe(true);
  });

  test('Phase 3A views (MarkdownView, PullRequestBadge, PullRequestSummaryView, DiffPatchView, ChangesFileList) render under SSR and handle selection', async () => {
    const i18n = createTestI18n();
    const pr = {
      url: 'https://github.com/loro-dev/lody/pull/42',
      number: 42,
      status: 'open' as const,
    };
    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <MarkdownView text="Hello **Lody** `views`" />
        <PullRequestBadge pr={pr} />
        <PullRequestSummaryView
          pr={pr}
          title="Extract @lody/views"
          author="leon"
          baseBranch="main"
          headBranch="feat/views"
          additions={120}
          deletions={15}
          changedFilesCount={4}
          bodyMarkdown="Pure views for docs and desktop."
          checks={[{ name: 'typecheck', status: 'pass', detail: '12s' }]}
        />
        <DiffPatchView
          filePath="packages/views/src/index.ts"
          patch={'@@ -1,2 +1,3 @@\n line1\n+line2\n-line3'}
          additions={1}
          deletions={1}
        />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('<strong>Lody</strong>');
    expect(ssrHtml).toContain('#42');
    expect(ssrHtml).toContain('Extract @lody/views');
    expect(ssrHtml).toContain('typecheck');
    expect(ssrHtml).toContain('packages/views/src/index.ts');

    let selectedPath: string | null = null;
    const container = await renderIntoDom(
      <ChangesFileList
        files={[
          { path: 'src/a.ts', status: 'modified', additions: 5, deletions: 2 },
          { path: 'src/b.ts', status: 'added', additions: 10, deletions: 0 },
        ]}
        selectedPath="src/a.ts"
        onSelectFile={(path) => {
          selectedPath = path;
        }}
      />
    );
    const secondRow = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('b.ts')
    );
    expect(secondRow).toBeTruthy();
    await act(async () => {
      secondRow!.click();
    });
    expect(selectedPath).toBe('src/b.ts');
  });

  test('Phase 3B views (QuotaCard and UsageCalendarView) render under SSR and toggle metrics', async () => {
    const i18n = createTestI18n();
    const days = [
      { date: '2026-03-01', tokens: 1_200_000, costUSD: 4.8 },
      { date: '2026-03-02', tokens: 2_400_000, costUSD: 9.6 },
    ];
    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <QuotaCard
          machine={{
            id: 'm1',
            name: 'Mac Studio',
            meta: 'darwin | v0.31.13',
            online: true,
            providers: [
              {
                provider: 'claude',
                name: 'Claude',
                windows: [{ label: '5h', usedPercent: 45, resetLabel: 'Resets in 3h' }],
              },
            ],
          }}
        />
        <UsageCalendarView
          days={days}
          totalTokens={3_600_000}
          totalCostUSD={14.4}
          topModels={[
            { modelId: 'gpt-5.3-codex', label: 'gpt-5.3-codex', tokens: 3_600_000, costUSD: 14.4 },
          ]}
        />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('Mac Studio');
    expect(ssrHtml).toContain('45%');
    expect(ssrHtml).toContain('gpt-5.3-codex');

    const container = await renderIntoDom(
      <UsageCalendarView
        days={days}
        totalTokens={3_600_000}
        totalCostUSD={14.4}
        topModels={[
          { modelId: 'gpt-5.3-codex', label: 'gpt-5.3-codex', tokens: 3_600_000, costUSD: 14.4 },
        ]}
      />
    );
    const costToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')
    ).find((b) => b.textContent?.toLowerCase().includes('cost'));
    expect(costToggle).toBeTruthy();
    await act(async () => {
      costToggle!.click();
    });
    expect(costToggle!.getAttribute('aria-selected')).toBe('true');
  });

  test('Phase 3C views (SessionListRow, SessionInfoCard, TreeView, BrowserPreviewToolbar, Composer, Mentions) work standalone', async () => {
    const i18n = createTestI18n();
    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SessionListRow
          session={{
            id: 's1',
            title: 'Refactor pure views',
            status: 'working',
            branch: 'feat/views',
            updatedLabel: '2m',
          }}
          selected
        />
        <SessionInfoCard
          info={{
            title: 'Refactor pure views',
            repository: 'loro-dev/lody',
            branch: 'feat/views',
            machineName: 'Mac Studio',
            machineOnline: true,
            additions: 42,
            deletions: 7,
          }}
        />
        <TreeView
          data={[
            {
              id: 'packages',
              name: 'packages',
              children: [{ id: 'views', name: 'views' }],
            },
          ]}
        />
        <BrowserPreviewToolbar url="http://127.0.0.1:5173" annotating />
        <ComposerShell
          value="Ship it"
          placeholder="Ask anything"
          headerSlot={
            <RepoBranchPickerBar
              repositories={[{ value: 'loro-dev/lody', label: 'loro-dev/lody' }]}
              selectedRepo="loro-dev/lody"
              onSelectRepo={() => {}}
              branches={[{ value: 'main', label: 'main' }]}
              selectedBranch="main"
              onSelectBranch={() => {}}
            />
          }
          footerLeft={<RunConfigTriggerChip modelLabel="5.3-codex" thinkingLabel="xhigh" />}
        />
        <SlashCommandMenuView
          commands={[{ command: '/review', description: 'Review current changes' }]}
        />
        <MentionMenuView
          categories={[
            {
              id: 'file',
              label: 'Files',
              items: [{ id: 'src/index.ts', label: 'index.ts', detail: 'src/index.ts' }],
            },
          ]}
        />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('Refactor pure views');
    expect(ssrHtml).toContain('loro-dev/lody');
    expect(ssrHtml).toContain('packages');
    expect(ssrHtml).toContain('127.0.0.1:5173');
    expect(ssrHtml).toContain('/review');
    expect(ssrHtml).toContain('index.ts');

    let nextTier: FastModeTier = 'fast';
    let selectedSession = '';
    const container = await renderIntoDom(
      <>
        <FastModeToggleView
          tier="fast"
          onTierChange={(tier) => {
            nextTier = tier;
          }}
        />
        <SessionListRow
          session={{ id: 's2', title: 'Click target', status: 'idle' }}
          onSelect={(id) => {
            selectedSession = id;
          }}
        />
      </>
    );

    const buttons = Array.from(container.querySelectorAll('button'));
    const fastBtn = buttons.find((b) => b.textContent?.includes('Fast'));
    const sessionBtn = buttons.find((b) => b.textContent?.includes('Click target'));
    expect(fastBtn).toBeTruthy();
    expect(sessionBtn).toBeTruthy();
    await act(async () => {
      fastBtn!.click();
      sessionBtn!.click();
    });
    expect(nextTier).toBe('ultrafast');
    expect(selectedSession).toBe('s2');
  });

  test('Phase 3D conversation views render under SSR and support interactive disclosures and file clicks', async () => {
    const i18n = createTestI18n();
    const messages: ConversationMessage[] = [
      {
        id: 'u1',
        role: 'user',
        timestampLabel: '10:30',
        text: 'Tighten hero spacing and run tests.',
        annotation: {
          body: 'Reduce top margin above CTA',
          anchor: {
            page: { pathname: '/', url: 'http://127.0.0.1:5173/' },
            target: { tag: 'h2', selector: 'main > h2', text: 'Run your agents from anywhere' },
          },
        },
        commentReference: {
          path: 'packages/views/src/conversation/conversation-stream.tsx',
          lineNumber: 42,
          commentBody: 'Keep the gutter owned by ConversationColumnView',
        },
      },
      {
        id: 'a1',
        role: 'assistant',
        finished: true,
        modelLabel: 'gpt-5.4',
        items: [
          { type: 'thinking', text: 'Checking spacing tokens first.' },
          {
            type: 'tool_call',
            id: 'tc1',
            kind: 'execute',
            title: 'pnpm --filter @lody/views test',
            status: 'completed',
            command: 'pnpm --filter @lody/views test',
            output: 'PASS test/views.test.tsx',
          },
          { type: 'text', text: 'Updated the hero spacing and verified **all tests pass**.' },
          {
            type: 'edited_files',
            files: [
              { filePath: 'src/hero.tsx', add: 4, del: 2 },
              { filePath: 'src/tokens.ts', add: 2, del: 1 },
            ],
          },
        ],
      },
    ];

    const ssrHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ConversationStreamView messages={messages} user={{ name: 'Leon' }} />
        <TerminalOutputCard title="vitest" command="vitest run" output="6 passed" exitCode={0} />
        <ThinkingBlockView text="Inspecting layout rhythm." defaultExpanded />
      </I18nextProvider>
    );
    expect(ssrHtml).toContain('Tighten hero spacing and run tests.');
    expect(ssrHtml).toContain('Reduce top margin above CTA');
    expect(ssrHtml).toContain('conversation-stream.tsx:42');
    expect(ssrHtml).toContain('Finished working');
    expect(ssrHtml).toContain('<strong>all tests pass</strong>');
    expect(ssrHtml).toContain('hero.tsx');
    expect(ssrHtml).toContain('6 passed');
    expect(ssrHtml).toContain('Inspecting layout rhythm.');

    let clickedFile = '';
    let copiedText = '';
    const container = await renderIntoDom(
      <>
        <ConversationStreamView
          messages={messages}
          user={{ name: 'Leon' }}
          onFileClick={(path) => {
            clickedFile = path;
          }}
          onCopyText={(value) => {
            copiedText = value;
          }}
        />
        <ToolCallCard
          tool={{
            type: 'tool_call',
            id: 'tc-open',
            kind: 'execute',
            title: 'Run build',
            status: 'completed',
            command: 'pnpm build',
            output: 'Build complete',
          }}
        />
        <AssistantEditedFiles
          files={[
            { filePath: 'a.ts', add: 1, del: 0 },
            { filePath: 'b.ts', add: 1, del: 0 },
            { filePath: 'c.ts', add: 1, del: 0 },
            { filePath: 'd.ts', add: 1, del: 0 },
            { filePath: 'e.ts', add: 1, del: 0 },
          ]}
        />
      </>
    );

    const disclosureBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Finished working')
    );
    expect(disclosureBtn?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      disclosureBtn!.click();
    });
    expect(disclosureBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('pnpm --filter @lody/views test');

    const toolBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Run build')
    );
    await act(async () => {
      toolBtn!.click();
    });
    expect(container.textContent).toContain('Build complete');

    const fileBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('hero.tsx')
    );
    await act(async () => {
      fileBtn!.click();
    });
    expect(clickedFile).toBe('src/hero.tsx');

    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy response"]'
    );
    await act(async () => {
      copyBtn!.click();
    });
    expect(copiedText).toContain('Updated the hero spacing');

    const showMoreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Show 1 more')
    );
    expect(showMoreBtn).toBeTruthy();
    await act(async () => {
      showMoreBtn!.click();
    });
    expect(container.textContent).toContain('e.ts');
  });
});

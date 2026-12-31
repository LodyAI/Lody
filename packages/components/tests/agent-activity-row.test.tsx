// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildChatStreamItems } from '../src/components/ai-gui/build-chat-stream-items';
import {
  SCROLL_TO_LATEST_HIDE_THRESHOLD_PX,
  SCROLL_TO_LATEST_THRESHOLD_PX,
  SessionChatStreamView,
  shouldShowScrollToLatestFab,
  truncateMiddleToChars,
} from '../src/components/ai-gui/view';
import {
  clearRetainedHistoryLiveWindows,
  useHistoryLiveWindow,
} from '../src/hooks/use-history-live-window';
import { initI18n } from '../src/i18n';
import { createConversationViewFromHistory } from '../src/lib/conversation-view';
import type {
  HistoryLiveWindow,
  LiveTurnActivity,
} from '../src/components/ai-gui/assistant-turn-timing';

import { clearSavedScrollStates } from '../src/lib/conversation-scroll/saved-state';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sessionId = 'activity-session' as SessionId;

const toolCall = (id: string) => ({
  type: 'tool_call' as const,
  toolCallId: id,
  title: `Run check ${id}`,
  kind: 'execute' as const,
  status: 'completed' as const,
});

/** A live (unfinished) assistant turn with the given items. */
const liveTurn = (items: unknown[], assistant: Record<string, unknown> = {}) => [
  {
    id: 'user-turn',
    role: 'user',
    timestamp: '2026-09-19T00:00:00Z',
    items: [{ type: 'text', text: 'Please check the build.' }],
  },
  {
    id: 'assistant-turn',
    role: 'assistant',
    timestamp: '2026-09-19T00:00:01Z',
    items,
    fileDiff: [],
    finished: false,
    ...assistant,
  },
];

describe('truncateMiddleToChars', () => {
  it('keeps a value that already fits untouched', () => {
    expect(truncateMiddleToChars('gpt-5.6-sol', 20)).toBe('gpt-5.6-sol');
    expect(truncateMiddleToChars('gpt-5.6-sol', 11)).toBe('gpt-5.6-sol');
  });

  it('prefers separator boundaries so the provider and variant survive', () => {
    expect(truncateMiddleToChars('magpie/deepseek/deepseek-flash', 24)).toBe(
      'magpie/…deepseek-flash'
    );
  });

  it('cuts the middle when there is no separator to prefer', () => {
    expect(truncateMiddleToChars('abcdefghijklmnopqrst', 10)).toBe('abcde…qrst');
  });

  it('never exceeds the character budget', () => {
    const text = 'magpie/deepseek/deepseek-flash';
    for (let keep = 2; keep < text.length; keep += 1) {
      const result = truncateMiddleToChars(text, keep);
      expect(result.length).toBeLessThanOrEqual(keep);
      expect(result).toContain('…');
    }
  });
});

describe('live agent status', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    clearSavedScrollStates();
    clearRetainedHistoryLiveWindows();
    // The live turn started at 00:00:01, so every live status reads 30s in.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-19T00:00:31Z'));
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

  afterEach(async () => {
    await act(async () => root.unmount());
    clearSavedScrollStates();
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const render = async (
    history: unknown[],
    status: { label: string; tone?: 'primary' | 'warning' },
    options: {
      withTurnFooter?: boolean;
      scrollAway?: boolean;
      /** Presence and the live-sync window as the session page reports them. */
      live?: {
        activity: LiveTurnActivity | null;
        window: HistoryLiveWindow;
        presenceLastOutputAt?: number | null;
      };
    } = {}
  ) => {
    let current = history;
    let notify: () => void = () => {};
    const view = createConversationViewFromHistory({
      sessionId,
      getHistory: () => current as never,
      subscribe: (listener) => {
        notify = listener;
        return () => {};
      },
    });
    const { items } = buildChatStreamItems(view, sessionId);
    const renderWith = (
      window: HistoryLiveWindow | undefined,
      presenceLastOutputAt: number | null | undefined = options.live?.presenceLastOutputAt
    ) =>
      act(async () =>
        root.render(
          createElement(SessionChatStreamView, {
            items,
            sessionId,
            conversationView: view,
            renderMessageRow: () => null,
            lastAssistantMessageId: 'assistant-turn',
            agentActivityLabel: status.label,
            agentActivityTone: status.tone ?? 'primary',
            liveTurnActivity: options.live?.activity ?? null,
            ...(window ? { historyLive: window } : {}),
            ...(presenceLastOutputAt !== undefined ? { presenceLastOutputAt } : {}),
            // Copy-context makes a live turn render its footer (copy/fork actions).
            ...(options.withTurnFooter ? { onCopyContext: () => {} } : {}),
          })
        )
      );
    await renderWith(options.live?.window);
    const controls = {
      /** The same turns arriving again from the backend: an update, not an edit. */
      deliverUpdate: async () => {
        current = history.slice();
        await act(async () => notify());
      },
      setLiveWindow: (
        window: HistoryLiveWindow,
        presenceLastOutputAt?: number | null | undefined
      ) => renderWith(window, presenceLastOutputAt),
    };

    if (options.scrollAway) {
      const viewport = container.querySelector<HTMLElement>('[data-message-selection-scroll]');
      expect(viewport).not.toBeNull();
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 1000 },
        // Position meaningfully above the bottom (> 120px) so the scroll-to-latest
        // FAB threshold is genuinely met in jsdom (which does not mutate scrollTop on wheel).
        scrollTop: { configurable: true, writable: true, value: 300 },
      });
      await act(async () => {
        viewport!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
        viewport!.dispatchEvent(new Event('scroll'));
      });
    }
    return controls;
  };

  /** Moves the clock and every interval (the live tickers) together. */
  const useTickingClock = (iso: string) => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(iso));
  };
  const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
  /** A live window that opened at the current (fake) instant. */
  const liveNow = (): HistoryLiveWindow => ({ sync: 'live', since: Date.now() });

  const statusRow = () => container.querySelector('[data-agent-activity-row]');
  const expandActivityGroup = async () => {
    const disclosures = container.querySelectorAll<HTMLButtonElement>(
      '[data-conversation-disclosure="group"]'
    );
    // A live segment may also render an outer "Working" disclosure first.
    const disclosure = disclosures[disclosures.length - 1];
    expect(disclosure).toBeDefined();
    if (disclosure!.getAttribute('aria-expanded') === 'false') {
      await act(async () => disclosure!.click());
    }
  };
  const shimmering = () =>
    Array.from(container.querySelectorAll('.agent-shimmer')).map((el) => el.textContent);

  it('says how long a working turn has gone without output once that passes two minutes', async () => {
    useTickingClock('2026-09-19T00:04:29Z');
    const { deliverUpdate } = await render(
      liveTurn([toolCall('a'), { type: 'text', text: 'Running the lint gate.' }]),
      { label: 'Working' },
      { live: { activity: 'working', window: liveNow() } }
    );
    // Advances stay on the label's 300ms sample grid, so each read is exact.
    await advance(2_100);
    await deliverUpdate();
    // 30s of silence is ordinary streaming: no notice yet.
    await advance(30_000);
    expect(statusRow()?.textContent).toBe('Working (Worked for 5m 00s)');
    await advance(219_900);
    expect(statusRow()?.textContent).toBe('Working (Worked for 8m 40s · no output for 4m)');
  });

  it('uses presence lastOutputAt across a live-window reset and catch-up instead of resetting to blank', async () => {
    useTickingClock('2026-09-19T00:04:29Z');
    const presenceAt = Date.now() - 180_000;
    const { deliverUpdate, setLiveWindow } = await render(
      liveTurn([toolCall('a'), { type: 'text', text: 'Running the lint gate.' }]),
      { label: 'Working' },
      { live: { activity: 'working', window: liveNow(), presenceLastOutputAt: presenceAt } }
    );
    await advance(300);
    expect(statusRow()?.textContent).toBe('Working (Worked for 4m 28s · no output for 3m)');

    // A catch-up batch on reconnect cannot mask the real daemon output timestamp.
    await setLiveWindow(liveNow(), presenceAt);
    await deliverUpdate();
    await advance(60_000);
    expect(statusRow()?.textContent).toBe('Working (Worked for 5m 28s · no output for 4m)');
  });

  it('keeps useHistoryLiveWindow since across remounts while the session stays live', async () => {
    useTickingClock('2026-09-19T00:04:00Z');
    let observed: HistoryLiveWindow | null = null;
    const Probe = ({ sync }: { sync: HistoryLiveWindow['sync'] }) => {
      observed = useHistoryLiveWindow(sync, sessionId);
      return null;
    };
    const mount = (sync: HistoryLiveWindow['sync']) =>
      act(async () => root.render(createElement(Probe, { sync })));

    await mount('live');
    const firstSince = observed!.since;
    expect(firstSince).toBe(Date.now());

    // Unmount and remount later while still synced: since must not reset.
    await act(async () => root.unmount());
    await advance(15_000);
    root = createRoot(container);
    await mount('live');
    expect(observed!.since).toBe(firstSince);

    // Leaving live and re-entering opens a new window.
    await mount('syncing');
    expect(observed!.since).toBeNull();
    await advance(5_000);
    await mount('live');
    expect(observed!.since).toBe(Date.now());
  });

  it('measures a streaming thought and its live status as one virtual row', async () => {
    await render(
      liveTurn([
        {
          type: 'thought',
          text: '1. Back up the binary and configuration.\n2. Confirm the backup is readable.',
        },
      ]),
      { label: 'Thinking' }
    );
    await expandActivityGroup();

    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll('ol')].find((list) =>
          list.textContent?.includes('Confirm the backup is readable')
        )
      ).toBeDefined()
    );
    const thought = [...container.querySelectorAll('ol')].find((list) =>
      list.textContent?.includes('Confirm the backup is readable')
    );
    const status = container.querySelector('[data-agent-activity-status]');
    expect(status).not.toBeNull();
    expect(status!.closest('[data-virtual-index]')).toBe(thought!.closest('[data-virtual-index]'));
    expect(status!.closest('.markdown-renderer')).toBeNull();
    expect(container.querySelectorAll('[data-agent-activity-row]')).toHaveLength(1);
  });

  it('keeps the measured status before a trailing subagent summary and footer', async () => {
    await render(
      liveTurn(
        [
          {
            type: 'thought',
            text: '1. Inspect the worker state.\n2. Keep the live summary in view.',
          },
          {
            type: 'subagent_task',
            taskId: 'worker-1',
            status: 'in_progress',
            taskType: 'subagent',
            subagentType: 'Explore',
            description: 'Trace the streaming worker',
            isBackgrounded: true,
          },
        ],
        { modelInfo: { modelId: 'deepseek-chat', name: 'DeepSeek' } }
      ),
      { label: 'Thinking' }
    );
    await expandActivityGroup();

    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll('ol')].find((list) =>
          list.textContent?.includes('Keep the live summary in view')
        )
      ).toBeDefined()
    );
    const thought = [...container.querySelectorAll('ol')].find((list) =>
      list.textContent?.includes('Keep the live summary in view')
    );
    const status = container.querySelector('[data-agent-activity-status]');
    const subagent = container.querySelector('[data-subagent-task-id="worker-1"]');
    const footerAction = container.querySelector('[aria-label="Turn configuration"]');
    expect(status).not.toBeNull();
    expect(subagent).not.toBeNull();
    expect(footerAction).not.toBeNull();
    expect(status!.closest('[data-virtual-index]')).toBe(thought!.closest('[data-virtual-index]'));
    expect(
      status!.compareDocumentPosition(subagent!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      subagent!.compareDocumentPosition(footerAction!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(container.querySelectorAll('[data-agent-activity-row]')).toHaveLength(1);
  });

  it('never reports silence while the agent waits on the user', async () => {
    useTickingClock('2026-09-19T00:04:29Z');
    const { deliverUpdate } = await render(
      liveTurn([{ type: 'text', text: 'May I run this?' }]),
      { label: 'Waiting for permission', tone: 'warning' },
      { live: { activity: 'awaitingUser', window: liveNow() } }
    );
    await advance(2_000);
    await deliverUpdate();
    await advance(250_000);
    expect(statusRow()?.textContent).toBe('Waiting for permission');
  });

  it('does not turn a question wait into growing command execution time', async () => {
    useTickingClock('2026-09-19T00:04:29Z');
    await render(
      liveTurn([toolCall('a'), { type: 'text', text: 'Which storage should we use?' }]),
      { label: 'Waiting for your answer', tone: 'warning' },
      { live: { activity: 'awaitingUser', window: liveNow() } }
    );
    await advance(255_000);
    expect(statusRow()?.textContent).toBe('Waiting for your answer');
    expect(shimmering()).toEqual([]);
  });

  it('keeps the scroll-to-latest arrow permanently visible with an outer working ring while output streams', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'Still writing.' }]),
      { label: 'Working' },
      { scrollAway: true }
    );
    const button = container.querySelector<HTMLButtonElement>('[data-scroll-to-latest]');
    expect(button).not.toBeNull();
    expect(button!.querySelector('.lucide-arrow-down')).not.toBeNull();
    expect(button!.querySelector('[data-scroll-to-latest-working-ring]')).not.toBeNull();
    expect(button!.querySelector('[data-slot="icon-spinner"]')).toBeNull();
    expect(button!.getAttribute('aria-label')).toBe('Scroll to latest message (working)');
    await act(async () => button!.click());
    expect(container.querySelector('[data-scroll-to-latest]')).toBeNull();
  });

  it('omits the working ring on the scroll-to-latest button while waiting on permission', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'May I run this?' }]),
      { label: 'Waiting for permission', tone: 'warning' },
      { scrollAway: true }
    );
    const button = container.querySelector<HTMLButtonElement>('[data-scroll-to-latest]');
    expect(button).not.toBeNull();
    expect(button!.querySelector('.lucide-arrow-down')).not.toBeNull();
    expect(button!.querySelector('[data-scroll-to-latest-working-ring]')).toBeNull();
    expect(button!.getAttribute('aria-label')).toBe('Scroll to latest message');
  });

  it('exposes the turn configuration while the reply is still streaming', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'Partial answer' }], {
        modelInfo: { modelId: 'claude-opus-5', name: 'Claude Opus 5' },
      }),
      { label: 'Working' }
    );
    const info = container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]');
    expect(info).not.toBeNull();
    // The status joins the turn, above the actions that now exist while it runs.
    const status = container.querySelector('[data-agent-activity-status]');
    expect(status?.closest('[data-assistant-turn-id]')).not.toBeNull();
    expect(status!.compareDocumentPosition(info!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Copying the whole response still waits for the reply to finish.
    expect(container.querySelector('[aria-label="Copy response"]')).toBeNull();
    // Row overlays mount once their row is armed by a pointer entry, as in the
    // app; arming remounts the trigger, so click the live one.
    await act(async () => {
      info!
        .closest('[data-virtual-index]')!
        .dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]')!.click()
    );
    expect(document.body.textContent).toContain('Claude Opus 5');
  });

  const openTurnInfo = async () => {
    const info = container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]');
    await act(async () => {
      info!
        .closest('[data-virtual-index]')!
        .dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]')!.click()
    );
  };
  const popoverValue = (label: string) =>
    [...document.body.querySelectorAll('dt')].find((dt) => dt.textContent === label)
      ?.nextElementSibling;

  const modelInfo = { modelId: 'claude-opus-5', name: 'Claude Opus 5' };
  const streamingTurn = () => liveTurn([{ type: 'text', text: 'Partial answer' }], { modelInfo });

  it('times a running turn in its info popover and warns when updates stop', async () => {
    useTickingClock('2026-09-19T00:00:05Z');
    const { deliverUpdate } = await render(
      streamingTurn(),
      { label: 'Working' },
      { live: { activity: 'working', window: liveNow() } }
    );
    await advance(2_000);
    await deliverUpdate();
    await advance(12_000);
    await openTurnInfo();
    expect(popoverValue('Started')?.textContent).toMatch(/ · running 18s$/);
    expect(popoverValue('Last update')?.textContent).toBe('12s ago');
    expect(popoverValue('Last update')?.hasAttribute('data-stale')).toBe(false);
    expect(popoverValue('Ended')).toBeUndefined();

    await advance(48_000);
    const stale = popoverValue('Last update');
    expect(stale?.textContent).toBe('1m 00s ago');
    expect(stale?.hasAttribute('data-stale')).toBe(true);
    expect(stale?.getAttribute('title')).toContain('may be stuck');
  });

  it('does not read a catch-up import as fresh output', async () => {
    useTickingClock('2026-09-19T00:00:05Z');
    const { deliverUpdate, setLiveWindow } = await render(
      streamingTurn(),
      { label: 'Working' },
      { live: { activity: 'working', window: { sync: 'syncing', since: null } } }
    );
    await openTurnInfo();
    expect(popoverValue('Last update')?.textContent).toBe('—');
    expect(popoverValue('Last update')?.getAttribute('title')).toContain('Catching up');

    // Joining imports what was missed, and the room reports synced around it.
    await deliverUpdate();
    await setLiveWindow(liveNow());
    await deliverUpdate();
    await advance(30_000);
    expect(popoverValue('Last update')?.textContent).toBe('—');
    expect(popoverValue('Last update')?.hasAttribute('data-stale')).toBe(false);

    // Only output that arrives while live counts.
    await deliverUpdate();
    await advance(5_000);
    expect(popoverValue('Last update')?.textContent).toBe('5s ago');
  });

  it('says the agent waits on the user, or that this device is offline, instead of a time', async () => {
    useTickingClock('2026-09-19T00:00:05Z');
    const { deliverUpdate, setLiveWindow } = await render(
      streamingTurn(),
      { label: 'Waiting for permission', tone: 'warning' },
      { live: { activity: 'awaitingUser', window: liveNow() } }
    );
    await advance(2_000);
    await deliverUpdate();
    await advance(300_000);
    await openTurnInfo();
    expect(popoverValue('Last update')?.textContent).toBe('Waiting for you');
    expect(popoverValue('Last update')?.hasAttribute('data-stale')).toBe(false);

    await setLiveWindow({ sync: 'offline', since: null });
    expect(popoverValue('Last update')?.textContent).toBe('Disconnected');
    expect(popoverValue('Last update')?.hasAttribute('data-stale')).toBe(true);
  });

  it('shows an unfinished turn nothing is running as started, without running time or liveness', async () => {
    // The daemon died before finalizing: history stays unfinished, presence is gone.
    await render(
      streamingTurn(),
      { label: 'Working' },
      { live: { activity: null, window: liveNow() } }
    );
    await openTurnInfo();
    expect(popoverValue('Started')?.textContent).not.toContain('running');
    expect(popoverValue('Last update')).toBeUndefined();
  });

  it('times a finished turn by its start, end and Worked-for duration', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'Done.' }], {
        finished: true,
        endedAt: Date.parse('2026-09-19T00:00:25Z'),
        modelInfo: { modelId: 'claude-opus-5', name: 'Claude Opus 5' },
      }),
      { label: 'Working' },
      { withTurnFooter: true }
    );
    await openTurnInfo();
    expect(popoverValue('Started')?.textContent).not.toContain('running');
    expect(popoverValue('Started')?.getAttribute('title')).toBeTruthy();
    expect(popoverValue('Ended')?.textContent).toBeTruthy();
    expect(popoverValue('Duration')?.textContent).toBe('24s');
    expect(popoverValue('Last update')).toBeUndefined();
  });

  it('opens a step onto one sheet: the command once, then its output', async () => {
    const script =
      "cd /tmp/extract && python3 -c \"\nimport re\nprint(*re.findall(r'a*', 'aa'))\n\"";
    const linkedEcho = script.replace('/tmp/extract', '[/tmp/extract](file:///tmp/extract)');
    await render(
      liveTurn([
        {
          type: 'tool_call',
          toolCallId: 'python-1',
          title: 'python3',
          kind: 'execute',
          status: 'completed',
          content: [
            // The agent restates the command as text beside the structured one.
            { type: 'content', content: { type: 'text', text: linkedEcho } },
            { type: 'terminal_command', command: script },
            { type: 'terminal_output', output: 'aa', stream: 'combined' },
          ],
        },
        {
          type: 'tool_call',
          toolCallId: 'codex-1',
          title: 'pnpm typecheck',
          kind: 'execute',
          status: 'failed',
          content: [
            { type: 'terminal_command', command: '/bin/bash', args: ['-lc', 'pnpm typecheck'] },
            {
              type: 'terminal_output',
              output: "error TS6133: 'Badge' is declared",
              stream: 'combined',
              exitStatus: { exitCode: 2, signal: null },
            },
          ],
        },
        {
          type: 'tool_call',
          toolCallId: 'task-stop-1',
          title: 'TaskStop',
          kind: 'other',
          status: 'completed',
          // A Claude tool's string result is stored as terminal output.
          content: [{ type: 'terminal_output', output: '{"task_id":"b7q2"}', stream: 'combined' }],
        },
      ]),
      { label: 'Working' }
    );

    const button = (text: string) =>
      [...container.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes(text)
      )!;
    // A string result does not make a tool a command.
    expect(button('Ran 2 commands').textContent).toContain('Called 1 tool');
    await act(async () => button('Ran 2 commands').click());
    expect(container.textContent).not.toContain('Ran TaskStop');
    for (const step of ['Ran python3', 'Ran pnpm typecheck', 'TaskStop']) {
      await act(async () => button(step).click());
    }

    const sheets = [...container.querySelectorAll('[data-tool-detail-sheet]')];
    expect(sheets).toHaveLength(3);
    const [python, codex, taskStop] = sheets as [Element, Element, Element];
    // The echo is gone: the script appears once, as code, never as Markdown.
    expect(container.textContent!.split('import re')).toHaveLength(2);
    expect(python.querySelector('.markdown-renderer')).toBeNull();
    expect(python.querySelectorAll('pre')[1]?.textContent).toBe('aa');
    expect(python.textContent).toContain('$');
    // Codex's shell wrapper is not part of what the reader ran.
    expect(codex.textContent).toContain('pnpm typecheck');
    expect(codex.textContent).not.toContain('/bin/bash');
    expect(codex.textContent).toContain('Exit 2');
    // A result has no prompt and no header restating the row's title.
    expect(taskStop.textContent).toBe('{"task_id":"b7q2"}');
  });

  it('shows the image a tool saved in its step, and says when an image was not saved', async () => {
    await render(
      liveTurn([
        {
          type: 'tool_call',
          toolCallId: 'screenshot-1',
          title: 'Take screenshot',
          kind: 'other',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'image',
                data: '',
                mimeType: 'image/png',
                _meta: {
                  lody: {
                    sessionImage: {
                      imageId: 'tool-screenshot',
                      mimeType: 'image/png',
                      fileName: 'tool-image.png',
                      sizeBytes: 68,
                    },
                  },
                },
              },
            },
            {
              type: 'content',
              content: {
                type: 'image',
                data: '',
                mimeType: 'image/png',
                _meta: { lody: { imageOmitted: true } },
              },
            },
          ],
        },
      ]),
      { label: 'Working' }
    );
    const button = (text: string) =>
      [...container.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes(text)
      )!;
    await expandActivityGroup();
    if (button('Take screenshot').getAttribute('aria-expanded') !== 'true') {
      await act(async () => button('Take screenshot').click());
    }
    const sheet = container.querySelector('[data-tool-detail-sheet]');
    const sections = [...(sheet?.children ?? [])];
    expect(sections).toHaveLength(2);
    // The saved image loads through the conversation's image reader; this test has no
    // image backend, so the reader reports the load failure with its Retry action.
    expect(sections[0]!.textContent).toContain('Unable to load image');
    expect(sections[0]!.textContent).toContain('Retry');
    expect(sections[1]!.textContent).toBe('Image not saved');
  });

  it('shows a shell step text result verbatim instead of reflowing it as Markdown', async () => {
    // Pi sessions recorded before its results became terminal output stored
    // them as plain text content.
    const output = '==== one ====\nline 1\n==== two ====\nline 2';
    await render(
      liveTurn([
        {
          type: 'tool_call',
          toolCallId: 'pi-bash-1',
          title: 'bash',
          kind: 'execute',
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: output } },
            { type: 'terminal_command', command: 'echo one; echo two' },
          ],
        },
        {
          type: 'tool_call',
          toolCallId: 'pi-bash-2',
          title: 'pwd',
          kind: 'execute',
          status: 'completed',
          content: [{ type: 'terminal_command', command: 'pwd' }],
        },
      ]),
      { label: 'Working' }
    );

    const button = (text: string) =>
      [...container.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes(text)
      )!;
    await act(async () => button('Ran 2 commands').click());
    if (button('Ran bash').getAttribute('aria-expanded') !== 'true') {
      await act(async () => button('Ran bash').click());
    }

    const sheet = [...container.querySelectorAll('[data-tool-detail-sheet]')].find((candidate) =>
      candidate.textContent?.includes('echo one; echo two')
    );
    expect(sheet).toBeDefined();
    expect(sheet!.querySelector('.markdown-renderer')).toBeNull();
    expect([...sheet!.querySelectorAll('pre')].map((pre) => pre.textContent)).toContain(output);
  });

  it('shows the turn token usage in compact units with exact values on hover', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'Done.' }], {
        finished: true,
        tokenUsage: {
          inputTokens: 1234,
          outputTokens: 300,
          cacheReadInputTokens: 1_500_000,
          cacheCreationInputTokens: 2000,
          reasoningOutputTokens: 200,
          costUSD: 0.0182,
        },
      }),
      { label: 'Working' }
    );
    // Token usage alone is enough to offer the turn details.
    const info = container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]');
    await act(async () => {
      info!
        .closest('[data-virtual-index]')!
        .dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Turn configuration"]')!.click()
    );
    const value = (label: string) =>
      [...document.body.querySelectorAll('dt')].find((dt) => dt.textContent === label)
        ?.nextElementSibling;
    expect(document.body.textContent).toContain('Tokens');
    expect(value('Input')?.textContent).toBe('1.2K');
    // Output includes reasoning; cache sums reads and writes.
    expect(value('Output')?.textContent).toBe('500');
    expect(value('Output')?.getAttribute('title')).toBe('500 · Reasoning 200');
    expect(value('Cache')?.textContent).toBe('1.5M');
    expect(value('Cache')?.getAttribute('title')).toBe('1,502,000 · Read 1,500,000 · Write 2,000');
    // Without endedAt there is no turn duration, so output speed is omitted.
    expect(value('Output speed')).toBeUndefined();
    // The cost estimate is one more row of the same token section.
    expect(document.body.textContent).toContain('Cost estimate');
    expect(value('Cost estimate')?.textContent).toBe('$0.0182');
    expect(value('Cost estimate')?.getAttribute('title')).toContain('not an invoice');
    expect(document.body.textContent).not.toContain('No configuration recorded');
  });

  it('excludes overlapping tool waits from output speed without shortening the displayed duration', async () => {
    const start = Date.parse('2026-09-19T00:00:01Z');
    await render(
      liveTurn(
        [
          { ...toolCall('build'), startedAtMs: start + 2_000, endedAtMs: start + 10_000 },
          { ...toolCall('test'), startedAtMs: start + 6_000, endedAtMs: start + 14_435 },
          { type: 'text', text: 'Done.' },
        ],
        {
          finished: true,
          endedAt: start + 20_000,
          tokenUsage: {
            inputTokens: 100,
            outputTokens: 600,
            reasoningOutputTokens: 200,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        }
      ),
      { label: 'Working' }
    );
    await openTurnInfo();
    expect(popoverValue('Duration')?.textContent).toBe('20s');
    expect(popoverValue('Output')?.textContent).toBe('800');
    expect(popoverValue('Output speed')?.textContent).toBe('105.8 tok/s');
    expect(popoverValue('Output speed')?.getAttribute('title')).toContain(
      '800 output tokens (including reasoning) ÷ 7.565 s'
    );
  });

  it('uses recorded permission wait without tool timings and updates speed in an open popover', async () => {
    const startMs = Date.parse('2026-09-19T00:00:01Z');
    await render(
      liveTurn([{ type: 'text', text: 'Done.' }], {
        finished: true,
        // 90s wall-clock minus 18s permission wait = 72s effective duration;
        // (8,640 + 2,112) / 72s = 149.333... -> 149.3 tok/s.
        endedAt: startMs + 90_000,
        permissionWaitMs: 18_000,
        tokenUsage: {
          inputTokens: 1234,
          outputTokens: 8640,
          cacheReadInputTokens: 100_000,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 2112,
        },
      }),
      { label: 'Working' }
    );
    await openTurnInfo();
    expect(popoverValue('Output speed')?.textContent).toBe('149.3 tok/s');
    expect(popoverValue('Output speed')?.getAttribute('title')).toContain(
      '10,752 output tokens (including reasoning) ÷ 72 s'
    );

    // Sub-second turns display 0s duration and omit output speed rather than inflating it.
    await render(
      liveTurn([{ type: 'text', text: 'Quick.' }], {
        finished: true,
        endedAt: startMs + 400,
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 500,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
        },
      }),
      { label: 'Working' }
    );
    expect(popoverValue('Output')?.textContent).toBe('500');
    expect(popoverValue('Output speed')).toBeUndefined();

    // Very slow multi-tool turns display <0.1 tok/s instead of rounding to 0 tok/s.
    await render(
      liveTurn([{ type: 'text', text: 'Slow.' }], {
        finished: true,
        endedAt: startMs + 600_000,
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
        },
      }),
      { label: 'Working' }
    );
    expect(popoverValue('Output speed')?.textContent).toBe('<0.1 tok/s');

    // Live (unfinished) turns never show a finished output speed even if usage arrived early.
    await render(
      liveTurn([{ type: 'text', text: 'Still running...' }], {
        finished: false,
        endedAt: startMs + 20_000,
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 1000,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
        },
      }),
      { label: 'Working' }
    );
    expect(popoverValue('Output')?.textContent).toBe('1K');
    expect(popoverValue('Output speed')).toBeUndefined();
  });

  it('keeps a live-expanded thought group open when the turn completes, without snapping the outer group shut on inner collapse', async () => {
    const turnId = 'assistant-turn-live-thought';
    const thought = { type: 'thought' as const, text: 'Investigating scroll anchor state.' };
    const work = [thought, toolCall('t-live')];

    await render(liveTurn(work, { id: turnId, finished: false }), { label: 'Thinking' });
    const disclosureButtons = () => [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[data-conversation-disclosure="group"]'
      ),
    ];
    const groupButton = () =>
      disclosureButtons().find((btn) => btn.textContent?.includes('Ran 1 command'))!;
    expect(groupButton().getAttribute('aria-expanded')).toBe('false');

    await act(async () => groupButton().click());
    expect(groupButton().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Investigating scroll anchor state.');

    await render(
      liveTurn([...work, { type: 'text' as const, text: 'All fixed.' }], {
        id: turnId,
        finished: true,
      }),
      { label: 'Done' }
    );
    const workedButton = () =>
      disclosureButtons().find((btn) => btn.textContent?.includes('Finished working'))!;
    expect(workedButton().getAttribute('aria-expanded')).toBe('true');
    expect(groupButton().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Investigating scroll anchor state.');
    expect(container.textContent).toContain('All fixed.');

    await act(async () => groupButton().click());
    expect(workedButton().getAttribute('aria-expanded')).toBe('true');
    expect(groupButton().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Investigating scroll anchor state.');

    await act(async () => workedButton().click());
    expect(workedButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('suppresses (Worked for 0s) on live status while elapsed time is under one second', async () => {
    vi.setSystemTime(new Date('2026-09-19T00:00:01.400Z'));
    await render(liveTurn([]), { label: 'Thinking' });
    expect(statusRow()?.textContent).toBe('Thinking');
    expect(statusRow()?.textContent).not.toContain('0s');
  });

  it('uses pending-approval wording instead of Ran 1 command and cleans backticks when a command awaits permission', async () => {
    const pendingCommand = {
      type: 'tool_call' as const,
      toolCallId: 'cmd-awaiting',
      title: 'Run `pnpm --filter @relay/web test -- --watch=false`',
      kind: 'execute' as const,
      status: 'pending' as const,
      permissionRequest: {
        requestId: 'req-awaiting',
        options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' as const }],
      },
    };
    await render(liveTurn([pendingCommand]), {
      label: 'Waiting for your permission',
      tone: 'warning',
    });
    expect(container.textContent).toContain('Wants to run 1 command');
    expect(container.textContent).not.toContain('Ran 1 command');

    const groupButton = [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[data-conversation-disclosure="group"]'
      ),
    ].find((button) => button.textContent?.includes('Wants to run 1 command'))!;
    await act(async () => groupButton.click());
    expect(container.textContent).toContain(
      'Wants to run pnpm --filter @relay/web test -- --watch=false'
    );
    expect(container.textContent).not.toContain('`');
  });

  it('gates the scroll-to-bottom FAB to genuinely scrollable conversations scrolled past 120px', async () => {
    // Short chat with 600px synthetic reply-room spacer: never show FAB even when !isSticky.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 900,
        clientHeight: 600,
        scrollTop: 100,
        replyRoomHeight: 600,
        isSticky: false,
      })
    ).toBe(false);
    // Long conversation holding disclosure-collapse reply room near the bottom keeps the
    // return FAB so the user can dismiss temporary disclosure space and re-arm follow.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 2400,
        clientHeight: 600,
        scrollTop: 1800,
        replyRoomHeight: 240,
        disclosureSpace: true,
        isSticky: false,
      })
    ).toBe(true);
    // Long conversation with residual sent-message reply room (not disclosure space)
    // stays hidden when real content ends inside the viewport.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 2400,
        clientHeight: 600,
        scrollTop: 1800,
        replyRoomHeight: 500,
        disclosureSpace: false,
        isSticky: false,
      })
    ).toBe(false);
    // Once real content extends >120px below the viewport, residual sent reply room
    // does not suppress the FAB.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 2400,
        clientHeight: 600,
        scrollTop: 1000,
        replyRoomHeight: 500,
        disclosureSpace: false,
        isSticky: false,
      })
    ).toBe(true);
    // Exact boundary (<= 120px scrollable overflow or <= 120px from bottom) stays hidden.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 600 + SCROLL_TO_LATEST_THRESHOLD_PX,
        clientHeight: 600,
        scrollTop: 0,
        isSticky: false,
      })
    ).toBe(false);
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 600,
        scrollTop: 680,
        isSticky: false,
      })
    ).toBe(false);
    // Zero/invalid viewport dimensions never show FAB.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 0,
        scrollTop: 0,
        isSticky: false,
      })
    ).toBe(false);
    // Genuinely scrollable (> +120px) and scrolled away (> 120px from bottom).
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 600,
        scrollTop: 400,
        isSticky: false,
      })
    ).toBe(true);
    // Sticky at bottom always hides FAB.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 600,
        scrollTop: 400,
        isSticky: true,
      })
    ).toBe(false);
    // Hysteresis: once visible, the FAB stays steady until scrolled within 48px
    // of the bottom so streaming around the 120px mark does not flicker it.
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 600,
        scrollTop: 1400 - 600 - (SCROLL_TO_LATEST_HIDE_THRESHOLD_PX + 1),
        isSticky: false,
        currentlyVisible: true,
      })
    ).toBe(true);
    expect(
      shouldShowScrollToLatestFab({
        scrollHeight: 1400,
        clientHeight: 600,
        scrollTop: 1400 - 600 - SCROLL_TO_LATEST_HIDE_THRESHOLD_PX,
        isSticky: false,
        currentlyVisible: true,
      })
    ).toBe(false);

    // Component integration: short chat with reply room never mounts [data-scroll-to-latest]
    // even after releasing follow (`scrollTop: 100` lets `canScroll(true)` enter read mode).
    await render(liveTurn([{ type: 'text', text: 'Short reply.' }]), { label: 'Working' });
    const viewport = container.querySelector<HTMLElement>('[data-message-selection-scroll]')!;
    const replyRoom = viewport.querySelector<HTMLElement>('[data-conversation-reply-room]')!;
    Object.defineProperties(replyRoom, { offsetHeight: { configurable: true, value: 600 } });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 900 },
      scrollTop: { configurable: true, writable: true, value: 100 },
    });
    await act(async () => {
      viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(container.querySelector('[data-scroll-to-latest]')).toBeNull();

    // Growing into a long conversation scrolled away reveals the FAB, then returning
    // within 120px of bottom marks the exiting overlay inert and clears [data-scroll-to-latest].
    Object.defineProperties(replyRoom, { offsetHeight: { configurable: true, value: 0 } });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 1600 },
      scrollTop: { configurable: true, writable: true, value: 400 },
    });
    await act(async () => {
      viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
      viewport.dispatchEvent(new Event('scroll'));
    });
    const fab = container.querySelector<HTMLButtonElement>('[data-scroll-to-latest]');
    expect(fab).not.toBeNull();
    expect(fab?.closest('[inert]')).toBeNull();

    // Hysteresis: returning to 80px from bottom keeps the already-visible FAB steady.
    Object.defineProperty(viewport, 'scrollTop', {
      configurable: true,
      get: () => 920,
      set: () => {},
    });
    await act(async () => {
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(container.querySelector('[data-scroll-to-latest]')).not.toBeNull();

    // Returning within 48px (hide threshold) marks the exiting overlay inert and clears [data-scroll-to-latest].
    Object.defineProperty(viewport, 'scrollTop', {
      configurable: true,
      get: () => 960,
      set: () => {},
    });
    await act(async () => {
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(container.querySelector('[data-scroll-to-latest]')).toBeNull();
    expect(
      container.querySelector('[data-scroll-to-latest-state="hidden"]')?.closest('[inert]')
    ).not.toBeNull();
  });

  it('clears an active viewport text selection and re-enters follow when the scroll-to-bottom FAB is clicked', async () => {
    await render(
      liveTurn([{ type: 'text', text: 'Selectable assistant prose.' }], { finished: true }),
      { label: 'Working' },
      { scrollAway: true }
    );
    const viewport = container.querySelector<HTMLElement>('[data-message-selection-scroll]')!;
    const fab = container.querySelector<HTMLButtonElement>('[data-scroll-to-latest]');
    expect(fab).not.toBeNull();

    // Select prose inside the viewport, suppressing auto-follow until cleared.
    const walker = document.createTreeWalker(viewport, NodeFilter.SHOW_TEXT);
    let textNode: Node | null = null;
    while (walker.nextNode()) {
      if (walker.currentNode.textContent?.includes('Selectable assistant prose.')) {
        textNode = walker.currentNode;
        break;
      }
    }
    expect(textNode).not.toBeNull();
    await act(async () => {
      document
        .getSelection()!
        .setBaseAndExtent(textNode!, 0, textNode!, textNode!.textContent!.length);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(document.getSelection()!.isCollapsed).toBe(false);

    // Clicking the FAB clears the viewport selection so follow resumes instead of no-oping.
    await act(async () => {
      fab!.click();
    });
    expect(document.getSelection()!.isCollapsed).toBe(true);
    expect(container.querySelector('[data-scroll-to-latest]')).toBeNull();
  });
});

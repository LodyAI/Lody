// @vitest-environment jsdom

import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal()),
  useSessionMentionItems: () => [],
}));

// Agent Roles read the visible-machine index, which needs the authenticated
// Convex context; the same reason the session source above is stubbed.
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

import { ChatLandingView } from '../src/components/chat/chat-landing-view';
import { E2eeFirstAnswerSettled } from '../src/components/e2ee/e2ee-first-answer-settled';
import { E2eeFirstAnswers } from '../src/components/e2ee/e2ee-first-answers';
import { initI18n } from '../src/i18n';
import { restoreComposerFocusAfterMenu } from '../src/lib/menu-focus';
import { composerIn } from './composer-test-utils';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Landing({
  submissionPending = false,
  notice,
  topSelector,
  onMentionRangesChange,
}: {
  submissionPending?: boolean;
  notice?: ReactNode;
  topSelector?: ReactNode;
  onMentionRangesChange?: (ranges: unknown[]) => void;
}) {
  const [prompt, setPrompt] = useState('preserved draft');
  const [settled, setSettled] = useState(false);
  return (
    <ChatLandingView
      tone="light"
      title="New chat"
      promptValue={prompt}
      onPromptChange={setPrompt}
      onMentionRangesChange={onMentionRangesChange}
      submitDisabled={submissionPending}
      submissionPending={submissionPending}
      submitLabel="Send"
      submittingLabel="Sending"
      errorLabels={{ tryAgain: 'Crash fallback retry' }}
      topSelector={topSelector}
      settling={notice !== undefined && !settled}
      homeNotices={
        notice !== undefined && (
          <E2eeFirstAnswers onSettled={() => setSettled(true)}>{notice}</E2eeFirstAnswers>
        )
      }
    />
  );
}

function FailedPart(): never {
  throw new Error('Unavailable');
}

describe('ChatLandingView', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.useRealTimers();
  });

  const render = async (landing: ReactNode) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => root?.render(landing));
  };

  it('keeps the active prompt and its draft when the first Home notice arrives', async () => {
    await render(<Landing notice={null} />);
    const prompt = composerIn(container!);
    expect(container!.querySelector('h1')!.closest('[inert]')).not.toBeNull();
    expect(prompt.element.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(getComputedStyle(prompt.element.closest('[data-focus-scope]')!).opacity).not.toBe('0');
    prompt.focus();
    prompt.edit('Typed while loading');
    await render(
      <Landing
        notice={
          <>
            <E2eeFirstAnswerSettled />
            <button>Set up</button>
          </>
        }
      />
    );
    expect(container!.querySelector('h1')!.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(prompt.element);
    expect(composerIn(container!).value).toBe('Typed while loading');
  });

  it('keeps the notice clock and usable fallback when the composer fails before the first answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await render(<Landing notice={null} topSelector={<FailedPart />} />);
    const retry = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Crash fallback retry'
    )!;
    expect(retry.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(restoreComposerFocusAfterMenu()).toBe(true);
    const fallback = composerIn(container!);
    expect(document.activeElement).toBe(fallback.element);
    fallback.edit('Recovered draft');
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(container!.querySelector('h1')!.closest('[inert]')).toBeNull();
    await render(<Landing notice={null} />);
    await act(async () => retry.click());
    expect(retry.isConnected).toBe(false);
    expect(composerIn(container!).element).not.toBe(fallback.element);
    expect(composerIn(container!).value).toBe('Recovered draft');
  });

  it('retries a failed notice without replacing the composer or waiting for the clock', async () => {
    await render(<Landing notice={<FailedPart />} />);
    const prompt = composerIn(container!);
    const retry = container!.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    expect(container!.querySelector('h1')!.closest('[inert]')).toBeNull();
    prompt.edit('Keep this draft');
    await render(<Landing notice={<button>Set up</button>} />);
    await act(async () => retry.click());
    expect(container!.textContent).toContain('Set up');
    expect(composerIn(container!).element).toBe(prompt.element);
    expect(composerIn(container!).value).toBe('Keep this draft');
  });

  it('hides but preserves the draft while durable acceptance is pending', async () => {
    const onMentionRangesChange = vi.fn();
    await render(<Landing onMentionRangesChange={onMentionRangesChange} />);
    onMentionRangesChange.mockClear();

    await render(<Landing submissionPending onMentionRangesChange={onMentionRangesChange} />);

    const textarea = composerIn(container!);
    expect(
      Array.from(container?.querySelectorAll('button') ?? []).some(
        (button) => button.textContent === 'Crash fallback retry'
      )
    ).toBe(false);
    expect(textarea?.value).toBe('');
    expect(textarea?.disabled).toBe(true);
    expect(container?.querySelector('button[aria-label="Sending"]')).not.toBeNull();
    // Clearing the visible prompt during pending submission must not wipe persisted mentions.
    expect(onMentionRangesChange).not.toHaveBeenCalled();

    await render(<Landing onMentionRangesChange={onMentionRangesChange} />);

    expect(
      Array.from(container?.querySelectorAll('button') ?? []).some(
        (button) => button.textContent === 'Crash fallback retry'
      )
    ).toBe(false);
    expect(composerIn(container!).value).toBe('preserved draft');
    expect(composerIn(container!).disabled).toBe(false);
    expect(container?.querySelector('button[aria-label="Send"]')).not.toBeNull();
  });
});

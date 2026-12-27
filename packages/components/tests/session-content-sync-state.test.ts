/**
 * @vitest-environment jsdom
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTENT_SYNC_FAILED_AFTER_MS,
  CONTENT_SYNC_MIN_VISIBLE_MS,
  CONTENT_SYNC_SHOW_AFTER_MS,
  type DisplayedContentSyncState,
  useDisplayedContentSyncState,
  useSessionContentSyncState,
} from '../src/hooks/use-displayed-content-sync-state';
import {
  resolveSessionContentSyncState,
  type SessionContentSyncInput,
  type SessionContentSyncState,
} from '../src/lib/session-content-sync-state';
import type { SessionId } from '@lody/shared';
import type { SessionDocStore, SessionSyncInspection } from '../src/atoms/runtime';
import {
  SESSION_DOC_STALE_REPORT_DELAY_MS,
  useSessionDocStaleReport,
  type SessionDocStaleSignal,
} from '../src/components/sessions/use-session-doc-stale-report';
import { simulateClientLogReloadForTests } from '../src/lib/client-log';

const base: SessionContentSyncInput = {
  docReady: true,
  historyLength: 12,
  syncState: 'syncing',
  hasCaughtUp: false,
  hasFailed: false,
  knownToHaveMessages: true,
};
const resolve = (patch: Partial<SessionContentSyncInput>) =>
  resolveSessionContentSyncState({ ...base, ...patch });

describe('resolveSessionContentSyncState', () => {
  it('shows a skeleton only for a known-nonempty conversation with nothing cached', () => {
    expect(resolve({ historyLength: 0 })).toBe('cold');
    expect(resolve({ historyLength: 0, syncState: 'disconnected' })).toBe('cold');
    // A new, genuinely empty conversation never shows a loading skeleton.
    expect(resolve({ historyLength: 0, knownToHaveMessages: false })).toBe('current');
    expect(resolve({ docReady: false, historyLength: 0, knownToHaveMessages: false })).toBe(
      'current'
    );
    // Caught up and still empty: the conversation really is empty.
    expect(resolve({ historyLength: 0, hasCaughtUp: true })).toBe('current');
  });

  it('does not decide on a skeleton before the local copy has been read', () => {
    expect(resolve({ docReady: false, historyLength: 0 })).toBe('opening');
    expect(resolve({ docReady: false, historyLength: 0, syncState: 'idle' })).toBe('opening');
  });

  it('reports catching up while a cached copy actively syncs for the first time', () => {
    expect(resolve({ syncState: 'connecting' })).toBe('catching-up');
    expect(resolve({ syncState: 'syncing' })).toBe('catching-up');
    expect(resolve({ syncState: 'synced' })).toBe('current');
    // Later sync blips are live updates on a current copy.
    expect(resolve({ syncState: 'syncing', hasCaughtUp: true })).toBe('current');
  });

  it('reports a failed first sync only when there is nothing to show', () => {
    expect(resolve({ historyLength: 0, hasFailed: true })).toBe('failed');
    expect(resolve({ hasFailed: true, syncState: 'error' })).toBe('current');
    expect(resolve({ historyLength: 0, hasFailed: true, knownToHaveMessages: false })).toBe(
      'current'
    );
    expect(resolve({ historyLength: 0, hasFailed: true, docReady: false })).toBe('opening');
  });

  it('never surfaces a degraded connection over a cached copy', () => {
    for (const syncState of ['reconnecting', 'disconnected', 'error'] as const) {
      expect(resolve({ syncState })).toBe('current');
    }
  });
});

describe('useDisplayedContentSyncState', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let shown: DisplayedContentSyncState | null = null;

  function Probe({ state }: { state: SessionContentSyncState }) {
    shown = useDisplayedContentSyncState(state);
    return null;
  }
  const render = async (state: SessionContentSyncState) => {
    await act(async () => {
      root!.render(React.createElement(Probe, { state }));
    });
  };
  const advance = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps a routine catch-up quiet and shows a lasting one', async () => {
    await render('current');
    await render('catching-up');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS - 1);
    expect(shown).toBe('current');
    await render('current');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('current');

    await render('catching-up');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('catching-up');
  });

  it('keeps a shown status for the minimum time before clearing it', async () => {
    await render('current');
    await render('catching-up');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('catching-up');

    await render('current');
    await advance(CONTENT_SYNC_MIN_VISIBLE_MS - 1);
    expect(shown).toBe('catching-up');
    await advance(1);
    expect(shown).toBe('current');
  });

  it('opens a cached conversation without a skeleton flash', async () => {
    await render('opening');
    expect(shown).toBe('current');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS - 1);
    // The local read finished with a cached copy: no skeleton was ever shown.
    await render('current');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('current');
  });

  it('waits for the local read even when the previous conversation showed a status', async () => {
    await render('catching-up');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('catching-up');
    await render('opening');
    expect(shown).not.toBe('cold');
  });

  it('falls back to the skeleton when the local read is slow, then shows the empty copy at once', async () => {
    await render('opening');
    await advance(CONTENT_SYNC_SHOW_AFTER_MS);
    expect(shown).toBe('cold');

    await render('current');
    await render('opening');
    await render('cold');
    expect(shown).toBe('cold');
  });

  it('shows the skeleton at once instead of a blank pane', async () => {
    await render('cold');
    expect(shown).toBe('cold');
    // The cache fills with a still-syncing copy: the switch is immediate.
    await render('catching-up');
    expect(shown).toBe('catching-up');
  });
});

describe('useSessionContentSyncState', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let shown: DisplayedContentSyncState | null = null;

  type Input = Parameters<typeof useSessionContentSyncState>[1];
  function Probe({ id, input }: { id: string; input: Input }) {
    shown = useSessionContentSyncState(id, input);
    return null;
  }
  const render = async (patch: Partial<Input>, id = 'session-a') => {
    const input = {
      docReady: true,
      historyLength: 0,
      syncState: 'connecting' as const,
      knownToHaveMessages: true,
      ...patch,
    };
    await act(async () => {
      root!.render(React.createElement(Probe, { id, input }));
    });
  };
  const advance = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('replaces the skeleton after a lasting failure and keeps it through automatic retries', async () => {
    await render({});
    expect(shown).toBe('cold');
    await render({ syncState: 'error' });
    await advance(CONTENT_SYNC_FAILED_AFTER_MS / 2);
    // A retry does not restart the wait.
    await render({ syncState: 'connecting' });
    await advance(CONTENT_SYNC_FAILED_AFTER_MS / 2 - 1);
    expect(shown).toBe('cold');
    await advance(1);
    expect(shown).toBe('failed');

    await render({ syncState: 'connecting' });
    await render({ syncState: 'error' });
    expect(shown).toBe('failed');

    // The conversation arrives before the sync settles.
    await render({ syncState: 'syncing', historyLength: 3 });
    expect(shown).toBe('catching-up');
    await render({ syncState: 'synced', historyLength: 3 });
    await advance(CONTENT_SYNC_MIN_VISIBLE_MS);
    expect(shown).toBe('current');
  });

  it('keeps the skeleton when a retry succeeds quickly', async () => {
    await render({});
    await render({ syncState: 'error' });
    await advance(CONTENT_SYNC_FAILED_AFTER_MS - 1);
    await render({ syncState: 'synced', historyLength: 3 });
    await advance(CONTENT_SYNC_FAILED_AFTER_MS);
    expect(shown).toBe('current');
  });

  it('shows the skeleton, not a blank pane, while a failure is still fresh', async () => {
    await render({ docReady: false });
    expect(shown).toBe('current');
    await render({ syncState: 'error' });
    expect(shown).toBe('cold');
    await advance(CONTENT_SYNC_FAILED_AFTER_MS);
    expect(shown).toBe('failed');
  });

  it('starts over for another conversation and stays quiet for a preview', async () => {
    await render({ syncState: 'error' });
    await advance(CONTENT_SYNC_FAILED_AFTER_MS);
    expect(shown).toBe('failed');
    await render({}, 'session-b');
    expect(shown).toBe('cold');

    await render({ syncState: 'error', isPreview: true }, 'session-b');
    await advance(CONTENT_SYNC_FAILED_AFTER_MS);
    expect(shown).toBe('current');
    // The preview must not count as having caught up.
    await render({}, 'session-b');
    expect(shown).toBe('cold');
  });
});

describe('useSessionDocStaleReport', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => root?.unmount());
    container?.remove();
    await simulateClientLogReloadForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('suppresses false stale warnings on mounted inactive tabs whose sync lease is disabled, and reports active stale tabs with lease diagnostics', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fakeStore = {
      historyBackend: 'loro',
      inspectSync: vi.fn(async (): Promise<SessionSyncInspection> => ({
        transportId: 'local',
        bindingStatus: 'joined',
        syncState: 'synced',
        openedAt: Date.now() - 60_000,
        lastRemoteImportAt: Date.now() - 45_000,
        pendingUploadProbe: 'complete',
        leaseCount: 1,
        joinInFlight: false,
        roomSubPresent: true,
      })),
    } as unknown as SessionDocStore;

    function StaleProbe({ syncEnabled }: { syncEnabled: boolean }) {
      const signal: SessionDocStaleSignal = {
        docReady: true,
        syncEnabled,
        machineOnlineStatus: 'online',
        agentBusy: false,
        activeAssistantTurnId: 'assistant:turn-1',
      };
      useSessionDocStaleReport({
        ...signal,
        sessionId: 'session-stale-check' as SessionId,
        lastMessageAt: Date.now() - 5_000,
        peekStore: () => fakeStore,
      });
      return null;
    }

    await act(async () => {
      root!.render(React.createElement(StaleProbe, { syncEnabled: false }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_DOC_STALE_REPORT_DELAY_MS + 1_000);
    });
    expect(warnSpy).not.toHaveBeenCalled();

    await act(async () => {
      root!.render(React.createElement(StaleProbe, { syncEnabled: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_DOC_STALE_REPORT_DELAY_MS);
    });
    expect(warnSpy).toHaveBeenCalledWith(
      '[session-sync] conversation looks stale',
      expect.objectContaining({
        sessionId: 'session-stale-check',
        turnId: 'assistant:turn-1',
        leaseCount: 1,
        joinInFlight: false,
        roomSubPresent: true,
      })
    );
  });
});

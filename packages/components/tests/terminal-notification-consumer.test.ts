import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import {
  createTerminalNotificationConsumer,
  TERMINAL_NOTIFICATION_MAX_AGE_MS,
  TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS,
  TERMINAL_NOTIFICATION_READ_TIMEOUT_MS,
  type TerminalNotificationStore,
} from '../src/lib/terminal-notification-consumer';
import { applyKeyboardSelection } from '../src/components/terminal/terminal-keyboard-selection';
import {
  TERMINAL_PREVIEW_MAX_BYTES,
  prepareTerminalOutputBlocksPreview,
  prepareTerminalPreview,
} from '../src/components/ai-gui/terminal-preview';
import {
  copyShortcutBinding,
  isCopyShortcut,
  isPasteShortcut,
  usesWindowsCopyPasteRightClick,
} from '../src/components/terminal/terminal-clipboard-shortcuts';
import { __resetPlatformCacheForTests } from '../src/lib/commands/platform';

function createFakeNotificationStore(
  initialNotification?: unknown,
  options: { waitUntilSynced?: (signal?: AbortSignal) => Promise<void> } = {}
) {
  let state: { readonly notification?: unknown } = { notification: initialNotification };
  const listeners = new Set<(next: { readonly notification?: unknown }) => void>();
  let activeLeases = 0;

  const store: TerminalNotificationStore = {
    acquireSync: () => {
      activeLeases += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeLeases -= 1;
      };
    },
    waitUntilSynced: options.waitUntilSynced ?? (async () => {}),
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    store,
    emit(notification: unknown) {
      state = { notification };
      for (const listener of [...listeners]) {
        listener(state);
      }
    },
    get activeLeases() {
      return activeLeases;
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

describe('terminal-notification-consumer', () => {
  const sessionId = 'session-1' as SessionId;
  const first = 'a42f1111-1111-4111-8111-111111111111';
  const second = 'a42f1111-1111-4111-8111-222222222222';
  const fact = {
    id: first,
    turnId: 'turn-1',
    recipientId: 'user-1',
    outcome: 'failed',
    createdAt: 100,
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(fakeStore = createFakeNotificationStore(fact)) {
    const shown: string[] = [];
    const errors: unknown[] = [];
    const consumer = createTerminalNotificationConsumer({
      recipientId: 'user-1',
      now: () => 200,
      withStore: (_sessionId, fn) => fn(fakeStore.store),
      show: async (_, notification) => {
        shown.push(`${notification.id}:${notification.outcome}`);
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    return { consumer, fakeStore, shown, errors };
  }

  describe('desktop terminal consumer', () => {
    it('baselines startup and new/restored rows, consumes changed sources once', async () => {
      const { consumer, shown } = setup();
      await consumer.observe([{ id: sessionId }]);
      await consumer.observe([{ id: sessionId, notificationId: first }]);
      await consumer.observe([{ id: sessionId, notificationId: first }]);
      expect(shown).toEqual([`${first}:failed`]);
      await consumer.observe([]);
      await consumer.observe([{ id: sessionId, notificationId: first }]);
      expect(shown).toEqual([`${first}:failed`]);
      consumer.dispose();
      const restart = setup();
      await restart.consumer.observe([{ id: sessionId, notificationId: first }]);
      expect(restart.shown).toEqual([]);
      restart.consumer.dispose();
    });

    it.each([
      { ...fact, recipientId: 'someone-else' },
      { ...fact, outcome: 'cancelled' },
      { ...fact, createdAt: 200 - TERMINAL_NOTIFICATION_MAX_AGE_MS - 1 },
      { ...fact, createdAt: 200 + TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS + 1 },
    ])('skips unauthorized, stale, malformed or far-future projections', async (value) => {
      const { consumer, fakeStore, shown } = setup(createFakeNotificationStore(value));
      await consumer.observe([{ id: sessionId }]);
      await consumer.observe([{ id: sessionId, notificationId: first }]);
      expect(shown).toEqual([]);
      expect(fakeStore.activeLeases).toBe(0);
      expect(fakeStore.listenerCount).toBe(0);
      consumer.dispose();
    });

    it('tolerates minor negative clock skew from independent CLI/desktop server-time calibration', async () => {
      for (const createdAt of [300, 200 + TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS]) {
        const { consumer, shown } = setup(createFakeNotificationStore({ ...fact, createdAt }));
        await consumer.observe([{ id: sessionId }]);
        await consumer.observe([{ id: sessionId, notificationId: first }]);
        expect(shown).toEqual([`${first}:failed`]);
        consumer.dispose();
      }
    });

    it('waits event-driven on store.subscribe when DocMeta notificationId arrives before the session control doc syncs', async () => {
      const fakeStore = createFakeNotificationStore({ ...fact, id: second });
      const { consumer, shown } = setup(fakeStore);

      await consumer.observe([{ id: sessionId }]);
      const pending = consumer.observe([{ id: sessionId, notificationId: first }]);
      await Promise.resolve();
      expect(shown).toEqual([]);
      expect(fakeStore.activeLeases).toBe(1);
      expect(fakeStore.listenerCount).toBe(1);

      fakeStore.emit(fact);
      await pending;

      expect(shown).toEqual([`${first}:failed`]);
      expect(fakeStore.activeLeases).toBe(0);
      expect(fakeStore.listenerCount).toBe(0);
      consumer.dispose();
    });

    it('bounds waiting to the read timeout and releases lease/listener if the matching projection never lands', async () => {
      const fakeStore = createFakeNotificationStore(undefined);
      const { consumer, shown } = setup(fakeStore);

      await consumer.observe([{ id: sessionId }]);
      const pending = consumer.observe([{ id: sessionId, notificationId: first }]);
      await Promise.resolve();
      expect(fakeStore.activeLeases).toBe(1);
      expect(fakeStore.listenerCount).toBe(1);

      await vi.advanceTimersByTimeAsync(TERMINAL_NOTIFICATION_READ_TIMEOUT_MS);
      await pending;

      expect(shown).toEqual([]);
      expect(fakeStore.activeLeases).toBe(0);
      expect(fakeStore.listenerCount).toBe(0);
      consumer.dispose();
    });

    it('aborts an in-flight store wait when a newer notificationId supersedes it', async () => {
      const fakeStore = createFakeNotificationStore(undefined);
      const { consumer, shown } = setup(fakeStore);

      await consumer.observe([{ id: sessionId }]);
      const firstAttempt = consumer.observe([{ id: sessionId, notificationId: first }]);
      await Promise.resolve();
      expect(fakeStore.activeLeases).toBe(1);
      expect(fakeStore.listenerCount).toBe(1);

      const secondFact = { ...fact, id: second, outcome: 'succeeded' };
      const secondAttempt = consumer.observe([{ id: sessionId, notificationId: second }]);
      await Promise.resolve();
      // Only the newer wait holds a lease/listener; the superseded wait cleaned up.
      expect(fakeStore.activeLeases).toBe(1);
      expect(fakeStore.listenerCount).toBe(1);

      fakeStore.emit(secondFact);
      await Promise.all([firstAttempt, secondAttempt]);

      expect(shown).toEqual([`${second}:succeeded`]);
      expect(fakeStore.activeLeases).toBe(0);
      expect(fakeStore.listenerCount).toBe(0);
      consumer.dispose();
    });

    it('fences an in-flight read and releases its sync lease on teardown', async () => {
      const fakeStore = createFakeNotificationStore(undefined);
      const { consumer, shown } = setup(fakeStore);

      await consumer.observe([{ id: sessionId }]);
      const attempt = consumer.observe([{ id: sessionId, notificationId: first }]);
      await Promise.resolve();
      expect(fakeStore.activeLeases).toBe(1);
      expect(fakeStore.listenerCount).toBe(1);

      consumer.dispose();
      await attempt;
      expect(fakeStore.activeLeases).toBe(0);
      expect(fakeStore.listenerCount).toBe(0);

      fakeStore.emit(fact);
      expect(shown).toEqual([]);
    });
  });
});

describe('terminal-keyboard-selection', () => {
  function select(input: Parameters<typeof applyKeyboardSelection>[0]) {
    return applyKeyboardSelection(input);
  }

  describe('applyKeyboardSelection', () => {
    it('ignores a stale keyboard session when the xterm selection moved', () => {
      expect(
        select({
          key: 'ArrowRight',
          cols: 80,
          lineCount: 24,
          cursor: { x: 0, y: 10 },
          anchor: { x: 5, y: 2 },
          head: { x: 8, y: 2 },
          existing: { start: { x: 10, y: 5 }, end: { x: 14, y: 5 } },
        })
      ).toEqual({
        start: { x: 10, y: 5 },
        length: 5,
        anchor: { x: 10, y: 5 },
        head: { x: 15, y: 5 },
      });
    });

    it('starts from the cursor when a cached session no longer has an xterm selection', () => {
      expect(
        select({
          key: 'ArrowRight',
          cols: 80,
          lineCount: 24,
          cursor: { x: 3, y: 7 },
          anchor: { x: 5, y: 2 },
          head: { x: 8, y: 2 },
          existing: null,
        })
      ).toEqual({
        start: { x: 3, y: 7 },
        length: 1,
        anchor: { x: 3, y: 7 },
        head: { x: 4, y: 7 },
      });
    });
  });

  function keyEvent(init: Partial<KeyboardEvent> & Pick<KeyboardEvent, 'key'>): KeyboardEvent {
    return {
      type: 'keydown',
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      ...init,
    } as KeyboardEvent;
  }
});

describe('terminal-preview', () => {
  describe('prepareTerminalPreview', () => {
    it('does not return an oversized legacy line to ANSI or the DOM', () => {
      const preview = prepareTerminalPreview('x'.repeat(1024 * 1024));

      expect(preview.wasLimited).toBe(true);
      expect(preview.omittedLongLine).toBe(true);
      expect(preview.text).toContain('omitted');
      expect(preview.text.length).toBeLessThan(256);
    });

    it('keeps a bounded tail from the final adjacent terminal block', () => {
      const preview = prepareTerminalOutputBlocksPreview([
        { output: 'old output\n'.repeat(10_000) },
        { output: 'final diagnostic' },
      ]);

      expect(preview.text).toContain('final diagnostic');
      expect(new TextEncoder().encode(preview.text).byteLength).toBeLessThanOrEqual(
        TERMINAL_PREVIEW_MAX_BYTES
      );
    });
  });
});

describe('terminal-clipboard-shortcuts', () => {
  function keyEvent(init: Partial<KeyboardEvent> & Pick<KeyboardEvent, 'key'>): KeyboardEvent {
    return {
      type: 'keydown',
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      code: '',
      ...init,
    } as KeyboardEvent;
  }

  function stubPlatform(os: 'win32' | 'darwin' | 'linux'): void {
    vi.stubGlobal('window', { __LODY_PLATFORM__: { os } });
    __resetPlatformCacheForTests();
  }

  describe('terminal clipboard shortcuts', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      __resetPlatformCacheForTests();
    });

    it('on Windows copies with Ctrl+C only when text is selected', () => {
      stubPlatform('win32');
      expect(isCopyShortcut(keyEvent({ key: 'c', code: 'KeyC', ctrlKey: true }), true)).toBe(true);
      expect(isCopyShortcut(keyEvent({ key: 'c', code: 'KeyC', ctrlKey: true }), false)).toBe(
        false
      );
      expect(copyShortcutBinding()).toBe('ctrl+c');
      expect(usesWindowsCopyPasteRightClick()).toBe(true);
    });

    it('on Linux keeps Ctrl+V for the shell and pastes with Ctrl+Shift+V', () => {
      stubPlatform('linux');
      expect(isPasteShortcut(keyEvent({ key: 'v', code: 'KeyV', ctrlKey: true }))).toBe(false);
      expect(
        isPasteShortcut(keyEvent({ key: 'v', code: 'KeyV', ctrlKey: true, shiftKey: true }))
      ).toBe(true);
      expect(isCopyShortcut(keyEvent({ key: 'c', code: 'KeyC', ctrlKey: true }), true)).toBe(false);
      expect(copyShortcutBinding()).toBe('ctrl+shift+c');
      expect(usesWindowsCopyPasteRightClick()).toBe(false);
    });
  });
});

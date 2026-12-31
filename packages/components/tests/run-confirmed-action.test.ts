import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import type { TFunction } from 'i18next';
import { runConfirmedAction } from '../src/lib/run-confirmed-action';
import { toastManager } from '../src/lib/toast';

const t = ((key: string) => key) as unknown as TFunction;
let add: MockInstance<typeof toastManager.add>;
const shown = () => add.mock.lastCall![0];
const answer = () => shown().actionProps?.onClick?.({} as never);

beforeEach(() => {
  add = vi.spyOn(toastManager, 'add');
});
afterEach(() => add.mockRestore());

it('reopens a failed form with its input, and falls back to Retry when it cannot open', async () => {
  let formFree = false;
  const saved: string[] = [];
  let online = false;
  const reopened: string[] = [];
  await runConfirmedAction(
    t,
    async () => {
      if (!online) throw new Error('machine offline');
      saved.push('typed name');
    },
    {
      reopen: (message) => {
        if (!formFree) return false;
        reopened.push(message);
        return true;
      },
    }
  );
  expect(shown().actionProps?.children).toBe('common.edit');
  // The toast is all that still holds the input, so it waits for an answer.
  expect(shown().timeout).toBe(0);

  // Another form is open: the input is not thrown away, it can still be sent.
  answer();
  expect(reopened).toEqual([]);
  expect(shown().actionProps?.children).toBe('common.retry');
  online = true;
  answer();
  await vi.waitFor(() => expect(saved).toEqual(['typed name']));

  online = false;
  formFree = true;
  await runConfirmedAction(t, () => Promise.reject(new Error('refused')), {
    reopen: (message) => void reopened.push(message),
  });
  answer();
  expect(reopened).toEqual(['refused']);
});

it('never offers one-click repetition of what must be confirmed again', async () => {
  await runConfirmedAction(t, () => Promise.reject(new Error('no')), {
    failureTitle: 'Delete failed',
    offerRetry: false,
  });
  expect(shown().title).toBe('Delete failed');
  expect(shown().actionProps).toBeUndefined();
});

it('offers Retry when the page that owned the form is gone', async () => {
  await runConfirmedAction(t, () => Promise.reject(new Error('no')), {
    reopen: () => true,
    canReopen: () => false,
  });
  expect(shown().actionProps?.children).toBe('common.retry');
});

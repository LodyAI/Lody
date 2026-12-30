// @vitest-environment jsdom
import { act } from 'react';
import { SessionSubConversationConfirmationView } from '../src/components/sessions/session-sub-conversation-confirmation';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FocusScope,
  useFocusScopeSwitcher,
  useListKeyboardNavigation,
} from '../src/ui/focus-scope';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function ListScope({ id, interceptRight = false }: { id: string; interceptRight?: boolean }) {
  useListKeyboardNavigation({ scopeId: id });
  return (
    <FocusScope id={id}>
      <button type="button" data-id={`${id}-1`} data-scope-item="row">
        {id} 1
      </button>
      <button
        type="button"
        aria-current={id === 'middle' ? 'page' : undefined}
        data-id={`${id}-2`}
        data-scope-item="row"
        onKeyDown={(event) => {
          if (interceptRight && event.key === 'ArrowRight') event.preventDefault();
        }}
      >
        {id} 2
      </button>
    </FocusScope>
  );
}

function Harness({ interceptRight = false }: { interceptRight?: boolean }) {
  useFocusScopeSwitcher();
  return (
    <>
      <ListScope id="left" interceptRight={interceptRight} />
      <FocusScope id="content">
        <ListScope id="middle" />
        <ListScope id="right" />
      </FocusScope>
    </>
  );
}

function ModalHarness({
  mode = 'radix',
}: {
  mode?: 'radix' | 'base-ui-dialog' | 'base-ui-alertdialog';
}) {
  useFocusScopeSwitcher();
  return (
    <>
      <ListScope id="background" />
      {mode === 'radix' ? (
        <div role="dialog" data-state="open">
          <ListScope id="dialog-left" />
          <ListScope id="dialog-right" />
        </div>
      ) : mode === 'base-ui-dialog' ? (
        <div role="dialog" data-open="">
          <ListScope id="dialog-left" />
          <ListScope id="dialog-right" />
        </div>
      ) : (
        <div role="alertdialog" data-open="">
          <ListScope id="dialog-left" />
          <ListScope id="dialog-right" />
        </div>
      )}
    </>
  );
}

function DirectControlHarness() {
  useFocusScopeSwitcher();
  return (
    <>
      <FocusScope id="direct-left">
        <button type="button" data-testid="direct-control">
          Direct control
        </button>
      </FocusScope>
      <ListScope id="direct-right" />
    </>
  );
}

function press(target: HTMLElement, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }));
}

describe('focus-scope keyboard navigation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  it.each([false, true, 'body'])(
    'restores an archived row only while focus is unclaimed (%s)',
    async (moveAway) => {
      const render = (ids: string[]) => (
        <Provider>
          <FocusScope id="archive-list">
            {ids.map((id) => (
              <button key={id} data-scope-item="row" data-id={id}>
                {id}
              </button>
            ))}
          </FocusScope>
          <button data-outside>Elsewhere</button>
        </Provider>
      );
      await act(async () => root.render(render(['first', 'archived', 'next'])));
      const archived = container.querySelector<HTMLElement>('[data-id="archived"]')!;
      const outside = container.querySelector<HTMLElement>('[data-outside]')!;
      await act(async () => {
        archived.focus();
        if (moveAway) outside.focus();
        if (moveAway === 'body') outside.blur();
      });
      await act(async () => root.render(render(['first', 'next'])));
      expect(document.activeElement).toBe(
        moveAway === 'body'
          ? document.body
          : moveAway
            ? outside
            : container.querySelector('[data-id="next"]')
      );
    }
  );

  it.each([['first'], []])(
    'keeps the list reachable after removing its final row (%j)',
    async (...remaining) => {
      const ids = remaining as string[];
      const render = (rows: string[]) => (
        <Provider>
          <FocusScope id="archive-last">
            {rows.map((id) => (
              <button key={id} data-scope-item="row" data-id={id}>
                {id}
              </button>
            ))}
          </FocusScope>
        </Provider>
      );
      await act(async () => root.render(render(['first', 'last'])));
      await act(async () => container.querySelector<HTMLElement>('[data-id="last"]')!.focus());
      await act(async () => root.render(render(ids)));
      expect(document.activeElement).toBe(
        container.querySelector(
          ids.length ? '[data-id="first"]' : '[data-focus-scope="archive-last"]'
        )
      );
    }
  );

  it('returns from archive confirmation to a surviving row when the trigger was removed', async () => {
    const render = (open: boolean, removed = false) => (
      <Provider>
        <FocusScope id="confirm-archive">
          {!removed && (
            <button data-scope-item="row" data-id="archive-trigger">
              Archive
            </button>
          )}
          <button data-scope-item="row" data-id="survivor">
            Survivor
          </button>
        </FocusScope>
        <SessionSubConversationConfirmationView
          pending={open ? { action: 'archive', count: 0, workingCount: 0 } : null}
          onAnswer={() => {}}
        />
      </Provider>
    );
    await act(async () => root.render(render(false)));
    await act(async () =>
      container.querySelector<HTMLElement>('[data-id="archive-trigger"]')!.focus()
    );
    await act(async () => root.render(render(true)));
    await act(async () => root.render(render(false, true)));
    expect(document.activeElement).toBe(container.querySelector('[data-id="survivor"]'));
  });

  it('moves only inside the active list and restores its item across scope switches', async () => {
    await act(async () =>
      root.render(
        <Provider store={createStore()}>
          <Harness />
        </Provider>
      )
    );
    const left1 = container.querySelector<HTMLElement>('[data-id="left-1"]')!;
    const left2 = container.querySelector<HTMLElement>('[data-id="left-2"]')!;
    const middle1 = container.querySelector<HTMLElement>('[data-id="middle-1"]')!;
    const middle2 = container.querySelector<HTMLElement>('[data-id="middle-2"]')!;

    await act(async () => left1.focus());
    await act(async () => press(left1, 'Escape'));
    await act(async () => press(left1, 'ArrowDown'));
    expect(document.activeElement).toBe(left2);

    await act(async () => press(left2, 'ArrowRight'));
    expect(document.activeElement).toBe(middle2);
    await act(async () => press(middle2, 'ArrowUp'));
    expect(document.activeElement).toBe(middle1);

    await act(async () => press(middle1, 'ArrowLeft'));
    expect(document.activeElement).toBe(left2);
  });

  it.each(['radix', 'base-ui-dialog', 'base-ui-alertdialog'] as const)(
    'keeps scope switching inside an open dialog (%s)',
    async (mode) => {
      await act(async () =>
        root.render(
          <Provider store={createStore()}>
            <ModalHarness mode={mode} />
          </Provider>
        )
      );
      const dialogLeft = container.querySelector<HTMLElement>('[data-id="dialog-left-1"]')!;
      const dialogRight = container.querySelector<HTMLElement>('[data-id="dialog-right-1"]')!;

      await act(async () => dialogLeft.focus());
      await act(async () => press(dialogLeft, 'ArrowLeft'));
      expect(document.activeElement).toBe(dialogLeft);
      await act(async () => press(dialogLeft, 'ArrowRight'));
      expect(document.activeElement).toBe(dialogRight);
    }
  );
});

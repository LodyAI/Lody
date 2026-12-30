// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SessionAutoDelivery, SessionId } from '@lody/shared';
import type { AutoDeliverOptions } from '@lody/shared/automations';
import { AutoDeliveryDialog } from '../src/components/sessions/session-auto-delivery';
import { useAutoDeliveryDisplay } from '../src/components/sessions/use-auto-delivery-display';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  await initI18n('en');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (name: string) => {
  const match = [...document.querySelectorAll('button')].find((item) => item.textContent === name);
  if (!match) throw new Error(`Missing button: ${name}`);
  return match;
};

/** The conversation around the dialog, with a Host that answers only when told to. */
function mountConversation() {
  let settle!: (ok: boolean) => void;
  let publish!: (status: SessionAutoDelivery | null) => void;
  function Conversation() {
    const [open, setOpen] = useState(true);
    const [enabled, setEnabled] = useState(false);
    const [status, setStatus] = useState<SessionAutoDelivery | null>(null);
    publish = setStatus;
    const display = useAutoDeliveryDisplay({
      sessionId: 'session' as SessionId,
      status,
      enabled,
      setAutoDeliver: (setting: AutoDeliverOptions | false) => {
        const previous = enabled;
        setEnabled(setting !== false);
        return new Promise<boolean>((resolve) => {
          settle = (ok) => {
            if (!ok) setEnabled(previous);
            resolve(ok);
          };
        });
      },
    });
    const shared = { open, onOpenChange: setOpen };
    return (
      <>
        <output>{display.starting ? 'starting' : (display.status?.state ?? 'none')}</output>
        <button onClick={() => setOpen(true)}>Reopen</button>
        {enabled ? (
          <AutoDeliveryDialog
            {...shared}
            mode="manage"
            onSave={display.setAutoDeliver}
            onTurnOff={() => display.setAutoDeliver(false)}
          />
        ) : (
          <AutoDeliveryDialog
            {...shared}
            mode="start"
            prState={{ kind: 'no-pr-has-changes' }}
            onStart={display.setAutoDeliver}
          />
        )}
      </>
    );
  }
  return {
    render: () => act(async () => root.render(<Conversation />)),
    settle: (ok: boolean) => act(async () => settle(ok)),
    publish: (status: SessionAutoDelivery | null) => act(async () => publish(status)),
    note: () => container.querySelector('output')?.textContent,
  };
}
const dialogOpen = () =>
  document.querySelector('[role="dialog"]:not([data-ending-style])') !== null;

it('closes on Start and Turn off while the Host has not answered, and shows the choice', async () => {
  const conversation = mountConversation();
  await conversation.render();
  await act(async () => button('Create PR & Start').click());
  expect(dialogOpen()).toBe(false);
  expect(conversation.note()).toBe('starting');
  await conversation.settle(true);
  expect(conversation.note()).toBe('starting');
  await conversation.publish({ state: 'ci', updatedAt: 1 });
  expect(conversation.note()).toBe('ci');

  await act(async () => button('Reopen').click());
  await act(async () => button('Turn off').click());
  expect(dialogOpen()).toBe(false);
  expect(conversation.note()).toBe('none');
  // Confirmed, but the cleared status has not synced yet: it must not flash back.
  await conversation.settle(true);
  expect(conversation.note()).toBe('none');
  await conversation.publish(null);
  expect(conversation.note()).toBe('none');
});

it('takes the shown choice back when the Host rejects it', async () => {
  const conversation = mountConversation();
  await conversation.render();
  await act(async () => button('Create PR & Start').click());
  expect(conversation.note()).toBe('starting');
  await conversation.settle(false);
  expect(conversation.note()).toBe('none');
});

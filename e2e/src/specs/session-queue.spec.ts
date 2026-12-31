import { test, expect } from '../harness/fixtures.js';

const HOLD_PROMPT = '[LODY-QUEUE-001:HOLD] Keep this turn running.';
const CANCELLED_PROMPT = '[LODY-QUEUE-001:CANCELLED] This queued message must not run.';
const RETAINED_PROMPT = '[LODY-QUEUE-001:RETAINED] This queued message must run next.';

test(
  'remove one queued follow-up and dispatch only the retained message',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-QUEUE-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: (ctx) => {
        if (ctx.currentRequest.includes('[LODY-QUEUE-001:HOLD]')) {
          return {
            type: 'stream-and-hold',
            mode: 'hold',
            prefix: 'Synthetic queue hold started.',
            holdKey: 'queue-hold',
          };
        }
        if (ctx.currentRequest.includes('[LODY-QUEUE-001:CANCELLED]')) {
          return { type: 'reply', mode: 'cancelled', text: 'Unexpected cancelled run.' };
        }
        if (ctx.currentRequest.includes('[LODY-QUEUE-001:RETAINED]')) {
          return {
            type: 'reply',
            mode: 'retained',
            text: 'Synthetic retained queue message complete.',
          };
        }
        return { type: 'reply', mode: 'other', text: 'Synthetic response complete.' };
      },
    });
    await desktop.seedAgent({ name: 'Queue Scripted Agent', server: acp });

    const settings = await desktop.openSettings();
    const queueBehavior = settings.getByRole('radiogroup', {
      name: /^(Queued message behavior|排队消息行为)$/u,
    });
    await queueBehavior.getByRole('radio', { name: /^(Queue|排队)$/u }).click();
    await expect(queueBehavior.getByRole('radio', { name: /^(Queue|排队)$/u })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await desktop.closeSettings();

    await desktop.sendPrompt(HOLD_PROMPT);
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    await expect(
      desktop.page.getByText('Synthetic queue hold started.', { exact: true })
    ).toBeVisible({ timeout: 30_000 });
    await expect(desktop.stopButton).toBeVisible();
    await acp.waitForEvent((e) => e.event === 'hold-started', 20_000, 'queue hold started');

    const rows = desktop.page.locator('[data-message-queue-row]');
    const cancelledRow = rows.filter({ hasText: CANCELLED_PROMPT });
    const retainedRow = rows.filter({ hasText: RETAINED_PROMPT });
    const moreButton = desktop.page.getByRole('button', { name: /^(More|更多)$/u });

    await desktop.sendPrompt(CANCELLED_PROMPT);
    await expect(cancelledRow).toBeVisible({ timeout: 20_000 });

    await desktop.sendPrompt(RETAINED_PROMPT);
    await expect(retainedRow).toBeVisible({ timeout: 20_000 });
    await expect(cancelledRow).toBeVisible();
    await expect(cancelledRow.or(retainedRow)).toHaveCount(2);
    await expect(retainedRow.locator(moreButton)).toBeVisible();

    await cancelledRow.locator(moreButton).click();
    await desktop.page.getByRole('menuitem', { name: /^(Delete|删除)$/u }).click();
    await expect(desktop.page.getByText(CANCELLED_PROMPT, { exact: true })).toBeHidden({
      timeout: 20_000,
    });
    await expect(cancelledRow).toHaveCount(0);
    await expect(retainedRow).toBeVisible();
    await expect(retainedRow.locator(moreButton)).toBeVisible();

    acp.releaseHold('queue-hold');
    const heldEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.mode === 'hold',
      20_000,
      'held turn completion'
    );
    expect(heldEnd.stopReason).toBe('end_turn');

    const retainedEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.mode === 'retained',
      20_000,
      'retained turn completion'
    );
    expect(retainedEnd.stopReason).toBe('end_turn');

    await expect(
      desktop.page.getByText('Synthetic retained queue message complete.', { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    await expect(desktop.page.getByText(/^(Up next|下一步)/u)).toBeHidden({ timeout: 20_000 });

    const modes = acp
      .turnEvents()
      .filter((e) => e.event === 'prompt-start')
      .map((e) => e.mode);
    expect(modes).toEqual(['hold', 'retained']);
  }
);

const INTERRUPT_HOLD_PROMPT = '[LODY-QUEUE-002:HOLD] Keep this unsteerable turn running.';
const INTERRUPT_FOLLOWUP_PROMPT = '[LODY-QUEUE-002:FOLLOWUP] Interrupt and run this instead.';

test(
  'force interrupt active turn and dispatch follow-up when steer is unsupported',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-QUEUE-002'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: (ctx) => {
        if (ctx.currentRequest.includes('[LODY-QUEUE-002:HOLD]')) {
          return {
            type: 'stream-and-hold',
            mode: 'hold',
            prefix: 'Synthetic unsteerable turn started.',
            holdKey: 'force-interrupt-hold',
          };
        }
        if (ctx.currentRequest.includes('[LODY-QUEUE-002:FOLLOWUP]')) {
          return {
            type: 'reply',
            mode: 'followup',
            text: 'Synthetic force-interrupt follow-up complete.',
          };
        }
        return { type: 'reply', mode: 'other', text: 'Synthetic response complete.' };
      },
    });
    await desktop.seedAgent({ name: 'Force Interrupt Agent', server: acp });

    const settings = await desktop.openSettings();
    const queueBehavior = settings.getByRole('radiogroup', {
      name: /^(Queued message behavior|排队消息行为)$/u,
    });
    await queueBehavior.getByRole('radio', { name: /^(Steer|引导)$/u }).click();
    await expect(queueBehavior.getByRole('radio', { name: /^(Steer|引导)$/u })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    const forceInterruptToggle = settings.locator('#steer-force-interrupt-toggle');
    await expect(forceInterruptToggle).toBeVisible();
    await forceInterruptToggle.click();
    await expect(forceInterruptToggle).toHaveAttribute('aria-checked', 'true');
    await desktop.closeSettings();

    await desktop.sendPrompt(INTERRUPT_HOLD_PROMPT);
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    await expect(
      desktop.page.getByText('Synthetic unsteerable turn started.', { exact: true })
    ).toBeVisible({ timeout: 30_000 });
    await expect(desktop.stopButton).toBeVisible();
    await acp.waitForEvent(
      (e) => e.event === 'hold-started',
      20_000,
      'force-interrupt hold started'
    );

    await desktop.sendPrompt(INTERRUPT_FOLLOWUP_PROMPT);

    await acp.waitForEvent((e) => e.event === 'session-cancel', 20_000, 'session cancel');
    const heldEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.mode === 'hold',
      20_000,
      'interrupted turn completion'
    );
    expect(heldEnd.stopReason).toBe('cancelled');

    const followupEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.mode === 'followup',
      20_000,
      'follow-up turn completion'
    );
    expect(followupEnd.stopReason).toBe('end_turn');

    await expect(
      desktop.page.getByText('Synthetic force-interrupt follow-up complete.', { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    await expect(desktop.page.getByText(/^(Up next|下一步)/u)).toBeHidden({ timeout: 20_000 });
  }
);

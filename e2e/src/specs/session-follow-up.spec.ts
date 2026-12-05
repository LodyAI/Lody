import { test, expect } from '../harness/fixtures.js';

const FOLLOW_UP_MARKERS = ['follow-up-1', 'follow-up-2'] as const;

test(
  'dispatch consecutive follow-ups sent to an idle Session exactly once and in order',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-simulator', '@LODY-SESSION-005'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp();
    await desktop.seedAgent({ name: 'Scripted Follow-up Agent', server: acp });

    await desktop.sendPrompt('Start the deterministic conversation [MARK:first]');
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    const firstEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.marker === 'first',
      30_000,
      'first turn prompt-end'
    );
    expect(firstEnd.stopReason).toBe('end_turn');
    await expect(
      desktop.page.getByText('Synthetic response complete.', { exact: true }).first()
    ).toBeVisible({ timeout: 30_000 });
    await desktop.expectSessionIdle();

    const sessionId = firstEnd.sessionId!;
    for (const marker of FOLLOW_UP_MARKERS) {
      await desktop.sendPrompt(`Follow up turn [MARK:${marker}]`);
      const completed = await acp.waitForEvent(
        (e) => e.event === 'prompt-end' && e.sessionId === sessionId && e.marker === marker,
        30_000,
        `follow-up ${marker} prompt-end`
      );
      expect(completed.stopReason).toBe('end_turn');
      await desktop.expectSessionIdle();
    }

    const promptStarts = acp
      .turnEvents()
      .filter((e) => e.event === 'prompt-start' && e.sessionId === sessionId && e.marker)
      .map((e) => e.marker);
    expect(promptStarts).toEqual(['first', ...FOLLOW_UP_MARKERS]);

    const lodySessionId = await desktop.archiveCurrentSession();
    await desktop.openArchive();
    await desktop.deleteArchivedSessionPermanently(lodySessionId);
    await acp.waitForProcessesExited([firstEnd.pid]);
  }
);

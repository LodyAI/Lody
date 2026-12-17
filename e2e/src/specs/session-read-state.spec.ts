import { test } from '../harness/fixtures.js';
import {
  SESSION_RESPONSE_TEXT,
  SessionReadStateFixture,
} from '../support/fixtures/session-read-state-fixture.js';
import { SessionReadStatePage } from '../support/pages/session-read-state-page.js';

test(
  'mark a Session unread and clear the state by opening it',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-SESSION-003'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({ type: 'reply', text: SESSION_RESPONSE_TEXT }),
    });
    await desktop.seedAgent({ name: 'Read State Scripted Agent', server: acp });

    const fixture = new SessionReadStateFixture('');
    const page = new SessionReadStatePage(desktop.page, fixture);
    await page.createTwoSessions();
    await page.markFirstSessionUnread();
    await page.expectUnreadIndicator();
    await page.openFirstSession();
    await page.expectUnreadCleared();
    await page.deleteBothSessions();
    await page.expectBothSessionsDeleted();
  }
);

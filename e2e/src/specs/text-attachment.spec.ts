import { test } from '../harness/fixtures.js';
import {
  SESSION_RESPONSE_TEXT,
  TextAttachmentFixture,
} from '../support/fixtures/text-attachment-fixture.js';
import { TextAttachmentPage } from '../support/pages/text-attachment-page.js';

test(
  'exercise text attachment draft, persistence, Archive, and cross-Session isolation',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-ATTACHMENT-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({ type: 'reply', text: SESSION_RESPONSE_TEXT }),
    });
    await desktop.seedAgent({ name: 'Text Attachment Scripted Agent', server: acp });

    const fixture = new TextAttachmentFixture('');
    const page = new TextAttachmentPage(desktop.page, fixture);
    await page.createPrimarySession();
    await page.cancelAttachmentPicker();
    await page.expectCancelledPickerLeavesEmptyComposer();
    await page.addAndSendLocalTextAttachment();
    await page.expectSentAttachmentAndClearedComposer();
    await page.sendPlainTextFollowUp();
    await page.expectPlainTextFollowUpWithoutAttachment();
    await page.reopenPrimarySessionThroughSidebar();
    await page.expectPrimarySessionAfterReopen();
    await page.archiveAndRestorePrimarySession();
    await page.expectRestoredPrimarySession();
    await page.createAttachmentFreeSession();
    await page.expectAttachmentIsolationInSecondarySession();
    await page.permanentlyDeletePrimarySession();
    await page.expectPrimaryDeletionKeepsSecondarySession();
    await page.permanentlyDeleteSecondarySession();
    await page.expectAllSessionsDeleted();
  }
);

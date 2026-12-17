import { test } from '../harness/fixtures.js';
import {
  SESSION_RESPONSE_TEXT,
  SidebarSearchFixture,
} from '../support/fixtures/sidebar-search-fixture.js';
import { SidebarSearchPage } from '../support/pages/sidebar-search-page.js';

test(
  'search, rename, revisit, archive, and delete across a three-Session index',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-SEARCH-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({ type: 'reply', text: SESSION_RESPONSE_TEXT }),
    });
    await desktop.seedAgent({ name: 'Sidebar Search Scripted Agent', server: acp });

    const fixture = new SidebarSearchFixture('');
    const page = new SidebarSearchPage(desktop.page, fixture);
    await page.createSessionMatrix();
    await page.searchWithCasePartialAndNoMatches();
    await page.expectSidebarListRestoredAfterClearingSearch();
    await page.renameTargetAfterSearching();
    await page.expectRenamedTargetSearchIndex();
    await page.findAndOpenRenamedTargetSession();
    await page.expectTargetSessionOpen();
    await page.reopenTargetThroughSidebar();
    await page.expectSessionMatrixAfterReopen();
    await page.archiveTargetSession();
    await page.expectArchivedTargetRemovedFromSearchIndex();
    await page.deleteArchivedTargetSession();
    await page.expectDeletedTargetRemovedFromSearchIndex();
    await page.deleteRemainingSessions();
    await page.expectAllSessionsDeleted();
  }
);

import { test } from '../harness/fixtures.js';
import { ProjectReopenFixture } from '../support/fixtures/project-reopen-fixture.js';
import { ProjectReopenPage } from '../support/pages/project-reopen-page.js';

test(
  'switch between local projects without duplicating a reopened folder',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-none', '@isolated', '@LODY-PROJECT-002'],
  },
  async ({ desktop }) => {
    const fixture = await ProjectReopenFixture.create();
    try {
      const page = new ProjectReopenPage(desktop.page, fixture, desktop.harness);
      await page.addFirstProject();
      await page.addSecondProjectAfterReopeningPicker();
      await page.switchToSecondProjectAndReopenFirstFromPicker();
      await page.tryAddingFirstProjectAgain();
      await page.expectCatalogKeepsOriginalRecords();
      await page.expectEmptyProjectsStayInPicker();
    } finally {
      fixture.dispose();
    }
  }
);

import { test } from '../harness/fixtures.js';
import { McpCatalogEditingFixture } from '../support/fixtures/mcp-catalog-editing-fixture.js';
import { McpCatalogEditingPage } from '../support/pages/mcp-catalog-editing-page.js';

test(
  'edit, disable, re-enable, and delete a workspace MCP catalog entry',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-none', '@isolated', '@LODY-MCP-002'],
  },
  async ({ desktop }) => {
    const fixture = new McpCatalogEditingFixture();
    const page = new McpCatalogEditingPage(desktop.page, fixture);
    await page.createDefaultEnabledServer();
    await page.expectInitialEntryPersisted();
    await page.editServer();
    await page.expectEditedEntryPersisted();
    await page.disableAndReEnableServer();
    await page.expectReEnabledEntryPersisted();
    await page.deleteServer();
    await page.expectDeletedEntryPersisted();
  }
);

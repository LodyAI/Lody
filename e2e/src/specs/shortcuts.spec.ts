import { test, expect } from '../harness/fixtures.js';
import { ShortcutPage } from '../support/pages/shortcut-page.js';

test(
  'synchronize user-rebound desktop shortcuts across windows and renderer reload',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-none', '@isolated', '@LODY-SHORTCUT-001'],
  },
  async ({ desktop }) => {
    const shortcutPage = new ShortcutPage(desktop.page);
    await shortcutPage.expectDefaultBindings();
    await shortcutPage.openSecondaryRenderer();
    await shortcutPage.expectSecondaryDefaultBindings();
    await shortcutPage.rebindSidebarToggle();
    await shortcutPage.expectOnlyUserBindingTogglesSidebarInBothRenderers();
    await shortcutPage.reloadSecondaryRenderer();
    await shortcutPage.expectOnlyUserBindingTogglesSidebarInSecondaryRenderer();
  }
);

test(
  'new-tab and shifted-punctuation shortcuts drive the conversation strip while sidebar digits do not select drafts',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-SHORTCUT-002'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp();
    await desktop.seedAgent({ name: 'Shortcut Scripted Agent', server: acp });

    await desktop.sendPrompt('Create a session for tab shortcut cycling');
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    await acp.waitForTurnEnd(1);
    await desktop.expectSessionIdle();

    const shortcutPage = new ShortcutPage(desktop.page);
    await shortcutPage.openDraftSessionTabsWithShortcut(2);
    await shortcutPage.expectActiveSessionTabPosition(3);

    for (const position of [1, 8, 9]) {
      await shortcutPage.pressSidebarSessionDigit(position);
      await shortcutPage.expectActiveSessionTabPosition(3);
    }

    await shortcutPage.switchSessionTab('previous');
    await shortcutPage.expectActiveSessionTabPosition(2);
    await shortcutPage.switchSessionTab('previous');
    await shortcutPage.expectActiveSessionTabPosition(1);
    await shortcutPage.switchSessionTab('previous');
    await shortcutPage.expectActiveSessionTabPosition(3);
    await shortcutPage.switchSessionTab('next');
    await shortcutPage.expectActiveSessionTabPosition(1);
  }
);

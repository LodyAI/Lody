import { test } from '../harness/fixtures.js';
import { SettingsAppearancePage } from '../support/pages/settings-appearance-page.js';

test(
  'cancel a theme preview without replacing the committed appearance',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-none', '@isolated', '@LODY-SETTINGS-001'],
  },
  async ({ desktop }) => {
    const appearance = new SettingsAppearancePage(desktop.page);
    await appearance.commitLightTheme();
    await appearance.expectCommittedLightThemeAfterSettingsReopen();
    await appearance.previewDarkThemeAndCancel();
    await appearance.expectCancelledPreviewKeepsCommittedLightTheme();
  }
);

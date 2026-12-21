import { test } from '../harness/fixtures.js';
import { DesktopWindowCachePage } from '../support/pages/desktop-window-cache-page.js';

test(
  'connect an auxiliary Workspace window with isolated persistent sync caches',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-none', '@isolated', '@LODY-WINDOW-001'],
  },
  async ({ desktop }) => {
    const windowCachePage = new DesktopWindowCachePage(desktop.page);
    await windowCachePage.openAuxiliaryWorkspace();
    await windowCachePage.expectAuxiliaryRuntimeCacheIsolation();
  }
);

import type { Page } from '@playwright/test';
import type { ElectronHarness } from '../electron-harness.js';

export type SystemFolderDialog = Pick<ElectronHarness, 'chooseFolderInNextSystemDialog'>;

/**
 * Chooses **Add a folder** in the open project menu and answers the system's
 * folder dialog with `rootPath`. This computer is the only machine in these
 * journeys, so no machine is asked for.
 */
export async function addFolderFromProjectMenu(
  page: Page,
  systemDialog: SystemFolderDialog,
  rootPath: string
): Promise<void> {
  await systemDialog.chooseFolderInNextSystemDialog(rootPath);
  await page.getByRole('menuitem', { name: /^(Add a folder|添加文件夹)$/u }).click();
}

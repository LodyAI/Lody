import { expect, type Locator, type Page } from '@playwright/test';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export class ReviewPage {
  private readonly sidePanel: Locator;
  private readonly sidePanelTabList: Locator;

  constructor(private readonly page: Page) {
    this.sidePanel = page.locator('[data-lody-session-tab-region="side-panel"]');
    this.sidePanelTabList = this.sidePanel.locator('[data-lody-side-panel-tab-list="true"]');
  }

  async openFilesPanel(): Promise<void> {
    const showSidebar = this.page.getByRole('button', { name: /^(Show sidebar|显示侧边栏)$/u });
    if (await showSidebar.isVisible()) {
      await showSidebar.click();
      await this.waitForSidebarState(false);
    }

    const existingTab = this.filesTabs().first();
    if ((await existingTab.count()) > 0) {
      await existingTab.click();
    } else {
      const emptyStateButton = this.sidePanel.getByRole('button', {
        name: /^(Files|文件)$/iu,
      });
      if (await emptyStateButton.isVisible()) {
        await emptyStateButton.click();
      } else {
        await this.sidePanel.getByRole('button', { name: /^(Add panel|添加面板)$/u }).click();
        await this.page.getByRole('menuitem', { name: /^(Files|文件)$/iu }).click();
      }
    }

    await expect(this.activeSidePanelTab()).toContainText(/^(Files|文件)$/iu);
    await expect(this.sidePanel.getByRole('tree')).toBeVisible({ timeout: 60_000 });
  }

  async openFileFromTree(folders: readonly string[], fileName: string): Promise<void> {
    const tree = this.sidePanel.getByRole('tree');
    for (const folder of folders) {
      const folderRow = tree
        .locator('[role="treeitem"]')
        .filter({ hasText: new RegExp(`^${escapeRegExp(folder)}$`, 'u') })
        .first();
      await expect(folderRow).toBeVisible({ timeout: 30_000 });
      if ((await folderRow.getAttribute('aria-expanded')) !== 'true') {
        await folderRow.click();
      }
      await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
    }

    const fileRow = tree
      .locator('[role="treeitem"]')
      .filter({ hasText: new RegExp(`^${escapeRegExp(fileName)}$`, 'u') })
      .first();
    await expect(fileRow).toBeVisible({ timeout: 30_000 });
    await fileRow.click();

    await expect(this.activeSidePanelTab()).toContainText(fileName, { timeout: 30_000 });
  }

  async closeActiveFileTab(fileName: string): Promise<void> {
    const activeTab = this.activeSidePanelTab();
    await expect(activeTab).toContainText(fileName);
    await activeTab
      .getByRole('button', {
        name: new RegExp(
          `^(Close ${escapeRegExp(fileName)}|关闭\\s*${escapeRegExp(fileName)})$`,
          'iu'
        ),
      })
      .click();
  }

  async closeFilesPanel(): Promise<void> {
    const filesTab = this.filesTabs().first();
    if ((await filesTab.count()) === 0) return;
    await filesTab.click();
    await expect(this.activeSidePanelTab()).toContainText(/^(Files|文件)$/iu);
    await this.activeSidePanelTab()
      .getByRole('button', { name: /^(Close Files|关闭\s*文件)$/iu })
      .click();
    await expect(this.filesTabs()).toHaveCount(0);
  }

  async openChangesPanel(expectedPaths: readonly string[]): Promise<void> {
    const showSidebar = this.page.getByRole('button', { name: /^(Show sidebar|显示侧边栏)$/u });
    if (await showSidebar.isVisible()) {
      await showSidebar.click();
      await this.waitForSidebarState(false);
    }

    const existingTab = this.allChangesTabs().first();
    if ((await existingTab.count()) > 0) {
      await existingTab.click();
    } else {
      const emptyStateButton = this.sidePanel.getByRole('button', {
        name: /^(All Changes|全部变更)$/iu,
      });
      if (await emptyStateButton.isVisible()) {
        await emptyStateButton.click();
      } else {
        await this.sidePanel.getByRole('button', { name: /^(Add panel|添加面板)$/u }).click();
        await this.page.getByRole('menuitem', { name: /^(All Changes|全部变更)$/iu }).click();
      }
    }

    await expect(this.activeSidePanelTab()).toContainText(/^(All Changes|全部变更)$/iu);
    for (const path of expectedPaths) {
      await expect(this.changeRow(path)).toBeVisible({ timeout: 60_000 });
    }
  }

  async openChangedFile(path: string, expectedPaths: readonly string[]): Promise<void> {
    await this.openChangesPanel(expectedPaths);
    await this.changeRow(path).click();
    await expect(this.activeSidePanelTab()).toContainText(/^(All Changes|全部变更)$/iu);

    const diffBlocks = this.sidePanel.locator('[data-diff-path]');
    await expect(diffBlocks).toHaveCount(expectedPaths.length, { timeout: 60_000 });
    const focusedCard = this.diffBlock(path).locator('[data-section-id="diff-viewer"]');
    await expect(focusedCard).toHaveCount(1, { timeout: 60_000 });
    await expect(focusedCard).toBeInViewport();
    await expect(focusedCard.locator('[aria-expanded]').first()).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    for (const otherPath of expectedPaths) {
      if (otherPath === path) continue;
      await expect(this.diffBlock(otherPath).locator('[aria-expanded]').first()).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    }
  }

  async expandCollapsedDiffCard(path: string): Promise<void> {
    const block = this.diffBlock(path);
    const trigger = block.locator('[aria-expanded]').first();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await block.getByTitle(path, { exact: true }).click();
    const viewer = block.locator('[data-section-id="diff-viewer"]');
    await expect(viewer).toHaveCount(1, { timeout: 60_000 });
    await expect(viewer.locator('[aria-expanded]').first()).toHaveAttribute(
      'aria-expanded',
      'true'
    );
  }

  async hide(): Promise<void> {
    await this.sidePanel.getByRole('button', { name: /^(Hide sidebar|隐藏侧边栏)$/u }).click();
    await this.waitForSidebarState(true);
    await expect(
      this.page.getByRole('button', { name: /^(Show sidebar|显示侧边栏)$/u })
    ).toBeVisible();
  }

  async show(): Promise<void> {
    await this.page.getByRole('button', { name: /^(Show sidebar|显示侧边栏)$/u }).click();
    await this.waitForSidebarState(false);
    await expect(
      this.sidePanel.getByRole('button', { name: /^(Hide sidebar|隐藏侧边栏)$/u })
    ).toBeVisible();
  }

  async closeDiffViewer(): Promise<void> {
    const readyDiffs = this.sidePanel.locator('[data-section-id="diff-viewer"]');
    await expect(readyDiffs.first()).toBeVisible();

    const activeTab = this.activeSidePanelTab();
    await expect(activeTab).toContainText(/^(All Changes|全部变更)$/iu);
    await activeTab
      .getByRole('button', { name: /^(Close All Changes|关闭\s*全部变更)$/iu })
      .click();

    await expect(readyDiffs).toHaveCount(0);
    await expect(this.allChangesTabs()).toHaveCount(1);
  }

  async closeChangesPanel(): Promise<void> {
    await expect(this.sidePanel.locator('[data-section-id="diff-viewer"]')).toHaveCount(0);
    const activeTab = this.activeSidePanelTab();
    await expect(activeTab).toContainText(/^(All Changes|全部变更)$/iu);
    await activeTab
      .getByRole('button', { name: /^(Close All Changes|关闭\s*全部变更)$/iu })
      .click();
    await expect(this.allChangesTabs()).toHaveCount(0);
    await expect(this.sidePanel.locator('[data-id^="change:"]')).toHaveCount(0);
    await expect(this.sidePanel.locator('[data-section-id="diff-viewer"]')).toHaveCount(0);
  }

  private allChangesTabs(): Locator {
    return this.sidePanelTabList
      .locator('[role="tab"]')
      .filter({ hasText: /^(All Changes|全部变更)$/iu });
  }

  private filesTabs(): Locator {
    return this.sidePanelTabList.locator('[role="tab"]').filter({ hasText: /^(Files|文件)$/iu });
  }

  private diffBlock(path: string): Locator {
    return this.sidePanel.locator(`[data-diff-path=${JSON.stringify(path)}]`);
  }

  private activeSidePanelTab(): Locator {
    return this.sidePanelTabList.locator('[role="tab"][aria-selected="true"]');
  }

  private changeRow(path: string): Locator {
    return this.sidePanel.getByTitle(path, { exact: true }).locator('xpath=self::button');
  }

  private async waitForSidebarState(hidden: boolean): Promise<void> {
    const animatedPanel = this.sidePanel.locator('xpath=ancestor::*[@aria-hidden][1]');
    await expect(animatedPanel).toHaveAttribute('aria-hidden', String(hidden));
    await animatedPanel.evaluate(async (element) => {
      await Promise.all(
        element.getAnimations({ subtree: true }).map(async (animation) => {
          try {
            await animation.finished;
          } catch {
            // A replacement animation is itself the next observable state.
          }
        })
      );
    });
  }
}

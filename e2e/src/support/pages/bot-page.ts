import { expect, type Locator, type Page } from '@playwright/test';
import type { DesktopApp } from '../../harness/desktop-app.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function botUrlPattern(botId: string): RegExp {
  const raw = escapeRegExp(botId);
  const encoded = escapeRegExp(encodeURIComponent(botId));
  return new RegExp(`#/local/bots/(?:${raw}|${encoded})(?:\\?.*)?$`, 'u');
}

export async function enableBotMode(desktop: DesktopApp): Promise<void> {
  const settings = await desktop.openSettings('about');
  const developerModeSwitch = settings.getByRole('switch', {
    name: 'Developer mode',
    exact: true,
  });
  if (!(await developerModeSwitch.isVisible().catch(() => false))) {
    await settings.getByRole('button', { name: 'Open Source Licenses', exact: true }).dblclick();
    await expect(developerModeSwitch).toBeVisible({ timeout: 10_000 });
  }
  if ((await developerModeSwitch.getAttribute('aria-checked')) !== 'true') {
    await developerModeSwitch.click();
    await expect(developerModeSwitch).toHaveAttribute('aria-checked', 'true');
  }
  const lodyAgentSwitch = settings.getByRole('switch', { name: 'Lody Agent', exact: true });
  if ((await lodyAgentSwitch.getAttribute('aria-checked')) !== 'true') {
    await lodyAgentSwitch.click();
    await expect(lodyAgentSwitch).toHaveAttribute('aria-checked', 'true');
  }
  const botSwitch = settings.getByRole('switch', { name: 'Bot', exact: true });
  await expect(botSwitch).toBeEnabled({ timeout: 10_000 });
  await expect(botSwitch).toHaveAttribute('aria-checked', 'true');
  await desktop.closeSettings();
  await expect(desktop.page.locator('[data-sidebar-specialist-bots]')).toBeVisible({
    timeout: 10_000,
  });
}

export async function openBotRoute(desktop: DesktopApp, botId: string): Promise<void> {
  await desktop.navigate('/$workspaceName/bots/$botId', {
    workspaceName: 'local',
    botId,
  });
  await expect(desktop.page).toHaveURL(botUrlPattern(botId), { timeout: 15_000 });
}

export function globalInboxAlertTrigger(page: Page): Locator {
  return page.locator('[data-global-inbox-peek-open], [data-global-inbox-capsule="alert"]').first();
}

export async function openGlobalInboxDecisionDetail(
  page: Page,
  expectedText: string
): Promise<Locator> {
  const detail = page.locator('[data-global-inbox-panel="detail"]');
  const list = page.locator('[data-global-inbox-panel="list"]');
  const trigger = globalInboxAlertTrigger(page);
  await expect(detail.or(list).or(trigger).first()).toBeVisible({ timeout: 20_000 });
  if (
    !(await detail.isVisible().catch(() => false)) &&
    !(await list.isVisible().catch(() => false))
  ) {
    await trigger.click();
    await expect(detail.or(list).first()).toBeVisible({ timeout: 10_000 });
  }

  if (await list.isVisible().catch(() => false)) {
    const row = list
      .locator('[data-inbox-category="bot"]')
      .filter({ hasText: expectedText })
      .first();
    await expect(row).toBeVisible({ timeout: 10_000 });
    await row.locator('[data-inbox-item-open]').click();
  }

  await expect(detail).toBeVisible({ timeout: 10_000 });
  return detail;
}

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
  const botSwitch = settings.getByRole('switch', { name: 'Bot', exact: true });
  await expect(botSwitch).toBeEnabled({ timeout: 10_000 });
  if ((await botSwitch.getAttribute('aria-checked')) !== 'true') {
    await botSwitch.click();
    await expect(botSwitch).toHaveAttribute('aria-checked', 'true');
  }
  await desktop.closeSettings();
  await expect(navigationSection(desktop.page, 'bot')).toBeVisible({ timeout: 10_000 });
}

/** The rail button that shows the user's Bots or their Sessions beside it. */
export function navigationSection(page: Page, section: 'bot' | 'session'): Locator {
  return page.locator(`[data-navigation-rail-item="${section}"]`);
}

/** A Bot's row in the Bot list. */
export function botNavigationRow(page: Page, botId: string): Locator {
  return page.locator(`[data-bot-navigation-open="${botId}"]`);
}

/** Desktop Bot header identity row (replaces mobile-only BotSessionTopBar). */
export function botHeaderIdentity(page: Page): Locator {
  return page.locator('[data-bot-header-identity]');
}

/** Collapsed Bot identity & Needs You pill inside the desktop header. */
export function botNeedsYouPill(page: Page): Locator {
  return page.locator('[data-bot-needs-you-pill]');
}

/** Expanded standalone BotNeedsYouDeck container. */
export function botNeedsYouDeck(page: Page): Locator {
  return page.locator('[data-bot-needs-you-deck]');
}

/** Desktop header New chat button mounted in BotNeedsYouDeck headerRightSlot. */
export function botHeaderNewChatButton(page: Page): Locator {
  return page.locator('[data-bot-topbar-new-chat]');
}

/** Tucked composer eyebrow hosting an open inline bot_question. */
export function botQuestionEyebrow(page: Page): Locator {
  return page.locator('[data-bot-question-eyebrow]');
}

/** Tucked composer eyebrow hosting an attached Bot Inbox reply target. */
export function botInboxReplyTarget(page: Page): Locator {
  return page.locator('[data-bot-inbox-reply-target]');
}

/** Dual-view BotChatsHost sidebar wrapper (`bubbles` or `rows`). */
export function botChatsHost(page: Page): Locator {
  return page.locator('[data-bot-chats-host]');
}

/** Bot Kanban board container inside the Tasks side panel. */
export function botKanbanBoard(page: Page, boardId?: string): Locator {
  return boardId
    ? page.locator(`[data-bot-kanban-board="${boardId}"]`)
    : page.locator('[data-bot-kanban-board]').first();
}

export async function openBotRoute(desktop: DesktopApp, botId: string): Promise<void> {
  await desktop.navigate('/$workspaceName/bots/$botId', {
    workspaceName: 'local',
    botId,
  });
  await expect(desktop.page).toHaveURL(botUrlPattern(botId), { timeout: 15_000 });
}

export async function expectBotHeaderName(page: Page, botName: string): Promise<void> {
  await expect(botHeaderIdentity(page)).toContainText(botName, { timeout: 15_000 });
}

/** Opens BotNeedsYouDeck from its collapsed pill if not already expanded. */
export async function openNeedsYouDeck(page: Page): Promise<Locator> {
  const deck = botNeedsYouDeck(page);
  if (!(await deck.isVisible().catch(() => false))) {
    const pill = botNeedsYouPill(page);
    await expect(pill).toBeVisible({ timeout: 20_000 });
    await pill.click();
  }
  await expect(deck).toBeVisible({ timeout: 15_000 });
  return deck;
}

export function globalInboxAlertTrigger(page: Page): Locator {
  return page.locator('[data-global-inbox-peek-open], [data-global-inbox-capsule="alert"]').first();
}

/** Expands the Bot's right-side panel (Tasks / Connectors / Memory) when collapsed. */
export async function openBotSidePanel(page: Page): Promise<void> {
  const tasksTab = page.getByRole('tab', { name: 'Tasks', exact: true });
  if (!(await tasksTab.isVisible().catch(() => false))) {
    const showBtn = page.getByRole('button', { name: 'Show sidebar', exact: true });
    await expect(showBtn).toBeVisible({ timeout: 15_000 });
    await showBtn.click();
  }
  await expect(tasksTab).toBeVisible({ timeout: 15_000 });
}

/** Expands the collapsed Done bucket on the Bot task board when present. */
export async function expandBotTaskBoardDone(page: Page): Promise<void> {
  const toggle = page.locator('[data-bot-task-board-bucket-toggle="accepted"]');
  if (await toggle.isVisible().catch(() => false)) {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
  }
}

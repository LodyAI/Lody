import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import {
  LONG_REPLY_PROMPT,
  MCP_APP_PROMPT,
  type McpAppFixture,
} from '../fixtures/mcp-app-fixture.js';
import { SettingsAppearancePage } from './settings-appearance-page.js';

const AGENT_NAME = 'Deterministic MCP App Agent';
const SANDBOX_URL = 'lody-mcp-app://sandbox/';
const CONTROL_KEY = 'lody-e2e-mcp-app-storage-control';
const WORKING_STORAGE = { origin: 'null', storage: 'ok', session: 'ok', cookie: 'ok' } as const;

/** What the synthetic app reports about `prefers-color-scheme`; `first` is read before its first paint. */
type ColorSchemeProbe = {
  first: 'dark' | 'light';
  current: 'dark' | 'light';
};

/** Composited colour where the transparent app draws nothing, and the card surface it must show. */
type FrameBackdrop = { backdrop: string; surface: string };

/**
 * RGB of the top-left pixel of an 8-bit RGB/RGBA PNG. Every PNG row filter predicts that pixel
 * from zeros, so its bytes after the filter byte are the raw value.
 */
function firstPngPixel(png: Buffer): string {
  expect(png.readUInt8(24)).toBe(8);
  expect([2, 6]).toContain(png.readUInt8(25));
  const idat: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      idat.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const [r, g, b] = inflateSync(Buffer.concat(idat)).subarray(1, 4);
  return `rgb(${r}, ${g}, ${b})`;
}

function channels(color: string): number[] {
  return (color.match(/\d+/gu) ?? []).slice(0, 3).map(Number);
}

/** What the synthetic app reports after touching Web Storage and cookies (see `mcp-app-scripted-acp.mjs`). */
type StorageProbe = {
  origin: string;
  storage: string;
  session: string;
  cookie: string;
  before: string | null;
  marker: string;
};

/** Files under `root` whose bytes contain `marker` as Latin-1 or UTF-16LE (Chromium's DOM storage encodings). */
function filesContaining(root: string, marker: string): string[] {
  const needles = [Buffer.from(marker, 'latin1'), Buffer.from(marker, 'utf16le')];
  const found: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && statSync(path).size > 0) {
        let bytes: Buffer;
        try {
          bytes = readFileSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EBUSY') continue;
          throw error;
        }
        if (needles.some((needle) => bytes.includes(needle))) found.push(path);
      }
    }
  };
  visit(root);
  return found;
}

export class McpAppPage {
  private acpSessionId: string | undefined;
  private readonly storageProbes: StorageProbe[] = [];
  private readonly colorSchemeProbes: Array<
    ColorSchemeProbe & FrameBackdrop & { desktopTheme: string }
  > = [];
  private readonly appearance: SettingsAppearancePage;

  constructor(
    private readonly page: Page,
    private readonly electronApp: ElectronApplication,
    private readonly fixture: McpAppFixture
  ) {
    this.appearance = new SettingsAppearancePage(page);
  }

  async commitDesktopTheme(theme: 'dark' | 'light'): Promise<void> {
    await this.appearance.commitTheme(theme);
  }

  async configureAgentFromSettings(): Promise<void> {
    await this.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = this.page.getByRole('dialog').filter({
      has: this.page.getByRole('navigation', { name: /^(Settings|设置)$/u }),
    });
    await expect(settings).toBeVisible();
    await settings.locator('[data-settings-tab-id="agents"]').click();
    const addProvider = settings.getByRole('button', { name: /^(Add provider|添加 Provider)$/u });
    await expect(addProvider.first()).toBeEnabled({ timeout: 60_000 });
    await addProvider.first().click();
    await this.page.getByRole('option', { name: /^(Custom command|自定义命令)$/u }).click();
    await this.page.locator('#agent-config-name').fill(AGENT_NAME);
    await this.page.locator('#custom-acp-command').fill(this.fixture.agentCommandLine);
    await this.page.getByRole('button', { name: /^(Test command|测试命令)$/u }).click();
    await expect(this.page.getByText(/^(Ready|就绪)$/u).first()).toBeVisible({ timeout: 60_000 });
    await this.page.getByRole('button', { name: /^(Create|创建)$/u }).click();
    await expect(this.page.getByText(AGENT_NAME, { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await this.page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
  }

  async sendMcpAppPrompt(): Promise<void> {
    await expect(this.page.locator('#chat-prompt')).toBeEditable({ timeout: 60_000 });
    await this.page.locator('#chat-prompt').fill(MCP_APP_PROMPT);
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();
    const prompt = await this.fixture.waitForEvent(
      (event) => event.event === 'prompt-end' && event.mode === 'mcp-app'
    );
    this.acpSessionId = prompt.sessionId;
    await expect(this.page.getByText('Synthetic board opened.', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  }

  async expectCardShowsToolResult(): Promise<void> {
    const card = this.page.getByTestId('mcp-app-tool-call');
    await expect(card.getByText(/^(Opened|已打开) Synthetic Board$/u)).toBeVisible();
    const frame = card.getByTestId('mcp-app-frame');
    await expect(frame).toHaveAttribute('title', 'Synthetic Board');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(frame).toHaveAttribute('credentialless', '');
    await expect(frame).toHaveAttribute('src', SANDBOX_URL);
    await expect(this.app().locator('#result')).toHaveText('Synthetic board has 3 cards', {
      timeout: 30_000,
    });
    await expect(this.app().locator('#mode')).toHaveText('inline');
  }

  async expectAppStorageInOpaqueOrigin(): Promise<void> {
    const probe = await this.readStorageProbe();
    expect(probe).toMatchObject({ ...WORKING_STORAGE, before: null });
    this.storageProbes.push(probe);
  }

  async reloadMainWindow(): Promise<void> {
    await this.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(this.page.getByTestId('mcp-app-tool-call')).toBeVisible({ timeout: 60_000 });
  }

  /**
   * The proxy's in-memory storage never reaches Chromium, so the app marker must
   * be absent from user data. The renderer's own `localStorage` write is the
   * positive control proving the disk scan can see a flushed value.
   */
  async expectAppStorageWasEphemeral(evidencePath: string, screenshotPath: string): Promise<void> {
    const [first] = this.storageProbes;
    expect(first).toBeDefined();
    await expect(this.app().locator('#result')).toHaveText('Synthetic board has 3 cards', {
      timeout: 30_000,
    });
    const reloaded = await this.readStorageProbe();
    expect(reloaded).toMatchObject({ ...WORKING_STORAGE, before: null });
    expect(reloaded.marker).not.toBe(first!.marker);
    this.storageProbes.push(reloaded);

    const userDataDir = await this.electronApp.evaluate(({ app }) => app.getPath('userData'));
    const control = `lody-e2e-control-${randomUUID()}`;
    await this.page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      CONTROL_KEY,
      control,
    ] as const);
    await this.electronApp.evaluate(({ session }) => session.defaultSession.flushStorageData());
    await expect
      .poll(() => filesContaining(userDataDir, control).length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    const persisted = this.storageProbes.flatMap((probe) =>
      filesContaining(userDataDir, probe.marker)
    );
    writeFileSync(
      evidencePath,
      `${JSON.stringify(
        {
          probes: this.storageProbes,
          controlFoundIn: filesContaining(userDataDir, control),
          probeFoundIn: persisted,
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    await this.page.evaluate((key) => localStorage.removeItem(key), CONTROL_KEY);
    expect(persisted).toEqual([]);
    await this.page.getByTestId('mcp-app-tool-call').screenshot({ path: screenshotPath });
  }

  /** The app paints no background, so the card's dark surface must show through the frame. */
  async expectDarkAppearanceFromFirstPaint(screenshotPath: string): Promise<void> {
    const dark = { first: 'dark', current: 'dark' } as const;
    await expect.poll(() => this.readColorScheme(), { timeout: 30_000 }).toEqual(dark);
    const card = this.page.getByTestId('mcp-app-tool-call');
    await expect(card.getByTestId('mcp-app-frame')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    const backdrop = await this.expectFrameShowsCardSurface();
    this.colorSchemeProbes.push({ desktopTheme: 'dark', ...dark, ...backdrop });
    await card.screenshot({ path: screenshotPath });
  }

  /** Rows this far from the viewport are past the list's overscan and unmount unless retained. */
  async scrollAppOutOfView(): Promise<void> {
    await this.page.locator('[data-keyboard-nav="composer"]').fill(LONG_REPLY_PROMPT);
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();
    await this.fixture.waitForEvent(
      (event) => event.event === 'prompt-end' && event.mode === 'long-reply'
    );
    const viewport = this.conversationViewport();
    await viewport.hover();
    await expect
      .poll(async () => {
        await this.page.mouse.wheel(0, 2_000);
        return this.appDistanceAboveViewport();
      })
      .toBeGreaterThan(2_000);
    await expect(viewport.getByText('Synthetic paragraph 120.', { exact: true })).toBeVisible();
  }

  /** The random storage marker is written once per document, so an equal one is the same document. */
  async expectAppSurvivedScrolling(evidencePath: string): Promise<void> {
    const before = this.storageProbes.at(-1)!;
    const requests = () =>
      this.fixture
        .readEvents()
        .filter(({ event }) => event === 'mcp-app-load' || event === 'mcp-app-resource-read')
        .length;
    const requestsBefore = requests();
    await this.conversationViewport().hover();
    await expect
      .poll(async () => {
        await this.page.mouse.wheel(0, -2_000);
        return this.appDistanceAboveViewport();
      })
      .toBeLessThanOrEqual(0);
    const after = await this.readStorageProbe();
    writeFileSync(
      evidencePath,
      `${JSON.stringify({ before, after, requestsBefore, requestsAfter: requests() }, null, 2)}\n`,
      'utf8'
    );
    expect(after.marker).toBe(before.marker);
    expect(requests()).toBe(requestsBefore);
  }

  /** `first` staying dark proves the same document switched, without a reload. */
  async expectLiveLightAppearance(evidencePath: string, screenshotPath: string): Promise<void> {
    const light = { first: 'dark', current: 'light' } as const;
    await expect.poll(() => this.readColorScheme(), { timeout: 30_000 }).toEqual(light);
    const backdrop = await this.expectFrameShowsCardSurface();
    this.colorSchemeProbes.push({ desktopTheme: 'light', ...light, ...backdrop });
    writeFileSync(
      evidencePath,
      `${JSON.stringify({ probes: this.colorSchemeProbes }, null, 2)}\n`,
      'utf8'
    );
    await this.page.getByTestId('mcp-app-tool-call').screenshot({ path: screenshotPath });
  }

  async addCardFromApp(): Promise<void> {
    await this.app().getByRole('button', { name: 'Add card', exact: true }).click();
  }

  async expectRoundTripUpdatedApp(screenshotPath: string): Promise<void> {
    await expect(this.app().locator('#result')).toHaveText('Synthetic board has 4 cards', {
      timeout: 30_000,
    });
    const sessionId = this.acpSessionId;
    expect(sessionId).toBeTruthy();
    const events = this.fixture.readEvents();
    const toolCalls = events.filter((event) => event.event === 'mcp-app-tool-call');
    expect(toolCalls).toMatchObject([{ sessionId, name: 'add_card', cards: 4 }]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'mcp-app-load', sessionId, toolCallId: 'mcp-app-call-1' })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'mcp-app-resource-read',
        sessionId,
        uri: 'ui://synthetic/board.html',
      })
    );
    const initialize = events.find(
      (event) => event.event === 'initialize' && event.pid === toolCalls[0]!.pid
    );
    expect(initialize?.clientMcpApps).toEqual({ version: 1 });
    await this.page.getByTestId('mcp-app-tool-call').screenshot({ path: screenshotPath });
  }

  private conversationViewport() {
    return this.page.locator('[data-conversation-scroll-engine]');
  }

  /** `NaN` once the card is unmounted, which no comparison above accepts. */
  private async appDistanceAboveViewport(): Promise<number> {
    return this.page.evaluate(() => {
      const viewport = document.querySelector('[data-conversation-scroll-engine]');
      const card = document.querySelector('[data-testid="mcp-app-tool-call"]');
      if (!viewport || !card) return Number.NaN;
      return viewport.getBoundingClientRect().top - card.getBoundingClientRect().bottom;
    });
  }

  private async readStorageProbe(): Promise<StorageProbe> {
    const storage = this.app().locator('#storage');
    await expect(storage).not.toBeEmpty({ timeout: 30_000 });
    return JSON.parse((await storage.textContent()) ?? '') as StorageProbe;
  }

  /**
   * Samples the composited pixel near the frame's bottom-right corner, where the synthetic app
   * draws nothing, inset past a classic (non-overlay) scrollbar. Chromium paints an opaque canvas
   * there when the frame element's and the document's color schemes disagree, which no DOM style
   * reports.
   */
  private async expectFrameShowsCardSurface(): Promise<FrameBackdrop> {
    const frame = this.page.getByTestId('mcp-app-tool-call').getByTestId('mcp-app-frame');
    const surface = await frame.evaluate(
      (element) => getComputedStyle(element.parentElement!.parentElement!).backgroundColor
    );
    await frame.scrollIntoViewIfNeeded();
    const box = await frame.boundingBox();
    expect(box).not.toBeNull();
    const clip = { x: box!.x + box!.width - 24, y: box!.y + box!.height - 24, width: 1, height: 1 };
    const sample = async () => firstPngPixel(await this.page.screenshot({ clip }));
    const target = channels(surface);
    const matchesSurface = (color: string) =>
      channels(color).every((value, i) => Math.abs(value - target[i]!) <= 2);
    await expect
      .poll(
        async () => {
          const backdrop = await sample();
          return matchesSurface(backdrop) ? surface : backdrop;
        },
        { timeout: 10_000 }
      )
      .toBe(surface);
    return { backdrop: await sample(), surface };
  }

  private async readColorScheme(): Promise<ColorSchemeProbe | null> {
    const text = await this.app().locator('#color-scheme').textContent();
    return text ? (JSON.parse(text) as ColorSchemeProbe) : null;
  }

  private app() {
    return this.page.getByTestId('mcp-app-tool-call').getByTestId('mcp-app-frame').contentFrame();
  }
}

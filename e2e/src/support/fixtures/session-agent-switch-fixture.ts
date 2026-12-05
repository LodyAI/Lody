import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { quoteCommandArgument } from './command-line.js';
import { isFixtureProcessAlive } from './process-liveness.js';

const fixtureDirectory = dirname(fileURLToPath(import.meta.url));
const SCRIPTED_ACP_ENTRY = resolve(fixtureDirectory, 'session-agent-switch-scripted-acp.mjs');

export type SessionAgentSwitchVariant = 'provider-a' | 'provider-b';

export type SessionAgentSwitchEvent = {
  at: string;
  event: string;
  pid: number;
  variant?: SessionAgentSwitchVariant;
  purpose?: 'turn' | 'title';
  sessionId?: string;
  turnId?: string;
  prompt?: string;
};

export class SessionAgentSwitchFixture {
  readonly providerAName = 'Synthetic Switch Provider A';
  readonly providerBName = 'Synthetic Switch Provider B';
  readonly initialPrompt = 'Initial task in Provider A for mid-session handover.';
  readonly handoverPrompt = 'Continue task in Provider B after handover.';
  readonly providerAResponse = 'Synthetic Provider A initial answer complete.';
  readonly providerBPartial = 'Synthetic Provider B handover started.';
  readonly providerBComplete = 'Synthetic Provider B handover complete.';
  readonly thoughtSecret = 'THOUGHT_SECRET_E2E_DO_NOT_LEAK';
  readonly toolTitleSecret = 'TOOL_TITLE_SECRET_E2E';
  readonly toolTextSecret = 'RAW_TOOL_TEXT_SECRET_E2E';
  readonly expectedDiffFact = '[Diff: src/switch-target.ts]';
  readonly providerACommandLine: string;
  readonly providerBCommandLine: string;

  constructor(
    readonly eventLogPath: string,
    readonly releaseSignalPath: string
  ) {
    writeFileSync(eventLogPath, '', 'utf8');
    rmSync(releaseSignalPath, { force: true });
    this.providerACommandLine = this.commandLineFor('provider-a');
    this.providerBCommandLine = this.commandLineFor('provider-b');
  }

  readEvents(): SessionAgentSwitchEvent[] {
    try {
      return readFileSync(this.eventLogPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as SessionAgentSwitchEvent];
          } catch {
            return [];
          }
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  hasAnyProviderBTurnPrompt(): boolean {
    return this.readEvents().some(
      (entry) =>
        entry.variant === 'provider-b' &&
        entry.purpose === 'turn' &&
        (entry.event === 'prompt-start' ||
          entry.event === 'handover-held' ||
          entry.event === 'prompt-end')
    );
  }

  countProviderBSessions(): number {
    return this.readEvents().filter(
      (entry) =>
        entry.variant === 'provider-b' && entry.purpose === 'turn' && entry.event === 'session-new'
    ).length;
  }

  async waitForProviderAComplete(): Promise<SessionAgentSwitchEvent> {
    return await this.waitForEvent('prompt-end', 'provider-a');
  }

  async waitForProviderBHeld(): Promise<SessionAgentSwitchEvent> {
    return await this.waitForEvent('handover-held', 'provider-b');
  }

  async waitForProviderBComplete(): Promise<SessionAgentSwitchEvent> {
    return await this.waitForEvent('prompt-end', 'provider-b');
  }

  releaseProviderB(): void {
    writeFileSync(this.releaseSignalPath, 'release\n', { flag: 'wx' });
  }

  expectSanitizedHandoverPrompt(providerBPromptText: string): void {
    expect(providerBPromptText).toContain(this.initialPrompt);
    expect(providerBPromptText).toContain(this.providerAResponse);
    expect(providerBPromptText).toContain(this.expectedDiffFact);
    expect(providerBPromptText).toContain(this.handoverPrompt);
    expect(providerBPromptText).not.toContain(this.thoughtSecret);
    expect(providerBPromptText).not.toContain(this.toolTitleSecret);
    expect(providerBPromptText).not.toContain(this.toolTextSecret);
  }

  async expectProcessExited(pid: number): Promise<void> {
    await expect
      .poll(() => isFixtureProcessAlive(pid, this.eventLogPath), {
        timeout: 30_000,
        intervals: [100, 250, 500, 1_000],
      })
      .toBe(false);
  }

  private async waitForEvent(
    eventName: SessionAgentSwitchEvent['event'],
    variant: SessionAgentSwitchVariant
  ): Promise<SessionAgentSwitchEvent> {
    await expect
      .poll(
        () =>
          this.readEvents().find(
            (entry) =>
              entry.event === eventName && entry.variant === variant && entry.purpose === 'turn'
          ),
        { timeout: 30_000, intervals: [50, 100, 250, 500] }
      )
      .toBeDefined();
    const match = this.readEvents().find(
      (entry) => entry.event === eventName && entry.variant === variant && entry.purpose === 'turn'
    );
    if (!match) throw new Error(`Missing ${eventName} event for ${variant}`);
    return match;
  }

  private commandLineFor(variant: SessionAgentSwitchVariant): string {
    return [
      process.execPath,
      SCRIPTED_ACP_ENTRY,
      this.eventLogPath,
      variant,
      this.releaseSignalPath,
    ]
      .map(quoteCommandArgument)
      .join(' ');
  }
}

import { expect, test } from '../harness/fixtures.js';
import type { AgentProviderLifecycleFixture } from '../support/fixtures/agent-provider-lifecycle-fixture.js';
import { AgentProviderLifecyclePage } from '../support/pages/agent-provider-lifecycle-page.js';

test(
  'manage custom command Agent Providers across Settings, reopen, and isolated Sessions',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-AGENT-001'],
  },
  async ({ desktop, startAcp }) => {
    test.setTimeout(180_000);
    const initialResponseText = 'Synthetic initial Agent Provider lifecycle complete.';
    const editedResponseText = 'Synthetic edited Agent Provider lifecycle complete.';
    const alternateResponseText = 'Synthetic alternate Agent Provider lifecycle complete.';

    const acp = await startAcp({
      onPrompt: (ctx) => {
        if (ctx.variant === 'initial')
          return { type: 'reply', text: initialResponseText, mode: 'initial' };
        if (ctx.variant === 'edited')
          return { type: 'reply', text: editedResponseText, mode: 'edited' };
        if (ctx.variant === 'alternate')
          return { type: 'reply', text: alternateResponseText, mode: 'alternate' };
        return { type: 'reply', text: 'Synthetic unexpected variant response.' };
      },
    });

    const firstSessionPrompt = 'Complete the edited Agent Provider lifecycle request.';
    const secondSessionPrompt = 'Complete the independent Agent Provider lifecycle request.';
    const editedCustomPrompt = 'Use the edited synthetic provider instructions.';
    const alternateCustomPrompt = 'Use the independent synthetic provider instructions.';

    const fixtureAdapter = {
      initialProviderName: 'Synthetic custom command provider',
      editedProviderName: 'Edited custom command provider',
      alternateProviderName: 'Independent custom command provider',
      rejectedProviderName: 'Rejected custom command provider',
      initialCustomPrompt: 'Use the initial synthetic provider instructions.',
      editedCustomPrompt,
      alternateCustomPrompt,
      cancelledProviderName: 'Cancelled custom command provider',
      cancelledCustomPrompt: 'Do not persist this synthetic provider instruction.',
      firstSessionPrompt,
      secondSessionPrompt,
      initialResponseText,
      editedResponseText,
      alternateResponseText,
      invalidAgentCommandLine: 'lody-agent-provider-command "unterminated',
      initialAgentCommandLine: acp.commandSpec('initial').commandLine,
      editedAgentCommandLine: acp.commandSpec('edited').commandLine,
      alternateAgentCommandLine: acp.commandSpec('alternate').commandLine,
      eventLogPath: '',
    } as unknown as AgentProviderLifecycleFixture;

    const providerPage = new AgentProviderLifecyclePage(desktop.page, fixtureAdapter);

    await providerPage.rejectInvalidProviderAndCancel();
    await providerPage.expectRejectedProviderAbsent();

    await providerPage.createProvider();
    await providerPage.expectInitialProviderPersisted();

    await providerPage.cancelDraftEdits();
    await providerPage.expectCancelledEditsDidNotPersist();

    await providerPage.saveEditedProviderAndCreateAlternate();
    await providerPage.revisitProviderCatalogThroughSettings();
    await providerPage.expectReopenedProviderMatrix();

    await providerPage.createIsolatedSessions();
    await providerPage.expectIsolatedSessionMatrix();

    const editedStart = await acp.waitForEvent(
      (e) =>
        e.event === 'prompt-start' &&
        e.variant === 'edited' &&
        Boolean(e.promptText?.includes(firstSessionPrompt)) &&
        Boolean(e.promptText?.includes(editedCustomPrompt)),
      30_000,
      'edited provider prompt-start'
    );
    const alternateStart = await acp.waitForEvent(
      (e) =>
        e.event === 'prompt-start' &&
        e.variant === 'alternate' &&
        Boolean(e.promptText?.includes(secondSessionPrompt)) &&
        Boolean(e.promptText?.includes(alternateCustomPrompt)),
      30_000,
      'alternate provider prompt-start'
    );
    expect(editedStart.sessionId).toBeTruthy();
    expect(alternateStart.sessionId).toBeTruthy();
    expect(editedStart.sessionId).not.toBe(alternateStart.sessionId);
    const editedEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === editedStart.sessionId,
      30_000,
      'edited provider prompt-end'
    );
    const alternateEnd = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === alternateStart.sessionId,
      30_000,
      'alternate provider prompt-end'
    );
    expect(editedEnd.stopReason).toBe('end_turn');
    expect(alternateEnd.stopReason).toBe('end_turn');
    expect(
      acp.events.some(
        (e) =>
          e.event === 'prompt-start' &&
          e.variant === 'edited' &&
          e.promptText?.includes(secondSessionPrompt)
      )
    ).toBe(false);
    expect(
      acp.events.some(
        (e) =>
          e.event === 'prompt-start' &&
          e.variant === 'alternate' &&
          e.promptText?.includes(firstSessionPrompt)
      )
    ).toBe(false);

    await providerPage.deleteEditedProvider();
    await providerPage.expectDeletedProviderSessionBehavior();

    await providerPage.deleteSessionsAndAlternateProvider();
    await providerPage.expectCatalogAndSessionCleanup();
  }
);

import { test } from '../harness/fixtures.js';
import {
  FIRST_PROMPT_MARKER,
  FIRST_RESPONSE,
  ISOLATED_STREAM_PREFIX,
  PRIMARY_STREAM_PREFIX,
  PRIMARY_STREAM_TAIL,
  SECOND_RESPONSE,
  type ContextCopyAcpEvent,
  type ContextCopyFixture,
  type ContextCopyPromptMode,
} from '../support/fixtures/context-copy-fixture.js';
import { ContextCopyPage } from '../support/pages/context-copy-page.js';

const PRIMARY_COMPLETE_RESPONSE = `CONTEXT-PRIMARY-STREAM-PREFIX: visible in the completed response.\n\n${PRIMARY_STREAM_TAIL}`;

test(
  'copy Markdown context across message boundaries, streaming state, and isolated Sessions',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-CONTEXT-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      capabilities: {},
      onPrompt: ({ currentRequest }) => {
        if (currentRequest.includes(FIRST_PROMPT_MARKER)) {
          return { type: 'reply', text: FIRST_RESPONSE, mode: 'first' };
        }
        if (currentRequest.includes('CONTEXT-PRIMARY-LATER-USER')) {
          return { type: 'reply', text: SECOND_RESPONSE, mode: 'second' };
        }
        if (currentRequest.includes('CONTEXT-PRIMARY-STREAM')) {
          return {
            type: 'stream-and-hold',
            prefix: PRIMARY_STREAM_PREFIX,
            holdKey: 'primary-stream',
            mode: 'primary-stream',
          };
        }
        if (currentRequest.includes('CONTEXT-PRIMARY-COMPLETE')) {
          return {
            type: 'reply',
            text: PRIMARY_COMPLETE_RESPONSE,
            mode: 'primary-complete',
          };
        }
        if (currentRequest.includes('CONTEXT-ISOLATED-CANCEL')) {
          return {
            type: 'stream-and-hold',
            prefix: ISOLATED_STREAM_PREFIX,
            holdKey: 'isolated-stream',
            mode: 'isolated-stream',
          };
        }
        throw new Error(`Unexpected context copy prompt: ${currentRequest}`);
      },
    });

    await desktop.seedAgent({
      name: 'Deterministic Context Copy Agent',
      server: acp,
      select: true,
    });

    const sessionIds: Partial<Record<'primary' | 'isolated', string>> = {};
    const fixtureAdapter = {
      agentCommandLine: acp.commandSpec().commandLine,
      eventLogPath: '',
      captureSessionId: (url: string, kind: 'primary' | 'isolated') => {
        const match = /#\/(?:[^?#]*\/)?sessions\/([^/?#]+)/u.exec(url);
        if (!match?.[1]) throw new Error(`Expected a Session route, received ${url}`);
        const id = decodeURIComponent(match[1]);
        sessionIds[kind] = id;
        return id;
      },
      requireSessionId: (kind: 'primary' | 'isolated') => {
        const id = sessionIds[kind];
        if (!id) throw new Error(`The ${kind} context copy Session id has not been captured`);
        return id;
      },
      waitForEvent: async (
        event: ContextCopyAcpEvent['event'],
        mode: ContextCopyPromptMode
      ): Promise<ContextCopyAcpEvent> => {
        const mappedEvent = event === 'stream-ready' ? 'hold-started' : event;
        const found = await acp.waitForEvent(
          (entry) => entry.event === mappedEvent && entry.mode === mode,
          30_000,
          `${mappedEvent}(${mode})`
        );
        return found as unknown as ContextCopyAcpEvent;
      },
      readEvents: () => acp.events as unknown as ContextCopyAcpEvent[],
    } as unknown as ContextCopyFixture;

    const contextCopyPage = new ContextCopyPage(desktop.page, fixtureAdapter);

    await contextCopyPage.createRichPrimarySession();

    await contextCopyPage.copyContextThroughFirstUserMessage();
    await contextCopyPage.expectClipboardThroughFirstUserMessage();

    await contextCopyPage.copyContextThroughFirstAssistantResponse();
    await contextCopyPage.expectClipboardThroughFirstAssistantResponse();

    await contextCopyPage.reopenPrimarySessionThroughSidebar();
    await contextCopyPage.expectPrimaryHistoryAndCopyAfterReopen();

    await contextCopyPage.startPrimaryStreamingAndCopyCompleteSession();
    await contextCopyPage.expectIncompletePrimarySessionClipboard();

    await contextCopyPage.stopPrimaryStreamAndRequestCompletedResponse();
    await contextCopyPage.expectCompletedPrimarySessionClipboard();

    await contextCopyPage.createAndCancelIsolatedStreamingSession();
    await contextCopyPage.expectIsolatedCancelledSessionClipboard();

    await contextCopyPage.permanentlyDeleteSessions();
    await contextCopyPage.expectSessionsDeleted();
  }
);

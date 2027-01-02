import { test } from '../harness/fixtures.js';
import { createSyntheticGitRepo } from '../harness/git-fixture.js';
import type {
  SessionForkEvent,
  SessionForkFixture,
} from '../support/fixtures/session-fork-fixture.js';
import {
  SESSION_HISTORY_TEXT,
  type SessionManagementFixture,
} from '../support/fixtures/session-management-fixture.js';
import { SessionForkPage } from '../support/pages/session-fork-page.js';
import { SessionManagementPage } from '../support/pages/session-management-page.js';
import { SessionRelationLifecyclePage } from '../support/pages/session-relation-lifecycle-page.js';

test(
  'rename, pin, archive, restore, and permanently delete a local Session with history intact',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-SESSION-002'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({
        type: 'reply',
        text: SESSION_HISTORY_TEXT,
      }),
    });
    await desktop.seedAgent({
      name: 'Deterministic Session Management Agent',
      server: acp,
      select: true,
    });

    let sessionId: string | null = null;
    const fixtureAdapter = {
      agentCommandLine: acp.commandSpec().commandLine,
      eventLogPath: '',
      get sessionId() {
        return sessionId;
      },
      captureSessionId: (url: string) => {
        const match = /#\/local\/sessions\/([^?]+)/u.exec(url);
        if (!match?.[1]) throw new Error(`Expected a Session route, received ${url}`);
        sessionId = decodeURIComponent(match[1]);
        return sessionId;
      },
      requireSessionId: () => {
        if (!sessionId) throw new Error('The UI-created Session id has not been captured');
        return sessionId;
      },
    } as unknown as SessionManagementFixture;

    const managementPage = new SessionManagementPage(desktop.page, fixtureAdapter);

    await managementPage.createSession();
    await managementPage.renameSession();
    await managementPage.pinSession();
    await managementPage.expectMetadataAfterNavigation();

    await managementPage.archiveAndRestore();
    await managementPage.expectRestoredState();

    await managementPage.permanentlyDelete();
    await managementPage.expectDeletedFromLists();
  }
);

test(
  'deleting an opener Session removes child Tabs while preserving opened Sessions with dangling provenance',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-SESSION-004'],
  },
  async ({ desktop, startAcp }) => {
    const repo = createSyntheticGitRepo({ prefix: 'lody-e2e-relation-' });
    try {
      const acp = await startAcp({
        capabilities: { fork: true },
        onPrompt: () => ({
          type: 'reply',
          text: 'Synthetic forkable response complete.',
        }),
      });
      await desktop.seedAgent({
        name: 'Deterministic Session Fork Agent',
        server: acp,
        select: true,
      });
      await desktop.seedProject(repo.rootPath, { select: true });

      const forkAdapter = {
        projectName: repo.name,
        projectRoot: repo.rootPath,
        eventLogPath: acp.url,
        agentCommandLine: acp.commandSpec().commandLine,
        readEvents: () => acp.events as unknown as SessionForkEvent[],
        waitForSourcePrompt: async () => {
          const turnSession = await acp.waitForEvent(
            (e) => e.event === 'session-new' && e.purpose === 'turn' && Boolean(e.sessionId)
          );
          return (await acp.waitForEvent(
            (e) => e.event === 'prompt-end' && e.sessionId === turnSession.sessionId
          )) as unknown as SessionForkEvent;
        },
        dispose: () => repo.dispose(),
      } as unknown as SessionForkFixture;

      const forkPage = new SessionForkPage(desktop.page, forkAdapter, desktop.harness);
      const relationPage = new SessionRelationLifecyclePage(desktop.page);

      const firstFork = await forkPage.createCompletedSourceAndForkToWorktree();
      const secondFork = await forkPage.createAdditionalWorktreeFork(firstFork);
      const resources = await relationPage.seedRelationLifecycle(firstFork, secondFork);

      await relationPage.archiveRelationRoot(resources);
      await relationPage.permanentlyDeleteRelationRoot(resources);
      await relationPage.expectDanglingProvenanceAndCleanup(resources);
      await relationPage.expectColdHydrationExactDelete();
    } finally {
      repo.dispose();
    }
  }
);

import { test } from '../harness/fixtures.js';
import { createSyntheticGitRepo } from '../harness/git-fixture.js';
import type {
  SessionForkEvent,
  SessionForkFixture,
} from '../support/fixtures/session-fork-fixture.js';
import { SessionForkPage } from '../support/pages/session-fork-page.js';

test(
  'fork a completed Session into an independent worktree Session',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-FORK-001'],
  },
  async ({ desktop, startAcp }) => {
    const repo = createSyntheticGitRepo({ prefix: 'lody-e2e-fork-' });
    try {
      const acp = await startAcp({
        capabilities: { fork: true },
        onPrompt: () => ({
          type: 'reply',
          text: 'Synthetic forkable response complete.',
        }),
      });
      await desktop.seedAgent({ name: 'Deterministic Session Fork Agent', server: acp });
      await desktop.seedProject(repo.rootPath, { select: true });

      const adapter = {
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

      const forkPage = new SessionForkPage(desktop.page, adapter, desktop.harness);
      const resources = await forkPage.createCompletedSourceAndForkToWorktree();
      await forkPage.verifyOriginAndCleanup(resources);
    } finally {
      repo.dispose();
    }
  }
);

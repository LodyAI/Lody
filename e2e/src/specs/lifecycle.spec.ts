import { existsSync } from 'node:fs';
import { test, expect } from '../harness/fixtures.js';
import { createSyntheticGitRepo } from '../harness/git-fixture.js';
import {
  createSyntheticReviewRepository,
  PRIMARY_REVIEW_DIFF_PATH,
  SECONDARY_REVIEW_DIFF_PATH,
} from '../support/fixtures/synthetic-review-repository.js';
import { ReviewPage } from '../support/pages/review-page.js';
import { WorkSessionPage } from '../support/pages/work-session-page.js';

test(
  'stop and permanently delete a running ACP Session',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-simulator', '@LODY-SESSION-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({
        type: 'stream-and-hold',
        prefix: 'Synthetic response started.',
        holdKey: 'session-001',
      }),
    });
    await desktop.seedAgent({ name: 'Lifecycle Hold Agent', server: acp });

    await desktop.sendPrompt('Exercise deterministic lifecycle [HOLD]');
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    await expect(
      desktop.page.getByText('Synthetic response started.', { exact: true })
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(desktop.stopButton).toBeVisible();

    const started = await acp.waitForEvent(
      (e) => e.event === 'hold-started',
      30_000,
      'held prompt start'
    );

    await desktop.stopAgent();
    await acp.waitForEvent(
      (e) => e.event === 'session-cancel' && e.sessionId === started.sessionId,
      20_000,
      'session-cancel after Stop'
    );
    const ended = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === started.sessionId,
      20_000,
      'cancelled prompt-end'
    );
    expect(ended.stopReason).toBe('cancelled');
    await expect(desktop.stopButton).toBeHidden({ timeout: 20_000 });

    const sessionId = await desktop.archiveCurrentSession();
    await expect(desktop.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 20_000 });
    await acp.waitForProcessesExited([started.pid]);

    await desktop.openArchive();
    await desktop.deleteArchivedSessionPermanently(sessionId);
  }
);

test(
  'delete a worktree Session with ACP and Terminal resources',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-simulator', '@isolated', '@LODY-WORK-001'],
  },
  async ({ desktop, startAcp }) => {
    const repo = createSyntheticGitRepo({ prefix: 'lody-e2e-work-' });
    try {
      const acp = await startAcp();
      await desktop.seedAgent({ name: 'Worktree Lifecycle Agent', server: acp });
      await desktop.seedProject(repo.rootPath, { select: true });

      const workPage = new WorkSessionPage(desktop.page, desktop.harness);
      await workPage.enableWorktree();
      await desktop.sendPrompt('Exercise Work lifecycle');
      await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
        timeout: 30_000,
      });
      const completed = await acp.waitForTurnEnd(1);
      const turnEnd = completed.at(-1)!;
      expect(turnEnd.stopReason).toBe('end_turn');

      await workPage.openTerminalAndRun("printf 'lody-terminal-ready\\n'", 'lody-terminal-ready');
      const resources = await workPage.captureResources();

      await workPage.archiveAndDeletePermanently(resources);
      await acp.waitForProcessesExited([turnEnd.pid]);
      await expect
        .poll(() => existsSync(resources.worktreePath), {
          timeout: 30_000,
          intervals: [50, 100, 250],
        })
        .toBe(false);
    } finally {
      repo.dispose();
    }
  }
);

test(
  'open, hide, and switch a synthetic large diff',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-REVIEW-001'],
  },
  async ({ desktop, startAcp }) => {
    const reviewRepo = createSyntheticReviewRepository();
    try {
      const acp = await startAcp();
      await desktop.seedAgent({ name: 'Review Lifecycle Agent', server: acp });
      await desktop.seedProject(reviewRepo.rootPath, { select: true });

      await desktop.sendPrompt('Exercise Review large diff lifecycle');
      await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
        timeout: 30_000,
      });
      const [turnEnd] = await acp.waitForTurnEnd(1);

      const reviewPage = new ReviewPage(desktop.page);
      await reviewPage.openFilesPanel();
      await reviewPage.openFileFromTree(['src', 'generated'], 'primary-snapshot.ts');
      await reviewPage.closeActiveFileTab('primary-snapshot.ts');
      await reviewPage.closeFilesPanel();

      await reviewPage.openChangesPanel(reviewRepo.changedPaths);
      await reviewPage.openChangedFile(PRIMARY_REVIEW_DIFF_PATH, reviewRepo.changedPaths);
      await reviewPage.expandCollapsedDiffCard('README.md');
      await reviewPage.hide();
      await reviewPage.show();
      await reviewPage.openChangedFile(SECONDARY_REVIEW_DIFF_PATH, reviewRepo.changedPaths);
      await reviewPage.closeDiffViewer();
      await reviewPage.closeChangesPanel();

      const sessionId = await desktop.archiveCurrentSession();
      await desktop.openArchive();
      await desktop.deleteArchivedSessionPermanently(sessionId);
      await acp.waitForProcessesExited([turnEnd!.pid]);
    } finally {
      reviewRepo.cleanup();
    }
  }
);

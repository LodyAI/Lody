import { test, expect } from '../harness/fixtures.js';
import type { GoalSnapshot } from '../harness/scripted-acp-server.js';
import {
  GOAL_OBJECTIVE,
  GOAL_UPDATE_PROMPT,
  INDEPENDENT_SESSION_PROMPT,
  UPDATED_GOAL_OBJECTIVE,
  type GoalAcpEvent,
  type GoalSessionFixture,
} from '../support/fixtures/session-goal-fixture.js';
import { GoalSessionPage } from '../support/pages/session-goal-page.js';

const GOAL_START_MARKER = '[LODY-GOAL-001:START]';
const GOAL_UPDATE_MARKER = '[LODY-GOAL-001:UPDATE]';

function buildGoalSnapshot(
  status: 'active' | 'paused',
  revision: 'initial' | 'updated'
): GoalSnapshot {
  const updated = revision === 'updated';
  return {
    objective: updated ? UPDATED_GOAL_OBJECTIVE : GOAL_OBJECTIVE,
    status,
    tokenBudget: 10_000,
    tokensUsed: updated ? 4_200 : 1_200,
    timeUsedSeconds: updated ? 210 : 75,
    createdAtEpochSeconds: 1_700_000_000,
    updatedAtEpochSeconds: updated ? 1_700_000_210 : 1_700_000_075,
  };
}

test(
  'control and persist a goal across metadata updates, UI revisit, Archive, and Session isolation',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@LODY-GOAL-001'],
  },
  async ({ desktop, startAcp }) => {
    const sessionGoals = new Map<string, GoalSnapshot | null>();
    const acp = await startAcp({
      capabilities: { goal: true },
      onPrompt: (ctx) => {
        if (ctx.goalControl?.version === 1 && ctx.goalControl.action === 'resume') {
          const prev = sessionGoals.get(ctx.sessionId) ?? buildGoalSnapshot('active', 'updated');
          const resumed: GoalSnapshot = { ...prev, status: 'active' };
          sessionGoals.set(ctx.sessionId, resumed);
          return {
            type: 'goal',
            mode: 'resume-goal',
            goal: resumed,
            text: 'Synthetic goal resumed through prompt metadata.',
          };
        }
        if (ctx.currentRequest.includes(GOAL_START_MARKER)) {
          const goal = buildGoalSnapshot('active', 'initial');
          sessionGoals.set(ctx.sessionId, goal);
          return {
            type: 'goal',
            mode: 'initial-goal',
            goal,
            text: 'Synthetic goal is running.',
            holdKey: `goal-${ctx.sessionId}`,
          };
        }
        if (ctx.currentRequest.includes(GOAL_UPDATE_MARKER)) {
          const goal = buildGoalSnapshot('paused', 'updated');
          sessionGoals.set(ctx.sessionId, goal);
          return {
            type: 'goal',
            mode: 'update-goal',
            goal,
            text: 'Synthetic goal details updated through ACP.',
          };
        }
        return { type: 'reply', mode: 'other', text: 'Synthetic response complete.' };
      },
      onGoalControl: (ctx) => {
        if (ctx.action === 'pause') {
          const paused: GoalSnapshot | null = ctx.currentGoal
            ? { ...ctx.currentGoal, status: 'paused' }
            : null;
          sessionGoals.set(ctx.sessionId, paused);
          return { goal: paused, releaseHold: true };
        }
        sessionGoals.set(ctx.sessionId, null);
        return { goal: null };
      },
    });
    await desktop.seedAgent({ name: 'Deterministic Goal Control Agent', server: acp });

    const adapter = {
      agentCommandLine: acp.commandSpec().commandLine,
      eventLogPath: '',
      readEvents: () => acp.events as unknown as GoalAcpEvent[],
      waitForInitialGoalPrompt: async () =>
        (await acp.waitForEvent(
          (e) => e.event === 'prompt-start' && e.mode === 'initial-goal'
        )) as unknown as GoalAcpEvent,
      waitForIndependentSessionPrompt: async () =>
        (await acp.waitForEvent(
          (e) =>
            e.event === 'prompt-start' &&
            e.mode === 'other' &&
            e.promptText?.includes(INDEPENDENT_SESSION_PROMPT) === true
        )) as unknown as GoalAcpEvent,
      expectGoalCapability: async () => {
        const init = await acp.waitForEvent(
          (e) => e.event === 'initialize' && e.goalCapability !== undefined
        );
        expect(init.goalCapability).toEqual({
          version: 1,
          actions: ['set', 'pause', 'resume', 'clear'],
          controlActions: ['pause', 'clear'],
          promptActions: ['set', 'pause', 'resume', 'clear'],
        });
      },
      waitForControl: async (action: 'pause' | 'clear') =>
        (await acp.waitForEvent(
          (e) => e.event === 'goal-control' && e.action === action
        )) as unknown as GoalAcpEvent,
      waitForResumePrompt: async () =>
        (await acp.waitForEvent(
          (e) =>
            e.event === 'prompt-start' &&
            e.mode === 'resume-goal' &&
            e.goalControl?.version === 1 &&
            e.goalControl.action === 'resume'
        )) as unknown as GoalAcpEvent,
      waitForGoalUpdatePrompt: async () =>
        (await acp.waitForEvent(
          (e) =>
            e.event === 'prompt-start' &&
            e.mode === 'update-goal' &&
            e.promptText?.includes(GOAL_UPDATE_PROMPT) === true
        )) as unknown as GoalAcpEvent,
      waitForGoalSnapshot: async (
        sessionId: string,
        goalStatus: GoalAcpEvent['goalStatus'],
        objective?: string
      ) =>
        (await acp.waitForEvent(
          (e) =>
            e.event === 'goal-snapshot' &&
            e.sessionId === sessionId &&
            e.goalStatus === goalStatus &&
            (objective === undefined || e.objective === objective)
        )) as unknown as GoalAcpEvent,
      controlEvents: (sessionId: string, action: 'pause' | 'clear') =>
        acp.events.filter(
          (e) => e.event === 'goal-control' && e.sessionId === sessionId && e.action === action
        ) as unknown as GoalAcpEvent[],
      waitForEvent: async (predicate: (event: GoalAcpEvent) => boolean) =>
        (await acp.waitForEvent((e) =>
          predicate(e as unknown as GoalAcpEvent)
        )) as unknown as GoalAcpEvent,
    } as unknown as GoalSessionFixture;

    const goalPage = new GoalSessionPage(desktop.page, adapter);
    await goalPage.startRunningGoal();
    await goalPage.expectRunningGoalControls();
    await goalPage.completeIndependentSessionAndReturnToGoal();
    await goalPage.expectSessionIsolation();
    await goalPage.pauseRunningGoal();
    await goalPage.expectPausedGoalAndControlEvidence();
    await goalPage.expectPausedGoalRejectsDuplicateActions();
    await goalPage.updatePausedGoal();
    await goalPage.expectUpdatedGoalMetadataAndWireEvidence();
    await goalPage.resumePausedGoal();
    await goalPage.expectResumedGoalAndPromptEvidence();
    await goalPage.reopenGoalSessionThroughSidebar();
    await goalPage.expectUpdatedGoalAfterReopen();
    await goalPage.pauseReopenedGoalAndClearIt();
    await goalPage.expectClearedGoalStateMachineAndNoErrors();
    await goalPage.archiveAndRestoreClearedGoalSession();
    await goalPage.expectRestoredClearedGoalAndFinalCleanup();
  }
);

import { describe, expect, it } from 'vitest';
import {
  getSessionGoalCommands,
  isSessionPromptBusy,
} from '../src/components/sessions/session-goal-control';
import {
  describeSessionContinuation,
  type SessionContinuationView,
} from '../src/components/sessions/session-continuation';
import type { SessionHistory, SessionId } from '@lody/shared';
import {
  getActiveProcessingTurnId,
  isSessionContextCompacting,
  resolveSessionStopAction,
} from '../src/lib/session-context-compaction';
import { getSessionDetailInitialTabState } from '../src/lib/session-detail-initial-state';
import type { PersistedLastActiveTabState } from '../src/lib/session-draft-tabs';

describe('session-goal-control', () => {
  describe('session goal control availability', () => {
    it('keeps goals read-only for a runtime that advertises no goal actions', () => {
      expect(getSessionGoalCommands(undefined)).toEqual([]);
      expect(getSessionGoalCommands({ goalActions: [] })).toEqual([]);
    });

    it('offers only the subset a partial runtime advertised', () => {
      // `set` has no button of its own, and an unadvertised action must never get
      // one: pressing it would fail at the agent.
      expect(getSessionGoalCommands({ goalActions: ['set', 'clear'] })).toEqual(['clear']);
    });

    it('keeps a quiescent session direct-dispatchable while its goal remains active', () => {
      expect(
        isSessionPromptBusy({
          isDispatching: false,
          isSessionWorking: false,
          isGoalActive: true,
        })
      ).toBe(false);
    });
  });
});

describe('session-continuation', () => {
  const NOW = 1_700_000_000_000;

  function view(patch: Partial<SessionContinuationView> = {}): SessionContinuationView {
    return {
      id: 'wait-1',
      reason: '等 CI 通过后继续',
      phase: 'waiting',
      ...patch,
    };
  }

  describe('describeSessionContinuation', () => {
    it('does not offer resume when a permission stands in the way', () => {
      const described = describeSessionContinuation(
        view({ phase: 'matched', continuation: 'blocked', block: 'permission' }),
        NOW
      );

      expect(described).toMatchObject({
        visible: true,
        tone: 'attention',
        detail: 'blockedPermission',
        actions: { cancel: true, resume: false, askAgent: false },
      });
    });
  });
});

describe('session-context-compaction', () => {
  const historyWithStatus = (
    status: 'pending' | 'in_progress' | 'completed' | 'failed',
    finished = false
  ) =>
    [
      {
        finished,
        items: [
          {
            type: 'tool_call',
            toolCallId: 'context-compaction-1',
            title: 'Context compacting',
            status,
            activityKind: 'context_compaction',
          },
        ],
      },
    ] as Pick<SessionHistory, 'finished' | 'items'>[];

  describe('isSessionContextCompacting', () => {
    it('does not treat host turn finalization as provider termination', () => {
      expect(isSessionContextCompacting(historyWithStatus('pending', true))).toBe(true);
      expect(isSessionContextCompacting(historyWithStatus('in_progress', true))).toBe(true);
    });
  });

  it('resolveSessionStopAction keeps dead turns and live out-of-turn sessions stoppable and prioritizes latest finalized turn over an older goal', () => {
    const history = [
      { id: 'assistant:turn-1', role: 'assistant' as const },
      { id: 'assistant:turn-2', role: 'assistant' as const },
      { id: 'system-notice-1', role: 'system' as const },
    ];
    const olderGoal = { threadId: 'goal-1', turnId: 'assistant:turn-1' };
    const turnlessGoal = { threadId: 'goal-2', turnId: null };

    // Dead unfinished turn without presence stays stoppable; blank/quiescent returns null.
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: 'assistant:dead',
        isSessionActive: false,
        history,
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'assistant:dead', pauseGoal: null });
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: '   ',
        isSessionActive: false,
        history,
        fallbackSessionId: 'session-1',
      })
    ).toBeNull();

    // Live out-of-turn prefers latest finalized assistant turn over an older goal turnId (and falls back to sessionId).
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: null,
        isSessionActive: true,
        pausableGoal: olderGoal,
        history,
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'assistant:turn-2', pauseGoal: olderGoal });
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: null,
        isSessionActive: true,
        history: [],
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'session-1', pauseGoal: null });

    // A just-sent turn has no assistant entry yet: target it, not the finished reply before it.
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: null,
        isSessionActive: true,
        history: [
          ...history,
          { id: 'turn-3', role: 'user' as const },
          { id: 'system-notice-2', role: 'system' as const },
        ],
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'assistant:turn-3', pauseGoal: null });

    // Quiescent turnless goal pauses directly without cancel RPC.
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: null,
        isSessionActive: false,
        pausableGoal: turnlessGoal,
        history,
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'pause_goal', pauseGoal: turnlessGoal });
  });

  it('targets processingUserTurnId when history lags behind running status, while keeping active visible turn pinned against auto-started next turn', () => {
    const completedHistory = [
      { id: 'assistant:turn-1', role: 'assistant' as const },
      { id: 'assistant:turn-2', role: 'assistant' as const },
    ];

    // Window 2 lagging history: status is running with processingUserMsgId='turn-3',
    // but the history index still ends at completed assistant:turn-2.
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: null,
        isSessionActive: true,
        processingUserTurnId: 'turn-3',
        history: completedHistory,
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'assistant:turn-3', pauseGoal: null });

    // Stale turn guard: user clicked Stop while turn-2 was still visibly active,
    // even though meta already rolled to auto-started turn-3. Stop must stay pinned to turn-2.
    expect(
      resolveSessionStopAction({
        activeAssistantTurnId: 'assistant:turn-2',
        isSessionActive: true,
        processingUserTurnId: 'turn-3',
        history: completedHistory,
        fallbackSessionId: 'session-1',
      })
    ).toEqual({ kind: 'cancel', cancelTurnId: 'assistant:turn-2', pauseGoal: null });

    // Retired or sentinel processing ids must never be targeted.
    expect(
      getActiveProcessingTurnId({
        processingUserMsgId: 'turn-3',
        settledActivationUserMsgId: 'turn-3',
      })
    ).toBeNull();
    expect(
      getActiveProcessingTurnId({
        processingUserMsgId: 'turn-3',
        lastHandledUserMsgId: 'turn-3',
      })
    ).toBeNull();
    expect(
      getActiveProcessingTurnId({
        processingUserMsgId: 'turn-3',
        lastCanceledTurn: 'assistant:turn-3',
      })
    ).toBeNull();
    expect(
      getActiveProcessingTurnId({
        processingUserMsgId: 'cancel-active',
      })
    ).toBeNull();
    expect(
      getActiveProcessingTurnId({
        processingUserMsgId: 'turn-3',
      })
    ).toBe('turn-3');
    expect(
      getActiveProcessingTurnId({
        processingOwnedInputId: 'owned-4',
      })
    ).toBe('owned-4');
  });
});

describe('session-detail-initial-state', () => {
  const parentSessionId = 'parent-session' as SessionId;

  const persistedProviderFileState: PersistedLastActiveTabState = {
    sessionTabId: 'child-session',
    viewerTab: {
      id: 'file:file-1',
      type: 'file',
      filePath: 'src/renamed.ts',
      fileId: 'file-1',
      label: 'renamed.ts',
      startLine: 4,
      endLine: 8,
      focusRequestSeq: 2,
    },
    sidePanel: {
      open: true,
      tab: 'browser',
      tabs: ['files', 'browser'],
      sideSessionId: 'side-session-1',
      split: null,
    },
  };

  describe('getSessionDetailInitialTabState', () => {
    it('keeps the restored viewer idle for an explicit conversation deep link on one-active-surface hosts', () => {
      // Mobile shows one surface at a time: an opened-by or shared link naming
      // `session:<child>` must land on that conversation, not under the
      // restored full-screen viewer. The viewer stays as an open tab.
      expect(
        getSessionDetailInitialTabState(parentSessionId, 'session:url-child', {
          oneActiveSurface: true,
          readPersistedState: () => persistedProviderFileState,
        })
      ).toEqual({
        viewerTabs: [persistedProviderFileState.viewerTab],
        activeViewerTabId: null,
        sidePanel: persistedProviderFileState.sidePanel,
      });
      expect(
        getSessionDetailInitialTabState(parentSessionId, 'draft:draft-uuid', {
          oneActiveSurface: true,
          readPersistedState: () => persistedProviderFileState,
        }).activeViewerTabId
      ).toBeNull();
      // No explicit conversation target (entry restoration will fill the tab):
      // the viewer stays active exactly as the user left it.
      expect(
        getSessionDetailInitialTabState(parentSessionId, undefined, {
          oneActiveSurface: true,
          readPersistedState: () => persistedProviderFileState,
        }).activeViewerTabId
      ).toBe('file:file-1');
    });

    it('keeps the viewer active for explicit deep links on desktop (side panel is a second surface)', () => {
      expect(
        getSessionDetailInitialTabState(parentSessionId, 'session:url-child', {
          readPersistedState: () => persistedProviderFileState,
        }).activeViewerTabId
      ).toBe('file:file-1');
    });
  });
});

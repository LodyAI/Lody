import {
  getPendingUserTurnActivationId,
  getSessionRoomId,
  hasPendingUserTurnActivation,
  isLoroRepoDocDeleted,
  readSessionOperationTargets,
  type SessionId,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import type { AutomationOrigin, ConditionObservation } from '@lody/shared/automations';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { buildSessionArchiveMetaPatch, settleAfterArchive } from '@/commands/session';
import { createSessionBackend } from './session-backend';
import type { SessionExecutionService } from './session-execution-service';

export type AutomationSessionAdmission = {
  sessionId: SessionId;
  turnId: string;
  userId: string;
  origin: AutomationOrigin;
};

export type SessionEditAccess = 'yes' | 'no' | 'unknown';
export type SessionNativeActivity = 'idle' | 'running' | 'background';
export type AutomationWorkBoundary = 'settlement' | 'compaction';
export type LatestAssistantBoundary = 'current' | 'changed' | 'unavailable';

/** Existing Session owner; Automations cannot commit lifecycle changes through metadata alone. */
export class SessionAutomationAuthority {
  constructor(
    private readonly deps: {
      manager: LoroDocumentManager;
      execution: SessionExecutionService;
      machineId: string;
      hasOtherWork(sessionId: SessionId): boolean;
      hasOtherWorkExcluding(sessionId: SessionId, turnId: string): boolean;
      hasGoal(sessionId: SessionId): Promise<boolean>;
      nativeActivity(sessionId: SessionId): SessionNativeActivity;
      author(sessionId: SessionId): string | undefined;
      canEdit(sessionId: SessionId, userId: string): Promise<SessionEditAccess>;
    }
  ) {}

  private observations: import('./automation-observations').AutomationObservationSink | undefined;
  private pendingAutomationWork:
    | ((
        sessionId: SessionId,
        excludingInvocationId: string | undefined,
        boundary: AutomationWorkBoundary
      ) => boolean)
    | undefined;
  setPendingWork(check: SessionAutomationAuthority['pendingAutomationWork']): void {
    this.pendingAutomationWork = check;
  }
  setObservations(
    sink: import('./automation-observations').AutomationObservationSink | undefined
  ): void {
    this.observations = sink;
    this.deps.execution.setAutomationObservations(sink);
  }
  notifyNativeIdle(sessionId: SessionId): void {
    this.observations?.idle?.(sessionId);
  }
  refreshCapacity(bindingId: string) {
    return this.deps.execution.refreshProviderRateLimits(
      bindingId as import('@lody/shared').AgentConfigId
    );
  }
  author(sessionId: SessionId): string | undefined {
    return this.deps.author(sessionId);
  }
  canEdit(sessionId: SessionId, userId: string): Promise<SessionEditAccess> {
    return this.deps.canEdit(sessionId, userId);
  }
  setAdmission(
    admit: ((args: AutomationSessionAdmission) => Promise<boolean>) | undefined,
    canSubmit?: (
      sessionId: SessionId,
      turnId: string,
      origin: AutomationOrigin,
      binding: import('./automation-observations').ProviderBinding | null
    ) => boolean,
    beforeAccept?: (args: AutomationSessionAdmission) => Promise<boolean>
  ): void {
    this.deps.execution.setAutomationAdmission(admit, canSubmit, beforeAccept);
  }
  acceptInput(args: {
    sessionId: SessionId;
    turnId: string;
    userId: string;
    config: SessionTurnInputConfig;
  }): Promise<boolean> {
    return this.deps.execution.acceptAutomationInput(args);
  }
  executionRelease(sessionId: SessionId, executionId: string, userId: string) {
    return this.deps.execution.automationExecutionRelease(sessionId, executionId, userId);
  }
  inputDisposition(sessionId: SessionId, turnId: string) {
    return this.deps.execution.automationInputDisposition(sessionId, turnId);
  }
  inputAccepted(sessionId: SessionId, userId: string, turnId: string): boolean {
    return this.deps.execution.automationInputAccepted(sessionId, userId, turnId);
  }
  guardInput<A>(sessionId: SessionId, userId: string, body: () => Promise<A>): Promise<A> {
    return this.deps.execution.guardAutomationAction([sessionId], userId, body);
  }
  async cancelInput(sessionId: SessionId, turnId: string): Promise<boolean> {
    const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
    const backend = await createSessionBackend(doc);
    for (const item of await backend.getMessageQueue()) {
      if (item.userTurnId === turnId) await backend.removeMessageQueueItem(item.$cid);
    }
    const cancelled = await this.deps.execution.cancelAutomationInput(sessionId, turnId);
    await this.deps.manager.repo.flush();
    return cancelled;
  }
  /**
   * Withdraws one input only while it has not started executing. Observation
   * ownership ends where execution ownership begins: an already-running turn is
   * left alone and reported as started rather than stopped.
   */
  async withdrawInput(sessionId: SessionId, turnId: string): Promise<'withdrawn' | 'started'> {
    const startedOrEnded = () =>
      this.deps.execution.automationInputStarted(sessionId, turnId) ||
      (this.deps.execution.isInboxInputEnded(sessionId, turnId) &&
        !this.deps.execution.isInboxInputCanceled(sessionId, turnId));
    if (startedOrEnded()) return 'started';
    const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
    const backend = await createSessionBackend(doc);
    for (const item of await backend.getMessageQueue()) {
      if (item.userTurnId !== turnId) continue;
      await backend.removeMessageQueueItem(item.$cid);
    }
    await this.deps.execution.withdrawAutomationInput(sessionId, turnId);
    await this.deps.manager.repo.flush();
    if (startedOrEnded()) return 'started';
    if (this.deps.execution.isInboxInputCanceled(sessionId, turnId)) return 'withdrawn';
    return 'withdrawn';
  }
  private async inspect(
    meta: SessionMeta,
    userId: string,
    ignoreBarrier = false,
    excludingInvocationId?: string,
    workBoundary: AutomationWorkBoundary = 'settlement',
    excludingTurnId?: string
  ): Promise<ConditionObservation> {
    if (meta.machineId !== this.deps.machineId)
      return { value: 'unknown', reason: 'owner_unavailable' };
    const access = await this.deps.canEdit(meta.id, userId);
    if (access === 'no') return { value: 'no', reason: 'permission_denied' };
    if (access === 'unknown') return { value: 'unknown', reason: 'permission_unconfirmed' };
    const execution = this.deps.execution.getExecutionSnapshot(meta.id);
    if (this.deps.execution.hasBlockedAutomationExecution(meta.id) || execution.releaseBlocked)
      return { value: 'unknown', reason: 'execution_release_unconfirmed' };
    if (
      execution.hasActiveTurn ||
      execution.hasBlockingPendingCreate ||
      (!ignoreBarrier && execution.hasRewriteBarrier) ||
      (excludingTurnId
        ? this.deps.hasOtherWorkExcluding(meta.id, excludingTurnId)
        : this.deps.hasOtherWork(meta.id))
    )
      return { value: 'no', reason: 'session_work_active' };
    const pendingActivationId = getPendingUserTurnActivationId(meta);
    if (pendingActivationId !== undefined && pendingActivationId !== excludingTurnId)
      return { value: 'no', reason: 'input_pending' };
    const doc = await this.deps.manager.getOrCreateSessionDoc(meta.id);
    const backend = await createSessionBackend(doc, meta);
    if (
      (await backend.getMessageQueue()).some(
        (item) => item.userTurnId !== excludingTurnId || item.operationId !== excludingInvocationId
      )
    )
      return { value: 'no', reason: 'queue_pending' };
    if (await this.deps.hasGoal(meta.id)) return { value: 'no', reason: 'goal_active' };
    if (this.pendingAutomationWork?.(meta.id, excludingInvocationId, workBoundary))
      return { value: 'no', reason: 'automation_work_pending' };
    const native = this.deps.nativeActivity(meta.id);
    if (native !== 'idle') return { value: 'no', reason: 'native_work_active' };
    return { value: 'yes', reason: 'session_settled' };
  }
  async settled(
    rootId: SessionId,
    userId: string,
    excludingInvocationId?: string,
    scope: 'contained' | 'tree' = 'tree'
  ): Promise<ConditionObservation> {
    const group = await readSessionOperationTargets(
      this.deps.manager.repo,
      rootId,
      scope === 'contained' ? 'archive' : 'archive-tree'
    );
    for (const meta of group) {
      const result = await this.inspect(meta, userId, false, excludingInvocationId, 'settlement');
      if (result.value !== 'yes') return result;
    }
    return { value: 'yes', reason: 'group_settled' };
  }
  async settledForCompaction(
    rootId: SessionId,
    userId: string,
    excludingInvocationId: string
  ): Promise<ConditionObservation> {
    const group = await readSessionOperationTargets(this.deps.manager.repo, rootId, 'archive');
    for (const meta of group) {
      const result = await this.inspect(meta, userId, false, excludingInvocationId, 'compaction');
      if (result.value !== 'yes') return result;
    }
    return { value: 'yes', reason: 'group_settled' };
  }
  async settledForQueuedCompaction(
    rootId: SessionId,
    userId: string,
    excludingInvocationId: string,
    excludingTurnId: string
  ): Promise<ConditionObservation> {
    const group = await readSessionOperationTargets(this.deps.manager.repo, rootId, 'archive');
    for (const meta of group) {
      const rootInput = meta.id === rootId ? excludingTurnId : undefined;
      const result = await this.inspect(
        meta,
        userId,
        false,
        excludingInvocationId,
        'compaction',
        rootInput
      );
      if (result.value !== 'yes') return result;
    }
    return { value: 'yes', reason: 'group_settled' };
  }
  /**
   * Observe the actual newest assistant row without falling back past an
   * unavailable or unfinished latest row. The bounded scan is retriable when it
   * cannot establish a boundary.
   */
  async latestAssistantBoundary(
    sessionId: SessionId,
    assistantTurnId: string
  ): Promise<LatestAssistantBoundary> {
    const classify = (
      rows: readonly import('@lody/shared/session-data').SessionDirectoryRow[]
    ): LatestAssistantBoundary | undefined => {
      for (let index = rows.length - 1; index >= 0; index--) {
        const row = rows[index];
        if (!row?.scalars) return 'unavailable';
        if (row.scalars.role !== 'assistant') continue;
        if (!row.turnId) return 'unavailable';
        if (row.turnId !== assistantTurnId) return 'changed';
        return row.scalars.finished === true ? 'current' : 'unavailable';
      }
      return undefined;
    };
    try {
      const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(doc);
      const history = backend.history;
      if (history.readLatestDirectoryPage && history.readOlderDirectoryPage) {
        let page = await history.readLatestDirectoryPage(40);
        for (let pages = 0; pages < 4; pages++) {
          const observed = classify(page.rows);
          if (observed) return observed;
          if (pages === 3 || !page.hasMoreOlder || !page.cursor) return 'unavailable';
          page = await history.readOlderDirectoryPage(page.cursor, 40);
        }
        return 'unavailable';
      }
      const count = await backend.readHistoryCount();
      const rows = await backend.readHistoryDirectory(Math.max(0, count - 160), count);
      return classify(rows) ?? 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
  async archived(rootId: SessionId): Promise<boolean> {
    const targets = await readSessionOperationTargets(this.deps.manager.repo, rootId, 'archive');
    return targets.every((meta) => meta.isArchived);
  }
  hasArchiveWork(id: SessionId): boolean {
    const execution = this.deps.execution.getExecutionSnapshot(id);
    return Boolean(
      execution.hasActiveTurn ||
      execution.hasBlockingPendingCreate ||
      execution.hasRewriteBarrier ||
      execution.releaseBlocked ||
      this.deps.execution.hasBlockedAutomationExecution(id) ||
      this.deps.hasOtherWork(id) ||
      this.deps.nativeActivity(id) !== 'idle' ||
      this.pendingAutomationWork?.(id, undefined, 'settlement')
    );
  }

  /** Settle scan, barriers and mutation targets are one containment group. */
  async archive(
    rootId: SessionId,
    userId: string,
    guard: () => Promise<ConditionObservation>,
    excludingInvocationId?: string
  ): Promise<ConditionObservation> {
    const group = await readSessionOperationTargets(this.deps.manager.repo, rootId, 'archive');
    const result = await this.deps.execution.guardAutomationAction<ConditionObservation>(
      group.map((meta) => meta.id),
      userId,
      async () => {
        const releases: Array<() => void> = [];
        try {
          for (const meta of group) {
            const result = await this.inspect(meta, userId, false, excludingInvocationId);
            if (result.value !== 'yes') return result;
            const release = this.deps.execution.tryAcquireSessionRewriteBarrier(meta.id);
            if (!release) return { value: 'no', reason: 'session_admission_busy' };
            releases.push(release);
          }
          const guarded = await guard();
          if (guarded.value !== 'yes') return guarded;
          const current = await readSessionOperationTargets(
            this.deps.manager.repo,
            rootId,
            'archive'
          );
          if (
            current
              .map((meta) => meta.id)
              .sort()
              .join('\0') !==
            group
              .map((meta) => meta.id)
              .sort()
              .join('\0')
          )
            return { value: 'unknown', reason: 'group_membership_changed' };
          for (const meta of current) {
            const result = await this.inspect(meta, userId, true, excludingInvocationId);
            if (result.value !== 'yes') return result;
          }
          const targets = await readSessionOperationTargets(
            this.deps.manager.repo,
            rootId,
            'archive'
          );
          const protectedIds = new Set(current.map((meta) => meta.id));
          if (targets.some((meta) => !protectedIds.has(meta.id)))
            return { value: 'unknown', reason: 'group_membership_changed' };
          const archiveTarget = async (meta: SessionMeta) => {
            const fresh = await this.deps.manager.repo.getDocMeta(getSessionRoomId(meta.id));
            if (
              !fresh?.meta ||
              isLoroRepoDocDeleted(fresh) ||
              hasPendingUserTurnActivation(fresh.meta as SessionMeta)
            )
              return false;
            await this.deps.manager.repo.upsertDocMeta(
              getSessionRoomId(meta.id),
              buildSessionArchiveMetaPatch()
            );
            return true;
          };
          // Commit the root last: it must not attest completion of a partial group write.
          for (const meta of targets.slice(1)) {
            if (!(await archiveTarget(meta)))
              return { value: 'unknown', reason: 'session_changed' };
          }
          const finalTargets = await readSessionOperationTargets(
            this.deps.manager.repo,
            rootId,
            'archive'
          );
          if (
            finalTargets
              .map((meta) => meta.id)
              .sort()
              .join('\0') !==
            targets
              .map((meta) => meta.id)
              .sort()
              .join('\0')
          )
            return { value: 'unknown', reason: 'group_membership_changed' };
          if (!(await archiveTarget(targets[0])))
            return { value: 'unknown', reason: 'session_changed' };
          await this.deps.manager.repo.flush();
          return { value: 'yes', reason: 'session_archived' };
        } finally {
          for (const release of releases.reverse()) release();
        }
      }
    );
    if (result.value === 'yes') {
      void settleAfterArchive(this.deps.manager, group, this.deps.machineId, (id) =>
        this.hasArchiveWork(id)
      );
    }
    return result;
  }
}

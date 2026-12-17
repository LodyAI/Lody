import {
  formatBotWatchdogWakePrompt,
  isBotBackgroundContextSession,
  isBotSession,
  isSessionOwnedByBotWorkItems,
  normalizeBotWorkItemsMap,
  readSessionBotId,
  type BotWatchdogReason,
  type BotWatchdogWakePayload,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { Logger } from '@/utils/logger';

export const DEFAULT_WATCHDOG_SCAN_INTERVAL_MS = 30_000;
export const DEFAULT_WATCHDOG_RUNTIME_DEAD_GRACE_MS = 90_000;
export const DEFAULT_WATCHDOG_MACHINE_OFFLINE_GRACE_MS = 90_000;
export const DEFAULT_WATCHDOG_STALL_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_WATCHDOG_PERMISSION_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_WATCHDOG_WAKE_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_WATCHDOG_MAX_WAKES_PER_TURN = 2;

export type WatchdogMachinePresence = 'online' | 'offline' | 'unknown';

export type WatchdogChildTurnSnapshot = {
  readonly finished: boolean;
  readonly fingerprint: string;
  readonly awaitingPermission: boolean;
  readonly lastActivitySummary?: string;
};

export type BotChildWatchdogPorts = {
  readonly machineId: MachineId;
  readonly logger: Pick<Logger, 'debug' | 'warn'>;
  readonly now?: () => number;
  readonly listSessionMetas: () => Promise<readonly SessionMeta[]>;
  readonly readSessionMeta: (sessionId: SessionId) => Promise<SessionMeta | undefined>;
  readonly readBotWorkItems: (coordinatorSessionId: SessionId) => Promise<unknown>;
  readonly hasLocalActiveTurn: (sessionId: SessionId) => boolean;
  readonly readMachinePresence: (
    machineId: MachineId
  ) => Promise<WatchdogMachinePresence> | WatchdogMachinePresence;
  readonly isOwnerViewingSession: (sessionId: SessionId, userId: string) => boolean;
  readonly readChildTurnSnapshot: (
    sessionId: SessionId,
    userTurnId: string,
    meta: SessionMeta
  ) => Promise<WatchdogChildTurnSnapshot | undefined>;
  readonly dispatchWake: (args: {
    coordinator: SessionMeta;
    payload: BotWatchdogWakePayload;
    prompt: string;
  }) => Promise<void>;
};

export type BotChildWatchdogOptions = {
  readonly scanIntervalMs?: number;
  readonly runtimeDeadGraceMs?: number;
  readonly machineOfflineGraceMs?: number;
  readonly stallTimeoutMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly wakeCooldownMs?: number;
  readonly maxWakesPerTurn?: number;
};

type TrackedChildTurnState = {
  lastFingerprint: string;
  lastProgressAt: number;
  deadSince?: number;
  offlineSince?: number;
  firedReasons: Set<BotWatchdogReason>;
  wakeCount: number;
  lastWakeAt?: number;
};

function summarizeItemLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) return value.length;
  return Object.keys(value).length;
}

export type WatchdogAssistantTurnLike = {
  readonly finished?: boolean;
  readonly endedAt?: number;
  readonly items?: readonly unknown[];
  readonly fileDiff?: readonly unknown[];
};

export function buildChildTurnWatchdogSnapshot(
  assistantTurn: WatchdogAssistantTurnLike | undefined,
  meta: Pick<SessionMeta, 'lastMessageAt' | 'status'>
): WatchdogChildTurnSnapshot {
  if (!assistantTurn) {
    return {
      finished: false,
      fingerprint: `empty:${meta.lastMessageAt ?? 0}:${meta.status?.type ?? ''}`,
      awaitingPermission: false,
    };
  }
  const finished = assistantTurn.finished === true || typeof assistantTurn.endedAt === 'number';
  const items = assistantTurn.items ?? [];
  let awaitingPermission = false;
  let lastActivitySummary: string | undefined;
  const parts: string[] = [
    String(items.length),
    String(assistantTurn.fileDiff?.length ?? 0),
    String(meta.lastMessageAt ?? 0),
  ];

  const tailStart = Math.max(0, items.length - 6);
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type : 'unknown';

    if (type === 'tool_call') {
      const perm = item.permissionRequest as { outcome?: unknown } | undefined;
      if (perm && typeof perm === 'object' && !perm.outcome) {
        awaitingPermission = true;
      }
      if (i >= tailStart) {
        const status = typeof item.status === 'string' ? item.status : '';
        const title = typeof item.title === 'string' ? item.title : '';
        const contentLen = Array.isArray(item.content) ? item.content.length : 0;
        parts.push(
          `tc:${status}:${title.length}:${contentLen}:${summarizeItemLength(item.rawOutput)}:${perm?.outcome ? 1 : perm ? 2 : 0}`
        );
      }
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const status = typeof item.status === 'string' ? item.status : '';
      if (title) {
        lastActivitySummary = status ? `tool ${title} (${status})` : `tool ${title}`;
      }
    } else if (type === 'text' || type === 'thought') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (i >= tailStart) {
        parts.push(`${type}:${text.length}`);
      }
      if (type === 'text' && text.trim()) {
        lastActivitySummary = text.trim().slice(-160);
      }
    } else if (i >= tailStart) {
      parts.push(type);
    }
  }

  return {
    finished,
    fingerprint: parts.join('|'),
    awaitingPermission,
    ...(lastActivitySummary ? { lastActivitySummary } : {}),
  };
}

export class BotChildWatchdog {
  private readonly now: () => number;
  private readonly scanIntervalMs: number;
  private readonly runtimeDeadGraceMs: number;
  private readonly machineOfflineGraceMs: number;
  private readonly stallTimeoutMs: number;
  private readonly permissionTimeoutMs: number;
  private readonly wakeCooldownMs: number;
  private readonly maxWakesPerTurn: number;

  private readonly tracked = new Map<string, TrackedChildTurnState>();
  private running = false;
  private stopped = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightScan: Promise<void> | null = null;

  constructor(
    private readonly ports: BotChildWatchdogPorts,
    options: BotChildWatchdogOptions = {}
  ) {
    this.now = ports.now ?? (() => Date.now());
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_WATCHDOG_SCAN_INTERVAL_MS;
    this.runtimeDeadGraceMs = options.runtimeDeadGraceMs ?? DEFAULT_WATCHDOG_RUNTIME_DEAD_GRACE_MS;
    this.machineOfflineGraceMs =
      options.machineOfflineGraceMs ?? DEFAULT_WATCHDOG_MACHINE_OFFLINE_GRACE_MS;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_WATCHDOG_STALL_TIMEOUT_MS;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_WATCHDOG_PERMISSION_TIMEOUT_MS;
    this.wakeCooldownMs = options.wakeCooldownMs ?? DEFAULT_WATCHDOG_WAKE_COOLDOWN_MS;
    this.maxWakesPerTurn = options.maxWakesPerTurn ?? DEFAULT_WATCHDOG_MAX_WAKES_PER_TURN;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.generation += 1;
    this.scheduleNextScan();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    this.generation += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.inFlightScan;
    if (pending) {
      await pending.catch(() => undefined);
    }
    if (!this.running) {
      this.tracked.clear();
    }
  }

  private scheduleNextScan(): void {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      void this.scanOnce()
        .catch((error) => {
          reportIfWasmFault(error);
          this.ports.logger.warn('[watchdog] Coordinator child liveness scan failed', error);
        })
        .finally(() => {
          this.scheduleNextScan();
        });
    }, this.scanIntervalMs);
    this.timer.unref?.();
  }

  scanOnce(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlightScan) return this.inFlightScan;
    const scanGeneration = this.generation;
    const startedWhileRunning = this.running;
    const isCancelled = () =>
      this.stopped || this.generation !== scanGeneration || (startedWhileRunning && !this.running);
    const run = this.runScanOnce(isCancelled).finally(() => {
      if (this.inFlightScan === run) this.inFlightScan = null;
    });
    this.inFlightScan = run;
    return run;
  }

  private async runScanOnce(isCancelled: () => boolean): Promise<void> {
    if (isCancelled()) return;
    const allMetas = await this.ports.listSessionMetas();
    if (isCancelled()) return;
    const coordinators = allMetas.filter(
      (meta) =>
        isBotSession(meta) &&
        !isBotBackgroundContextSession(meta) &&
        !meta.isArchived &&
        !meta.collaborationStopped &&
        meta.machineId === this.ports.machineId &&
        Boolean(meta.userId)
    );
    if (coordinators.length === 0) {
      this.tracked.clear();
      return;
    }

    const activeKeys = new Set<string>();
    for (const coordinator of coordinators) {
      if (isCancelled()) return;
      let rawWorkItems: unknown;
      try {
        rawWorkItems = await this.ports.readBotWorkItems(coordinator.id);
      } catch (error) {
        reportIfWasmFault(error);
        const prefix = `${coordinator.id}\0`;
        for (const trackedKey of this.tracked.keys()) {
          if (trackedKey.startsWith(prefix)) {
            activeKeys.add(trackedKey);
          }
        }
        this.ports.logger.warn(
          `[watchdog] Failed to read work items for coordinator ${coordinator.id}`,
          error
        );
        continue;
      }
      if (isCancelled()) return;
      const workItems = normalizeBotWorkItemsMap(rawWorkItems);
      const coordinatorBotId = readSessionBotId(coordinator);
      const activeChildren = allMetas.filter(
        (child) =>
          child.userId === coordinator.userId &&
          !child.isArchived &&
          Boolean(child.processingUserMsgId) &&
          isSessionOwnedByBotWorkItems(child, coordinator.id, workItems, coordinatorBotId)
      );

      for (const child of activeChildren) {
        if (isCancelled()) return;
        const userTurnId = child.processingUserMsgId?.trim();
        if (!userTurnId) continue;
        const key = `${coordinator.id}\0${child.id}\0${userTurnId}`;
        activeKeys.add(key);
        try {
          await this.evaluateChildTurn(coordinator, child, userTurnId, key, isCancelled);
        } catch (error) {
          reportIfWasmFault(error);
          this.ports.logger.warn(
            `[watchdog] Failed to evaluate child ${child.id} for coordinator ${coordinator.id}`,
            error
          );
        }
      }
    }

    if (isCancelled()) return;
    for (const key of this.tracked.keys()) {
      if (!activeKeys.has(key)) {
        this.tracked.delete(key);
      }
    }
  }

  private async evaluateChildTurn(
    coordinator: SessionMeta,
    child: SessionMeta,
    userTurnId: string,
    key: string,
    isCancelled: () => boolean
  ): Promise<void> {
    if (isCancelled()) return;
    const now = this.now();
    let state = this.tracked.get(key);
    if (!state) {
      state = {
        lastFingerprint: '',
        lastProgressAt: now,
        firedReasons: new Set(),
        wakeCount: 0,
      };
      this.tracked.set(key, state);
    }

    if (state.wakeCount >= this.maxWakesPerTurn) return;
    if (state.lastWakeAt !== undefined && now - state.lastWakeAt < this.wakeCooldownMs) {
      return;
    }

    let triggeredReason: BotWatchdogReason | null = null;
    let silentMs = 0;
    let lastActivitySummary: string | undefined;

    const isLocalChild = child.machineId === this.ports.machineId;
    if (isLocalChild) {
      if (!this.ports.hasLocalActiveTurn(child.id)) {
        state.deadSince ??= now;
        const deadDuration = now - state.deadSince;
        if (deadDuration >= this.runtimeDeadGraceMs && !state.firedReasons.has('runtime_dead')) {
          triggeredReason = 'runtime_dead';
          silentMs = deadDuration;
        }
      } else {
        if (state.deadSince !== undefined) {
          state.deadSince = undefined;
          state.lastProgressAt = now;
        }
      }
    } else if (child.machineId) {
      const presence = await this.ports.readMachinePresence(child.machineId);
      if (isCancelled()) return;
      if (presence === 'offline') {
        state.offlineSince ??= now;
        const offlineDuration = now - state.offlineSince;
        if (
          offlineDuration >= this.machineOfflineGraceMs &&
          !state.firedReasons.has('machine_offline')
        ) {
          triggeredReason = 'machine_offline';
          silentMs = offlineDuration;
        }
      } else if (state.offlineSince !== undefined) {
        state.offlineSince = undefined;
        state.lastProgressAt = now;
      }
    }

    const livenessDown = state.deadSince !== undefined || state.offlineSince !== undefined;
    const snapshot = await this.ports.readChildTurnSnapshot(child.id, userTurnId, child);
    if (isCancelled()) return;
    if (snapshot?.finished) {
      this.tracked.delete(key);
      return;
    }
    if (snapshot) {
      lastActivitySummary = snapshot.lastActivitySummary;
      if (state.lastFingerprint === '') {
        state.lastFingerprint = snapshot.fingerprint;
        state.lastProgressAt = now;
      } else if (snapshot.fingerprint !== state.lastFingerprint) {
        state.lastFingerprint = snapshot.fingerprint;
        state.lastProgressAt = now;
      } else if (!triggeredReason && !livenessDown) {
        const elapsed = now - state.lastProgressAt;
        if (snapshot.awaitingPermission) {
          const ownerViewing = Boolean(
            coordinator.userId && this.ports.isOwnerViewingSession(child.id, coordinator.userId)
          );
          if (
            !ownerViewing &&
            elapsed >= this.permissionTimeoutMs &&
            !state.firedReasons.has('permission_timeout')
          ) {
            triggeredReason = 'permission_timeout';
            silentMs = elapsed;
          }
        } else if (elapsed >= this.stallTimeoutMs && !state.firedReasons.has('stalled')) {
          triggeredReason = 'stalled';
          silentMs = elapsed;
        }
      }
    }

    if (!triggeredReason) return;

    if (isCancelled()) return;
    const latestChildMeta = await this.ports.readSessionMeta(child.id);
    if (isCancelled()) return;
    if (
      !latestChildMeta ||
      latestChildMeta.isArchived ||
      latestChildMeta.processingUserMsgId !== userTurnId
    ) {
      this.tracked.delete(key);
      return;
    }

    const payload: BotWatchdogWakePayload = {
      childSessionId: child.id,
      ...(latestChildMeta.title?.trim() ? { childTitle: latestChildMeta.title.trim() } : {}),
      userTurnId,
      reason: triggeredReason,
      silentMs,
      ...(latestChildMeta.machineId ? { machineId: latestChildMeta.machineId } : {}),
      ...(lastActivitySummary ? { lastActivitySummary } : {}),
    };
    const prompt = formatBotWatchdogWakePrompt(payload);

    if (isCancelled()) return;
    await this.ports.dispatchWake({ coordinator, payload, prompt });
    state.firedReasons.add(triggeredReason);
    state.wakeCount += 1;
    state.lastWakeAt = now;
    this.ports.logger.debug(
      `[watchdog] Woke coordinator ${coordinator.id} for child ${child.id} (${triggeredReason}, silent=${Math.round(silentMs / 1000)}s)`
    );
  }
}

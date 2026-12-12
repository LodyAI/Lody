import type { MachineId, SessionId } from './ids';

export type CoordinatorWatchdogReason =
  | 'runtime_dead'
  | 'machine_offline'
  | 'stalled'
  | 'permission_timeout';

export type CoordinatorWatchdogWakePayload = {
  readonly childSessionId: SessionId;
  readonly childTitle?: string;
  readonly userTurnId: string;
  readonly reason: CoordinatorWatchdogReason;
  readonly silentMs: number;
  readonly machineId?: MachineId;
  readonly lastActivitySummary?: string;
};

export type ParsedCoordinatorWatchdogWake = {
  readonly childSessionId: SessionId;
  readonly childTitle?: string;
  readonly userTurnId: string;
  readonly reason: CoordinatorWatchdogReason;
  readonly silentMinutes: number;
  readonly machineId?: MachineId;
};

const WATCHDOG_WAKE_OPEN = '<coordinator_watchdog_wake>';
const WATCHDOG_WAKE_CLOSE = '</coordinator_watchdog_wake>';

const VALID_REASONS = new Set<string>([
  'runtime_dead',
  'machine_offline',
  'stalled',
  'permission_timeout',
]);

const sanitizeSingleLine = (value: string | undefined, maxLen: number): string | undefined => {
  const collapsed = value?.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
};

export function formatCoordinatorWatchdogWakePrompt(
  payload: CoordinatorWatchdogWakePayload
): string {
  const silentMinutes = Math.max(1, Math.round(payload.silentMs / 60_000));
  const title = sanitizeSingleLine(payload.childTitle, 160);
  const summary = sanitizeSingleLine(payload.lastActivitySummary, 240);

  const lines = [
    WATCHDOG_WAKE_OPEN,
    `child_session_id: ${payload.childSessionId}`,
    ...(title ? [`child_title: ${title}`] : []),
    `user_turn_id: ${payload.userTurnId}`,
    `reason: ${payload.reason}`,
    `silent_minutes: ${silentMinutes}`,
    ...(payload.machineId ? [`machine_id: ${payload.machineId}`] : []),
    ...(summary ? [`last_activity: ${summary}`] : []),
    WATCHDOG_WAKE_CLOSE,
  ];
  return lines.join('\n');
}

export function parseCoordinatorWatchdogWakePrompt(
  text: string
): ParsedCoordinatorWatchdogWake | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(WATCHDOG_WAKE_OPEN)) return null;
  const closeIndex = trimmed.indexOf(WATCHDOG_WAKE_CLOSE);
  if (closeIndex < 0) return null;

  const body = trimmed.slice(WATCHDOG_WAKE_OPEN.length, closeIndex);
  const fields = new Map<string, string>();
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf(':');
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (key && val) fields.set(key, val);
  }

  const childSessionId = fields.get('child_session_id') as SessionId | undefined;
  const userTurnId = fields.get('user_turn_id');
  const reason = fields.get('reason');
  if (!childSessionId || !userTurnId || !reason || !VALID_REASONS.has(reason)) {
    return null;
  }

  const rawMinutes = Number(fields.get('silent_minutes') ?? '0');
  const silentMinutes = Number.isFinite(rawMinutes) && rawMinutes >= 0 ? rawMinutes : 0;
  const childTitle = fields.get('child_title');
  const machineId = fields.get('machine_id') as MachineId | undefined;

  return {
    childSessionId,
    ...(childTitle ? { childTitle } : {}),
    userTurnId,
    reason: reason as CoordinatorWatchdogReason,
    silentMinutes,
    ...(machineId ? { machineId } : {}),
  };
}

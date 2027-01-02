import { parseKvTagHeader, sanitizeEnvelopeHeaderLine } from './bot-envelope';
import { isBotBackgroundContextSession, isBotSession } from './bot-session';
import type { MachineId, SessionId } from './ids';
import type { SessionMeta } from './schema';

export type BotWatchdogReason =
  | 'runtime_dead'
  | 'machine_offline'
  | 'stalled'
  | 'permission_timeout';

export type BotWatchdogWakePayload = {
  readonly childSessionId: SessionId;
  readonly childTitle?: string;
  readonly userTurnId: string;
  readonly reason: BotWatchdogReason;
  readonly silentMs: number;
  readonly machineId?: MachineId;
  readonly lastActivitySummary?: string;
  readonly consecutiveFailures?: number;
  readonly circuitBreakerTripped?: boolean;
};

type ParsedBotWatchdogWake = {
  readonly childSessionId: SessionId;
  readonly childTitle?: string;
  readonly userTurnId: string;
  readonly reason: BotWatchdogReason;
  readonly silentMinutes: number;
  readonly machineId?: MachineId;
};

const WATCHDOG_WAKE_OPEN = '<bot_watchdog_wake>';
const WATCHDOG_WAKE_CLOSE = '</bot_watchdog_wake>';
const WATCHDOG_TURN_PREFIX = 'watchdog:';

export function botWatchdogTurnId({
  childSessionId,
  userTurnId,
  reason,
}: BotWatchdogWakePayload): string {
  return `${WATCHDOG_TURN_PREFIX}${childSessionId}:${userTurnId}:${reason}`;
}

/** Queue promotion preserves the operation ID as the input ID. A copied prompt is not a receipt. */
export function isBotWatchdogTurn(
  meta: Pick<SessionMeta, 'bot' | 'queuePromotionLedger'> | undefined,
  turnId: string
): boolean {
  return (
    turnId.startsWith(WATCHDOG_TURN_PREFIX) &&
    meta?.queuePromotionLedger?.[turnId]?.userTurnId === turnId &&
    isBotSession(meta) &&
    !isBotBackgroundContextSession(meta)
  );
}

const VALID_REASONS = new Set<string>([
  'runtime_dead',
  'machine_offline',
  'stalled',
  'permission_timeout',
]);

export function formatBotWatchdogWakePrompt(payload: BotWatchdogWakePayload): string {
  const silentMinutes = Math.max(1, Math.round(payload.silentMs / 60_000));
  const title = sanitizeEnvelopeHeaderLine(payload.childTitle, 160);
  const summary = sanitizeEnvelopeHeaderLine(payload.lastActivitySummary, 240);

  const lines = [
    WATCHDOG_WAKE_OPEN,
    `child_session_id: ${payload.childSessionId}`,
    ...(title ? [`child_title: ${title}`] : []),
    `user_turn_id: ${payload.userTurnId}`,
    `reason: ${payload.reason}`,
    `silent_minutes: ${silentMinutes}`,
    ...(payload.machineId ? [`machine_id: ${payload.machineId}`] : []),
    ...(summary ? [`last_activity: ${summary}`] : []),
    ...(payload.consecutiveFailures !== undefined && payload.consecutiveFailures > 0
      ? [`consecutive_failures: ${payload.consecutiveFailures}`]
      : []),
    ...(payload.circuitBreakerTripped ? ['circuit_breaker: tripped'] : []),
    WATCHDOG_WAKE_CLOSE,
  ];
  return lines.join('\n');
}

export function parseBotWatchdogWakePrompt(text: string): ParsedBotWatchdogWake | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(WATCHDOG_WAKE_OPEN)) return null;
  const closeIndex = trimmed.indexOf(WATCHDOG_WAKE_CLOSE);
  if (closeIndex < 0) return null;

  const body = trimmed.slice(WATCHDOG_WAKE_OPEN.length, closeIndex);
  const fields = parseKvTagHeader(body);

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
    reason: reason as BotWatchdogReason,
    silentMinutes,
    ...(machineId ? { machineId } : {}),
  };
}

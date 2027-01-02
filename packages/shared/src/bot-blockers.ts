import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_BLOCKER_VERSION = 1 as const;
export const BOT_BLOCKER_RETENTION_LIMIT = 200;

export const BOT_BLOCKER_CATEGORIES = [
  'session_environment',
  'organization_environment',
  'agent_runtime',
] as const;
export type BotBlockerCategory = (typeof BOT_BLOCKER_CATEGORIES)[number];

export const BOT_BLOCKER_IMPACTS = [
  'friction',
  'soft_blocked',
  'hard_blocked',
  'confusion',
] as const;
export type BotBlockerImpact = (typeof BOT_BLOCKER_IMPACTS)[number];

export const BOT_BLOCKER_SEVERITIES = ['low', 'medium', 'high'] as const;
export type BotBlockerSeverity = (typeof BOT_BLOCKER_SEVERITIES)[number];

export const BOT_BLOCKER_VM_FAILURE_TAG = 'vm-failure';

const BLOCKER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface BotBlockerDoc {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly sourceSessionId: SessionId;
  readonly headline: string;
  readonly category: BotBlockerCategory;
  readonly impact: BotBlockerImpact;
  readonly severity: BotBlockerSeverity;
  readonly details?: string;
  readonly recommendedAction?: string;
  readonly tags: readonly string[];
  readonly notifyUser: boolean;
  readonly vmFailure: boolean;
  readonly createdAt: number;
}

export const normalizeBotBlockerId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return BLOCKER_ID_RE.test(trimmed) ? trimmed : undefined;
};

export const normalizeBotBlockerCategory = (raw: unknown): BotBlockerCategory | undefined => {
  if (raw === 'session_environment' || raw === 'organization_environment') return raw;
  if (raw === 'agent_runtime' || raw === 'devin_runtime') return 'agent_runtime';
  return undefined;
};

export const normalizeBotBlockerTags = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase().slice(0, 64);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 16) break;
  }
  return out;
};

export const shouldNotifyUserForBlocker = (
  category: BotBlockerCategory,
  impact: BotBlockerImpact
): boolean =>
  impact === 'hard_blocked' || (impact === 'soft_blocked' && category === 'session_environment');

export const normalizeBotBlockerDoc = (
  raw: unknown,
  fallbackId?: string
): BotBlockerDoc | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== undefined && raw.v !== BOT_BLOCKER_VERSION) return undefined;
  const id = normalizeBotBlockerId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200) as BotId | undefined;
  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200) as SessionId | undefined;
  const headline = normalizeBoundedText(raw.headline, 240)
    ?.replace(/[\r\n]+/g, ' ')
    .trim();
  const category = normalizeBotBlockerCategory(raw.category);
  const impact: BotBlockerImpact =
    raw.impact === 'friction' ||
    raw.impact === 'soft_blocked' ||
    raw.impact === 'hard_blocked' ||
    raw.impact === 'confusion'
      ? raw.impact
      : 'soft_blocked';
  const severity: BotBlockerSeverity =
    raw.severity === 'low' || raw.severity === 'medium' || raw.severity === 'high'
      ? raw.severity
      : 'medium';
  if (!id || !botId || !sourceSessionId || !headline || !category) return undefined;

  const details = normalizeBoundedText(raw.details, 4000);
  const recommendedAction = normalizeBoundedText(raw.recommendedAction, 600);
  const tags = normalizeBotBlockerTags(raw.tags);
  const notifyUser =
    typeof raw.notifyUser === 'boolean'
      ? raw.notifyUser
      : shouldNotifyUserForBlocker(category, impact);
  const vmFailure =
    typeof raw.vmFailure === 'boolean'
      ? raw.vmFailure
      : tags.includes(BOT_BLOCKER_VM_FAILURE_TAG) || tags.includes('runtime-failure');
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);

  return {
    v: BOT_BLOCKER_VERSION,
    id,
    botId,
    sourceSessionId,
    headline,
    category,
    impact,
    severity,
    ...(details ? { details } : {}),
    ...(recommendedAction ? { recommendedAction } : {}),
    tags,
    notifyUser,
    vmFailure,
    createdAt,
  };
};

/** Selects oldest blocker IDs beyond `BOT_BLOCKER_RETENTION_LIMIT` for pruning. */
export const selectPrunableBotBlockerIds = (
  blockers: Readonly<Record<string, BotBlockerDoc>>,
  limit = BOT_BLOCKER_RETENTION_LIMIT
): string[] => {
  const entries = Object.values(blockers);
  if (entries.length <= limit) return [];
  entries.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  return entries.slice(limit).map((item) => item.id);
};

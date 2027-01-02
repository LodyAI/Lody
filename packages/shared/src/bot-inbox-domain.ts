import type { BotInboxCardDoc, BotInboxCardKind } from './bot-inbox';

export const BOT_INBOX_DOMAIN_REF_PREFIXES = {
  permission: 'interaction:',
  secret: 'secret:',
  collab: 'collab_request:',
  pr: 'pr:',
} as const;

export type BotInboxDomainKind = keyof typeof BOT_INBOX_DOMAIN_REF_PREFIXES;

export const isAgentManageableInboxKind = (kind: BotInboxCardKind): boolean =>
  kind !== 'permission' && kind !== 'secret' && kind !== 'pr_gate' && kind !== 'question';

export const parseBotInboxDomainRef = (
  subjectRef: string | null | undefined
): { readonly kind: BotInboxDomainKind; readonly id: string } | null => {
  if (!subjectRef) return null;
  for (const [kind, prefix] of Object.entries(BOT_INBOX_DOMAIN_REF_PREFIXES) as Array<
    [BotInboxDomainKind, string]
  >) {
    if (subjectRef.startsWith(prefix)) {
      const id = subjectRef.slice(prefix.length).trim();
      return id ? { kind, id } : null;
    }
  }
  return null;
};

export const isGenericInboxSettleAllowed = (
  card: Pick<BotInboxCardDoc, 'kind' | 'subjectRef'>
): boolean => {
  if (!isAgentManageableInboxKind(card.kind)) return false;
  return parseBotInboxDomainRef(card.subjectRef) === null;
};

/**
 * PR merge gates (`kind: 'pr_gate'`) and auto-synced PR review cards (`subject.kind === 'pr'`)
 * support human defer (`snooze`/`unsnooze`), declining (`dismiss`), and executing a
 * head-pinned merge (`approve_merge`), while rejecting generic text `resolve`.
 */
export const isPrGateHumanActionAllowed = (
  card: Pick<BotInboxCardDoc, 'kind' | 'subject' | 'subjectRef'>,
  actionKind:
    | 'resolve'
    | 'dismiss'
    | 'snooze'
    | 'unsnooze'
    | 'approve_merge'
    | 'submit_secret'
    | 'decline_secret'
): boolean =>
  (card.kind === 'pr_gate' ||
    (card.subject?.kind === 'pr' && parseBotInboxDomainRef(card.subjectRef)?.kind === 'pr')) &&
  (actionKind === 'approve_merge' ||
    actionKind === 'dismiss' ||
    actionKind === 'snooze' ||
    actionKind === 'unsnooze');

/**
 * Secret request cards (`kind: 'secret'`) accept secure secret submission or
 * decline, plus defer (`snooze`/`unsnooze`), while rejecting generic text
 * `resolve` so secret values never land in CRDT resolution notes.
 */
export const isSecretHumanActionAllowed = (
  card: Pick<BotInboxCardDoc, 'kind' | 'subjectRef'>,
  actionKind:
    | 'resolve'
    | 'dismiss'
    | 'snooze'
    | 'unsnooze'
    | 'approve_merge'
    | 'submit_secret'
    | 'decline_secret'
): boolean =>
  card.kind === 'secret' &&
  parseSecretSubjectRef(card.subjectRef) !== null &&
  (actionKind === 'submit_secret' ||
    actionKind === 'decline_secret' ||
    actionKind === 'dismiss' ||
    actionKind === 'snooze' ||
    actionKind === 'unsnooze');

export const buildSecretSubjectRef = (botId: string, variable: string): string =>
  `secret:${botId}:${variable}`;

export const parseSecretSubjectRef = (
  subjectRef: string | null | undefined
): { readonly botId: string; readonly variable: string } | null => {
  const parsed = parseBotInboxDomainRef(subjectRef);
  if (!parsed || parsed.kind !== 'secret') return null;
  const separator = parsed.id.lastIndexOf(':');
  if (separator <= 0) return null;
  const botId = parsed.id.slice(0, separator).trim();
  const variable = parsed.id.slice(separator + 1).trim();
  if (!botId || !variable || !/^[A-Z][A-Z0-9_]{1,63}$/.test(variable)) return null;
  return { botId, variable };
};

export const buildPermissionSubjectRef = (sessionId: string, interactionId: string): string =>
  `interaction:${sessionId}:${interactionId}`;

export const parsePermissionSubjectRef = (
  subjectRef: string | null | undefined
): { readonly sessionId: string; readonly interactionId: string } | null => {
  const parsed = parseBotInboxDomainRef(subjectRef);
  if (!parsed || parsed.kind !== 'permission') return null;
  const separator = parsed.id.lastIndexOf(':');
  if (separator <= 0) return null;
  return {
    sessionId: parsed.id.slice(0, separator),
    interactionId: parsed.id.slice(separator + 1),
  };
};

export const buildPrSubjectRef = (sessionId: string, prUrl: string): string =>
  `pr:${sessionId}:${prUrl}`;

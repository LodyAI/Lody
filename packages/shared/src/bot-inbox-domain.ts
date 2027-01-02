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
 * PR merge gates (`kind: 'pr_gate'`) support human defer (`snooze`/`unsnooze`),
 * declining the merge proposal (`dismiss`), and executing a head-pinned merge
 * (`approve_merge`), while still rejecting generic text `resolve`.
 */
export const isPrGateHumanActionAllowed = (
  card: Pick<BotInboxCardDoc, 'kind'>,
  actionKind: 'resolve' | 'dismiss' | 'snooze' | 'unsnooze' | 'approve_merge'
): boolean =>
  card.kind === 'pr_gate' &&
  (actionKind === 'approve_merge' ||
    actionKind === 'dismiss' ||
    actionKind === 'snooze' ||
    actionKind === 'unsnooze');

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

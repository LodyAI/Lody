import {
  bindAgentRoleTarget,
  canManageAgentRole,
  canReadAgentRole,
  getAgentRoleMentionSlug,
  getAgentRoleTargetMentionSlug,
  getAgentRoleTargets,
  isMultiTargetAgentRole,
  normalizeAgentRoleMentionSlug,
  parseAgentRoleMentionValue,
  sanitizeMessageTextSpans,
  type AgentConfigMeta,
  type AgentRole,
  type LocalProjectMeta,
  type MachineId,
  type MachineMeta,
  type MessageTextSpan,
  type SessionId,
  type SessionMeta,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { resolveSessionLinkId } from '@lody/shared/session-link';
import type { SessionHistoryReader, SessionTurn } from '@lody/shared/session-data';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { LodyOperationStoreError } from '@/orchestration/operation-store';
import { createSessionBackend } from '@/session/session-backend';

const normalizeCliValue = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export const SHORT_ENTITY_ID_LENGTH = 8;
const FULL_UUID_LENGTH = 36;
const MIN_PREFIX_LENGTH = 4;
const MAX_HINT_CANDIDATES = 5;
const MAX_RECENT_MENTION_USER_TURNS = 25;
const RECENT_MENTION_SCAN_WINDOW = 80;

export type SelectorHintCandidate = {
  id: string;
  shortId?: string;
  name?: string;
  slug?: string;
  alias?: string;
  title?: string;
  machineId?: string;
  machineName?: string;
  rootPath?: string;
};

export const shortEntityId = (id: string): string =>
  id.length > 12 ? id.slice(0, SHORT_ENTITY_ID_LENGTH) : id;

const withShortId = <T extends SelectorHintCandidate>(candidate: T): T => {
  const shortId = shortEntityId(candidate.id);
  return shortId !== candidate.id ? { ...candidate, shortId } : candidate;
};

const stripLeadingAt = (value: string): string => value.trim().replace(/^@+/u, '');

const looksHexIdentifier = (value: string): boolean => /^[0-9a-f-]{8,}$/iu.test(value);

const normalizeHexComparison = (value: string): string => value.replace(/-/gu, '').toLowerCase();

export function damerauLevenshteinWithin(
  left: string,
  right: string,
  maxDistance: number
): number | undefined {
  if (left === right) return 0;
  const n = left.length;
  const m = right.length;
  if (Math.abs(n - m) > maxDistance) return undefined;
  if (n === 0) return m <= maxDistance ? m : undefined;
  if (m === 0) return n <= maxDistance ? n : undefined;

  let prevPrev = new Array<number>(m + 1).fill(0);
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  let curr = new Array<number>(m + 1).fill(0);

  for (let i = 1; i <= n; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    const leftChar = left.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const rightChar = right.charCodeAt(j - 1);
      const cost = leftChar === rightChar ? 0 : 1;
      let best = Math.min((prev[j] ?? i) + 1, (curr[j - 1] ?? j) + 1, (prev[j - 1] ?? 0) + cost);
      if (
        i > 1 &&
        j > 1 &&
        leftChar === right.charCodeAt(j - 2) &&
        left.charCodeAt(i - 2) === rightChar
      ) {
        best = Math.min(best, (prevPrev[j - 2] ?? 0) + 1);
      }
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDistance) return undefined;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  const distance = prev[m] ?? maxDistance + 1;
  return distance <= maxDistance ? distance : undefined;
}

const scoreCandidateSimilarity = (
  query: string,
  candidate: SelectorHintCandidate
): number | undefined => {
  const trimmed = stripLeadingAt(query);
  if (!trimmed) return undefined;
  const lowerQuery = trimmed.toLowerCase();
  const slugQuery = normalizeAgentRoleMentionSlug(trimmed).toLowerCase();

  let bestScore: number | undefined;
  const record = (score: number) => {
    if (bestScore === undefined || score < bestScore) bestScore = score;
  };

  const textFields = [
    candidate.id,
    shortEntityId(candidate.id),
    candidate.slug ? stripLeadingAt(candidate.slug) : undefined,
    candidate.alias,
    candidate.name,
    candidate.title,
  ].filter((field): field is string => typeof field === 'string' && field.length > 0);

  for (const field of textFields) {
    const lowerField = field.toLowerCase();
    if (
      lowerField === lowerQuery ||
      (slugQuery && normalizeAgentRoleMentionSlug(field).toLowerCase() === slugQuery)
    ) {
      record(0);
      continue;
    }
    if (
      lowerField.startsWith(lowerQuery) ||
      (lowerQuery.length >= MIN_PREFIX_LENGTH && lowerQuery.startsWith(lowerField))
    ) {
      record(0.5);
      continue;
    }
    if (lowerQuery.length >= 3 && lowerField.includes(lowerQuery)) {
      record(1.5);
    }
    const maxDist = Math.min(
      4,
      Math.max(2, Math.floor(Math.min(lowerQuery.length, lowerField.length) * 0.25))
    );
    const editDist = damerauLevenshteinWithin(lowerQuery, lowerField, maxDist);
    if (editDist !== undefined) {
      record(1 + editDist);
    }
  }

  if (looksHexIdentifier(trimmed) && looksHexIdentifier(candidate.id)) {
    const cleanQuery = normalizeHexComparison(trimmed);
    const cleanTarget = normalizeHexComparison(candidate.id);
    if (cleanTarget.startsWith(cleanQuery) && cleanQuery.length >= MIN_PREFIX_LENGTH) {
      record(0.25);
    } else {
      const targetSlice =
        cleanQuery.length < cleanTarget.length && cleanQuery.length >= 6
          ? cleanTarget.slice(0, cleanQuery.length)
          : cleanTarget;
      const maxHexDist = Math.min(4, Math.max(2, Math.floor(cleanQuery.length * 0.15)));
      const hexDist = damerauLevenshteinWithin(cleanQuery, targetSlice, maxHexDist);
      if (hexDist !== undefined) {
        record(0.5 + hexDist);
      }
    }
  }

  return bestScore;
};

export function selectHintCandidates<T extends SelectorHintCandidate>(
  query: string,
  candidates: readonly T[],
  options?: { includeSmallCatalogFallback?: boolean }
): T[] {
  if (candidates.length === 0) return [];
  const scored = candidates
    .map((candidate) => ({
      candidate: withShortId(candidate),
      score: scoreCandidateSimilarity(query, candidate),
    }))
    .filter((entry): entry is { candidate: T; score: number } => entry.score !== undefined)
    .sort(
      (left, right) =>
        left.score - right.score || left.candidate.id.localeCompare(right.candidate.id)
    );

  if (scored.length > 0) {
    return scored.slice(0, MAX_HINT_CANDIDATES).map((entry) => entry.candidate);
  }
  if (options?.includeSmallCatalogFallback !== false && candidates.length <= MAX_HINT_CANDIDATES) {
    return candidates.map((candidate) => withShortId(candidate));
  }
  return [];
}

export function formatDidYouMeanSuffix<T extends SelectorHintCandidate>(
  query: string,
  candidates: readonly T[],
  options?: { includeSmallCatalogFallback?: boolean }
): string {
  const hints = selectHintCandidates(query, candidates, options);
  if (hints.length === 0) return '';
  return ` Did you mean: ${JSON.stringify(hints)}`;
}

const unescapeMarkdownLinkLabel = (label: string): string =>
  label
    .replace(/\\([[\]\\])/gu, '$1')
    .replace(/^@+/u, '')
    .trim();

const extractInlineExpandedTitle = (
  kind: MessageTextSpan['kind'],
  slice: string
): string | undefined => {
  if (kind === 'session') {
    const match = /^\[((?:\\.|[^[\]])+)\]\([^()]+\)$/u.exec(slice.trim());
    return match?.[1] ? unescapeMarkdownLinkLabel(match[1]) : undefined;
  }
  if (kind === 'agent_role') {
    const match = /^\[Agent Role:\s*(.+?)\s*\(agentRoleId:/u.exec(slice.trim());
    return match?.[1]?.trim();
  }
  return undefined;
};

export type TurnMentionRecord = {
  turnId: string;
  isDrivingTurn: boolean;
  kind: 'session' | 'agent_role';
  label: string;
  inlineTitle?: string;
  target: string;
};

export function collectTurnMentionRecords(
  turns: readonly Pick<SessionTurn, 'id' | 'role' | 'items'>[],
  drivingTurnId?: string
): TurnMentionRecord[] {
  const driving: TurnMentionRecord[] = [];
  const recent: TurnMentionRecord[] = [];
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    if (!turn || turn.role !== 'user' || !Array.isArray(turn.items)) continue;
    const isDrivingTurn = drivingTurnId !== undefined && turn.id === drivingTurnId;
    const bucket = isDrivingTurn ? driving : recent;
    for (const item of turn.items) {
      if (
        typeof item !== 'object' ||
        item === null ||
        !('type' in item) ||
        item.type !== 'text' ||
        typeof (item as { text?: unknown }).text !== 'string'
      ) {
        continue;
      }
      const text = (item as { text: string }).text;
      const spans = sanitizeMessageTextSpans(text, (item as { spans?: unknown }).spans);
      if (!spans) continue;
      for (const span of spans) {
        if ((span.kind !== 'session' && span.kind !== 'agent_role') || !span.target) continue;
        bucket.push({
          turnId: turn.id,
          isDrivingTurn,
          kind: span.kind,
          label: stripLeadingAt(span.label),
          inlineTitle: extractInlineExpandedTitle(span.kind, text.slice(span.start, span.end)),
          target: span.target,
        });
      }
    }
  }
  return [...driving, ...recent];
}

const matchesMentionRecord = (record: TurnMentionRecord, rawSelector: string): boolean => {
  const token = stripLeadingAt(rawSelector);
  if (!token) return false;
  const lowerToken = token.toLowerCase();
  const slugToken = normalizeAgentRoleMentionSlug(token).toLowerCase();

  const candidates = [record.label, record.inlineTitle].filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0
  );
  return candidates.some(
    (entry) =>
      entry === token ||
      entry.toLowerCase() === lowerToken ||
      (slugToken.length > 0 && normalizeAgentRoleMentionSlug(entry).toLowerCase() === slugToken)
  );
};

export type TurnMentionLookup = {
  records(): Promise<readonly TurnMentionRecord[]>;
  resolveSessionMention(selector: string): Promise<string | undefined>;
  resolveAgentRoleMention(
    selector: string
  ): Promise<{ roleId: string; machineId?: MachineId } | undefined>;
  mentionedSessionIds(): Promise<ReadonlySet<string>>;
};

export function createTurnMentionLookupFromReader(
  readHistory: () => Promise<SessionHistoryReader | undefined>,
  drivingTurnId?: string
): TurnMentionLookup {
  let cached:
    | Promise<{
        records: readonly TurnMentionRecord[];
        drivingTurnUnready: boolean;
      }>
    | undefined;

  const load = (): Promise<{
    records: readonly TurnMentionRecord[];
    drivingTurnUnready: boolean;
  }> => {
    cached ??= (async () => {
      let history: SessionHistoryReader | undefined;
      try {
        history = await readHistory();
      } catch {
        return { records: [], drivingTurnUnready: Boolean(drivingTurnId) };
      }
      if (!history) return { records: [], drivingTurnUnready: false };
      const turns: SessionTurn[] = [];
      const seenIds = new Set<string>();
      const expectsHistoryDrivingTurn = Boolean(
        drivingTurnId && !drivingTurnId.startsWith('inbox:')
      );
      let drivingTurnReadState: 'ready' | 'missing' | 'unready' = expectsHistoryDrivingTurn
        ? 'missing'
        : 'ready';
      if (expectsHistoryDrivingTurn && drivingTurnId) {
        try {
          const direct = await history.readTurn(drivingTurnId);
          if (direct?.state === 'ready') {
            turns.push(direct.turn);
            seenIds.add(direct.turn.id);
            drivingTurnReadState = 'ready';
          } else if (direct && direct.state !== 'missing') {
            drivingTurnReadState = 'unready';
          }
        } catch {
          drivingTurnReadState = 'unready';
        }
      }
      let total = 0;
      try {
        total = await history.count();
      } catch {
        total = 0;
      }
      let sawOtherUserTurns = false;
      if (total > 0) {
        const start = Math.max(0, total - RECENT_MENTION_SCAN_WINDOW);
        let directory: Awaited<ReturnType<SessionHistoryReader['readDirectory']>> = [];
        try {
          directory = await history.readDirectory(start, total);
        } catch {
          directory = [];
        }
        const recentUserTurnIds: string[] = [];
        for (
          let idx = directory.length - 1;
          idx >= 0 && recentUserTurnIds.length < MAX_RECENT_MENTION_USER_TURNS;
          idx -= 1
        ) {
          const scalar = directory[idx]?.scalars;
          if (scalar?.role === 'user' && !seenIds.has(scalar.id)) {
            recentUserTurnIds.push(scalar.id);
          }
        }
        sawOtherUserTurns = recentUserTurnIds.length > 0;
        if (drivingTurnReadState === 'ready') {
          for (let idx = recentUserTurnIds.length - 1; idx >= 0; idx -= 1) {
            const turnId = recentUserTurnIds[idx]!;
            try {
              const read = await history.readTurn(turnId);
              if (read?.state === 'ready') {
                turns.push(read.turn);
                seenIds.add(read.turn.id);
              }
            } catch {}
          }
        }
      }
      const drivingTurnUnready =
        drivingTurnReadState === 'unready' ||
        (drivingTurnReadState === 'missing' && sawOtherUserTurns);
      return {
        records: collectTurnMentionRecords(turns, drivingTurnId),
        drivingTurnUnready,
      };
    })();
    return cached;
  };

  const records = async (): Promise<readonly TurnMentionRecord[]> => (await load()).records;

  const resolveByKind = async (
    kind: 'session' | 'agent_role',
    selector: string,
    ambiguousErrorCode: 'SESSION_ID_AMBIGUOUS' | 'AGENT_ROLE_AMBIGUOUS'
  ): Promise<string | undefined> => {
    const loaded = await load();
    if (loaded.drivingTurnUnready) {
      throw new LodyOperationStoreError(
        'INVOKING_INPUT_NOT_READY',
        'The invoking input is not synchronized yet. Retry this operation after synchronization.',
        true
      );
    }
    const all = loaded.records.filter(
      (record) => record.kind === kind && matchesMentionRecord(record, selector)
    );
    if (all.length === 0) return undefined;

    const inDriving = all.filter((record) => record.isDrivingTurn);
    const scope = inDriving.length > 0 ? inDriving : all;

    if (inDriving.length === 0) {
      const newestTurnId = scope[0]!.turnId;
      const newestTurnMatches = scope.filter((record) => record.turnId === newestTurnId);
      const uniqueNewest = [...new Set(newestTurnMatches.map((record) => record.target))];
      if (uniqueNewest.length === 1) return uniqueNewest[0];
    }

    const uniqueTargets = [...new Set(scope.map((record) => record.target))];
    if (uniqueTargets.length === 1) return uniqueTargets[0];

    const candidates = uniqueTargets.slice(0, MAX_HINT_CANDIDATES).map((target) => {
      const sample = scope.find((record) => record.target === target);
      return withShortId({
        id: target,
        ...(sample?.inlineTitle ? { name: sample.inlineTitle } : {}),
        ...(sample?.label ? { slug: `@${sample.label}` } : {}),
      });
    });
    throw new LodyOperationStoreError(
      ambiguousErrorCode,
      `Mention selector ${selector} matches multiple targets: ${JSON.stringify(candidates)}`,
      false
    );
  };

  return {
    records,
    resolveSessionMention: (selector) => resolveByKind('session', selector, 'SESSION_ID_AMBIGUOUS'),
    resolveAgentRoleMention: async (selector) => {
      const target = await resolveByKind('agent_role', selector, 'AGENT_ROLE_AMBIGUOUS');
      if (!target) return undefined;
      const parsed = parseAgentRoleMentionValue(target);
      return {
        roleId: parsed.roleId,
        ...(parsed.machineId ? { machineId: parsed.machineId } : {}),
      };
    },
    mentionedSessionIds: async () =>
      new Set(
        (await records())
          .filter((record) => record.kind === 'session')
          .map((record) => record.target)
      ),
  };
}

export function createSessionTurnMentionLookup(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  drivingTurnId?: string
): TurnMentionLookup {
  return createTurnMentionLookupFromReader(async () => {
    const doc = await manager.getOrCreateSessionDoc(sessionId);
    const backend = await createSessionBackend(doc);
    return backend.history;
  }, drivingTurnId);
}

export function normalizeMcpSessionReference(
  rawSessionId: string | undefined,
  workspaceId: string,
  currentSessionId: SessionId
): string {
  const normalized = normalizeCliValue(rawSessionId);
  if (!normalized || normalized === 'current') {
    return currentSessionId;
  }
  const markdownLinkMatch = /^\[(?:\\.|[^[\]])*\]\(([^()\s]+)\)$/u.exec(normalized);
  const candidate = markdownLinkMatch?.[1] ?? normalized;
  if (candidate.includes('://')) {
    return resolveSessionLinkId(candidate, workspaceId);
  }
  if (/^@[^\s/\\?#\p{Cc}]{1,120}$/u.test(candidate)) {
    return candidate;
  }
  return resolveSessionLinkId(candidate, workspaceId);
}

export function extractAgentRoleReferenceInput(raw: string): {
  roleSelector: string;
  inlineMachineSelector?: string;
} {
  const trimmed = raw.trim();
  const bracketMatch =
    /^\[Agent Role:\s*.+?\(\s*agentRoleId:\s*([^,)\s]+)(?:\s*,\s*agentRoleMachineId:\s*([^)\s]+))?\s*\)\s*\]$/u.exec(
      trimmed
    );
  if (bracketMatch?.[1]) {
    return {
      roleSelector: bracketMatch[1].trim(),
      ...(bracketMatch[2] ? { inlineMachineSelector: bracketMatch[2].trim() } : {}),
    };
  }
  const atIndex = trimmed.indexOf('@');
  if (atIndex > 0) {
    const rolePart = trimmed.slice(0, atIndex).trim();
    const machinePart = trimmed.slice(atIndex + 1).trim();
    if (rolePart && machinePart) {
      return { roleSelector: rolePart, inlineMachineSelector: machinePart };
    }
  }
  return { roleSelector: trimmed };
}

const uniqueCaseInsensitiveMatches = <T>(
  items: readonly T[],
  valueOf: (item: T) => string | undefined,
  selector: string
): T[] => {
  const exact = items.filter((item) => {
    const value = normalizeCliValue(valueOf(item));
    return value !== undefined && value === selector;
  });
  if (exact.length > 0) return exact;
  const lower = selector.toLowerCase();
  return items.filter((item) => {
    const value = normalizeCliValue(valueOf(item));
    return value !== undefined && value.toLowerCase() === lower;
  });
};

const prefixMatches = <T>(
  items: readonly T[],
  idOf: (item: T) => string,
  selector: string
): T[] => {
  if (
    selector.length < MIN_PREFIX_LENGTH ||
    selector.length >= FULL_UUID_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(selector)
  ) {
    return [];
  }
  const exactCase = items.filter((item) => idOf(item).startsWith(selector));
  if (exactCase.length > 0) return exactCase;
  if (looksHexIdentifier(selector)) {
    const lower = selector.toLowerCase();
    return items.filter((item) => idOf(item).toLowerCase().startsWith(lower));
  }
  return [];
};

export type SessionAccessDecision = 'allowed' | 'denied' | 'unknown';

export function createMcpSessionResolver(args: {
  manager: LoroDocumentManager;
  workspaceId: string;
  currentSessionId: SessionId;
  readSessionMeta: (sessionId: SessionId) => Promise<SessionMeta | undefined>;
  listAliveSessions: () => Promise<SessionMeta[]>;
  turnMentions?: TurnMentionLookup;
  canSuggestSession?: (session: SessionMeta) => Promise<boolean> | boolean;
  checkSessionAccess?: (
    session: SessionMeta
  ) => Promise<SessionAccessDecision> | SessionAccessDecision;
}) {
  let alivePromise: Promise<SessionMeta[]> | undefined;
  const getAlive = () => {
    alivePromise ??= args.listAliveSessions();
    return alivePromise;
  };
  const classifySessions = async (
    sessions: readonly SessionMeta[]
  ): Promise<{ allowed: SessionMeta[]; hasUnknown: boolean }> => {
    if (!args.checkSessionAccess && !args.canSuggestSession) {
      return { allowed: [...sessions], hasUnknown: false };
    }
    const checks = await Promise.all(
      sessions.map(
        async (session): Promise<{ session: SessionMeta; decision: SessionAccessDecision }> => {
          if (args.checkSessionAccess) {
            try {
              return { session, decision: await args.checkSessionAccess(session) };
            } catch {
              return { session, decision: 'unknown' };
            }
          }
          try {
            return {
              session,
              decision: (await args.canSuggestSession!(session)) ? 'allowed' : 'denied',
            };
          } catch {
            return { session, decision: 'unknown' };
          }
        }
      )
    );
    return {
      allowed: checks.filter((entry) => entry.decision === 'allowed').map((entry) => entry.session),
      hasUnknown: checks.some((entry) => entry.decision === 'unknown'),
    };
  };
  const throwSessionAuthUnavailable = (): never => {
    throw new LodyOperationStoreError(
      'SYNC_UNAVAILABLE',
      'Session authorization could not be confirmed for matching candidates; retry the request.',
      true
    );
  };

  const resolve = async (rawSessionId: string | undefined): Promise<SessionId> => {
    const normalized = normalizeMcpSessionReference(
      rawSessionId,
      args.workspaceId,
      args.currentSessionId
    );
    if (normalized === args.currentSessionId) return args.currentSessionId;

    const isExplicitAtMention = normalized.startsWith('@');
    if (!isExplicitAtMention) {
      if (
        normalized.length >= FULL_UUID_LENGTH &&
        (await args.readSessionMeta(normalized as SessionId))
      ) {
        return normalized as SessionId;
      }
      if (await args.readSessionMeta(normalized as SessionId)) {
        return normalized as SessionId;
      }
      if (normalized.length < FULL_UUID_LENGTH) {
        const rawPrefixMatches = prefixMatches(await getAlive(), (meta) => meta.id, normalized);
        const { allowed: matches, hasUnknown } =
          rawPrefixMatches.length > 0
            ? await classifySessions(rawPrefixMatches)
            : { allowed: [], hasUnknown: false };
        if (matches.length > 1) {
          const candidates = matches
            .slice(0, 8)
            .map((meta) =>
              withShortId({ id: meta.id, ...(meta.title ? { title: meta.title } : {}) })
            );
          throw new LodyOperationStoreError(
            'SESSION_ID_AMBIGUOUS',
            `Session id prefix ${normalized} matches ${matches.length} Sessions: ${JSON.stringify(candidates)}`,
            false
          );
        }
        if (hasUnknown) {
          throwSessionAuthUnavailable();
        }
        if (matches.length === 1) return matches[0]!.id;
      }
    }

    if (args.turnMentions) {
      const fromMention = await args.turnMentions.resolveSessionMention(normalized);
      if (fromMention) return fromMention as SessionId;
    }

    if (isExplicitAtMention) {
      const slugTarget = normalizeAgentRoleMentionSlug(stripLeadingAt(normalized)).toLowerCase();
      if (slugTarget) {
        const rawSlugMatches = (await getAlive()).filter(
          (meta) =>
            meta.id !== args.currentSessionId &&
            meta.isArchived !== true &&
            meta.title &&
            normalizeAgentRoleMentionSlug(meta.title).toLowerCase() === slugTarget
        );
        const { allowed: slugMatches, hasUnknown } =
          rawSlugMatches.length > 0
            ? await classifySessions(rawSlugMatches)
            : { allowed: [], hasUnknown: false };
        if (slugMatches.length > 1) {
          const candidates = slugMatches
            .slice(0, MAX_HINT_CANDIDATES)
            .map((meta) =>
              withShortId({ id: meta.id, ...(meta.title ? { title: meta.title } : {}) })
            );
          throw new LodyOperationStoreError(
            'SESSION_ID_AMBIGUOUS',
            `Session mention ${normalized} matches ${slugMatches.length} Sessions: ${JSON.stringify(candidates)}`,
            false
          );
        }
        if (hasUnknown) {
          throwSessionAuthUnavailable();
        }
        if (slugMatches.length === 1) return slugMatches[0]!.id;
      }
      return normalized as SessionId;
    }

    return normalized as SessionId;
  };

  const buildNotFoundError = async (
    rawInput: string,
    prefix = 'Session not found'
  ): Promise<LodyOperationStoreError> => {
    const scoredSessions = (await getAlive())
      .filter((meta) => meta.id !== args.currentSessionId)
      .map((meta) => ({
        meta,
        score: scoreCandidateSimilarity(rawInput, {
          id: meta.id,
          ...(meta.title ? { title: meta.title, name: meta.title } : {}),
        }),
      }))
      .filter((entry): entry is { meta: SessionMeta; score: number } => entry.score !== undefined)
      .sort((left, right) => left.score - right.score || left.meta.id.localeCompare(right.meta.id))
      .slice(0, MAX_HINT_CANDIDATES * 4);
    const { allowed: authorized } =
      scoredSessions.length > 0
        ? await classifySessions(scoredSessions.map((entry) => entry.meta))
        : { allowed: [] };
    const hintSuffix = formatDidYouMeanSuffix(
      rawInput,
      authorized.map((meta) => ({
        id: meta.id,
        ...(meta.title ? { title: meta.title, name: meta.title } : {}),
      })),
      { includeSmallCatalogFallback: false }
    );
    return new LodyOperationStoreError(
      'SESSION_NOT_FOUND',
      `${prefix}: ${rawInput}${hintSuffix}`,
      false
    );
  };

  return { resolve, buildNotFoundError };
}

const buildRoleHintCandidates = (
  roles: readonly AgentRole[],
  machineNamesById: ReadonlyMap<string, string>,
  allowedMachineIds: ReadonlySet<string>,
  options?: { includeRoleWithoutTargets?: boolean }
): SelectorHintCandidate[] =>
  roles.flatMap((role) => {
    const allTargets = getAgentRoleTargets(role);
    const multi = allTargets.length > 1;
    const visibleTargets = allTargets.filter((target) => allowedMachineIds.has(target.machineId));
    if (visibleTargets.length === 0) {
      return options?.includeRoleWithoutTargets
        ? [
            withShortId({
              id: role.id,
              name: role.name,
              slug: `@${getAgentRoleMentionSlug(role)}`,
            }),
          ]
        : [];
    }
    if (!multi) {
      const onlyTarget = visibleTargets[0]!;
      return [
        withShortId({
          id: role.id,
          name: role.name,
          slug: `@${getAgentRoleMentionSlug(role)}`,
          machineId: onlyTarget.machineId,
          ...(machineNamesById.get(onlyTarget.machineId)
            ? { machineName: machineNamesById.get(onlyTarget.machineId) }
            : {}),
        }),
      ];
    }
    return visibleTargets.map((target) => {
      const machineName = machineNamesById.get(target.machineId) ?? target.machineId;
      const slug = getAgentRoleTargetMentionSlug({
        roleName: role.name,
        alias: target.alias,
        machineName,
        multiTarget: true,
      });
      return withShortId({
        id: role.id,
        name: role.name,
        ...(target.alias ? { alias: target.alias } : {}),
        slug: `@${slug}`,
        machineId: target.machineId,
        ...(machineNamesById.get(target.machineId) ? { machineName } : {}),
      });
    });
  });

const throwRoleTargetAuthUnavailable = (): never => {
  throw new LodyOperationStoreError(
    'SYNC_UNAVAILABLE',
    'Target machine authorization could not be confirmed for matching Role targets; retry the request.',
    true
  );
};

const resolveRoleTargetMachineSelector = async (
  role: AgentRole,
  rawMachineSelector: string,
  rawMachineNamesById: ReadonlyMap<string, string>,
  checkMachineAccess: (machineId: MachineId) => Promise<SessionAccessDecision>
): Promise<MachineId | undefined> => {
  const selector = normalizeCliValue(rawMachineSelector);
  if (!selector) return undefined;
  const stripped = stripLeadingAt(selector);
  const lower = stripped.toLowerCase();
  const slugQuery = normalizeAgentRoleMentionSlug(stripped).toLowerCase();
  const allTargets = getAgentRoleTargets(role);
  const multi = allTargets.length > 1;

  const exactId = allTargets.find((target) => target.machineId === selector);
  if (exactId) return exactId.machineId;

  const classifyTargets = async (candidates: readonly (typeof allTargets)[number][]) => {
    const rows = await Promise.all(
      candidates.map(async (target) => ({
        target,
        decision: await checkMachineAccess(target.machineId),
      }))
    );
    return {
      allowed: rows.filter((r) => r.decision === 'allowed').map((r) => r.target),
      hasUnknown: rows.some((r) => r.decision === 'unknown'),
    };
  };

  const rawByLabelOrSlug = allTargets.filter((target) => {
    const machineName = rawMachineNamesById.get(target.machineId) ?? target.machineId;
    const targetSlug = getAgentRoleTargetMentionSlug({
      roleName: role.name,
      alias: target.alias,
      machineName,
      multiTarget: multi,
    });
    const fields = [target.alias, rawMachineNamesById.get(target.machineId), targetSlug].filter(
      (field): field is string => Boolean(field)
    );
    return fields.some(
      (field) =>
        field === stripped ||
        field.toLowerCase() === lower ||
        (slugQuery.length > 0 && normalizeAgentRoleMentionSlug(field).toLowerCase() === slugQuery)
    );
  });
  if (rawByLabelOrSlug.length > 0) {
    const { allowed, hasUnknown } = await classifyTargets(rawByLabelOrSlug);
    if (allowed.length > 1) return undefined;
    if (hasUnknown) throwRoleTargetAuthUnavailable();
    if (allowed.length === 1) return allowed[0]!.machineId;
  }

  const rawByPrefix = prefixMatches(allTargets, (target) => target.machineId, selector);
  if (rawByPrefix.length > 0) {
    const { allowed, hasUnknown } = await classifyTargets(rawByPrefix);
    if (allowed.length > 1) return undefined;
    if (hasUnknown) throwRoleTargetAuthUnavailable();
    if (allowed.length === 1) return allowed[0]!.machineId;
  }

  return undefined;
};

const formatRoleTargetCandidates = (
  role: AgentRole,
  machineNamesById: ReadonlyMap<string, string>,
  allowedMachineIds: ReadonlySet<string>
): SelectorHintCandidate[] => {
  const allTargets = getAgentRoleTargets(role);
  const multi = allTargets.length > 1;
  return allTargets
    .filter((target) => allowedMachineIds.has(target.machineId))
    .map((target) => {
      const machineName = machineNamesById.get(target.machineId) ?? target.machineId;
      return withShortId({
        id: target.machineId,
        ...(machineNamesById.get(target.machineId) ? { name: machineName } : {}),
        ...(target.alias ? { alias: target.alias } : {}),
        slug: `@${getAgentRoleTargetMentionSlug({
          roleName: role.name,
          alias: target.alias,
          machineName,
          multiTarget: multi,
        })}`,
      });
    });
};

const formatRoleMachineNotFoundMessage = (
  roleId: string,
  selector: string | undefined,
  targets: readonly SelectorHintCandidate[]
): string =>
  targets.length > 0
    ? `Agent Role ${roleId} does not run on machine ${selector} (machines: ${targets
        .map((t) => t.id)
        .join(', ')}). Did you mean: ${JSON.stringify(targets)}`
    : `Agent Role ${roleId} does not run on machine ${selector}.`;

export async function resolveMcpAgentRoleSelection(args: {
  agentRoleSelector: string;
  agentRoleMachineSelector?: string;
  roleCatalog: ReadonlyMap<string, AgentRole>;
  requesterUserId: string;
  machines?: readonly MachineMeta[];
  canAccessMachine?: (machineId: MachineId) => Promise<boolean> | boolean;
  turnMentions?: TurnMentionLookup;
  requireManageAccess?: boolean;
}): Promise<{ role: AgentRole; boundRole: AgentRole; explicitOrImpliedMachineId?: MachineId }> {
  const rawMachineNamesById = new Map(
    (args.machines ?? []).map((machine) => [machine.id, machine.name])
  );
  const machineAccessCache = new Map<string, Promise<SessionAccessDecision>>();
  const checkMachineAccess = (machineId: MachineId): Promise<SessionAccessDecision> => {
    let pending = machineAccessCache.get(machineId);
    if (!pending) {
      if (args.canAccessMachine) {
        pending = Promise.resolve()
          .then(() => args.canAccessMachine!(machineId))
          .then(
            (allowed): SessionAccessDecision => (allowed ? 'allowed' : 'denied'),
            (): SessionAccessDecision => 'unknown'
          );
      } else if (args.machines) {
        pending = Promise.resolve(rawMachineNamesById.has(machineId) ? 'allowed' : 'denied');
      } else {
        pending = Promise.resolve('allowed');
      }
      machineAccessCache.set(machineId, pending);
    }
    return pending;
  };
  const resolveAllowedMachineContext = async (
    roles: readonly AgentRole[]
  ): Promise<{
    allowedMachineIds: Set<string>;
    machineNamesById: Map<string, string>;
  }> => {
    const uniqueMachineIds = [
      ...new Set(
        roles.flatMap((role) => getAgentRoleTargets(role).map((target) => target.machineId))
      ),
    ];
    const results = await Promise.all(
      uniqueMachineIds.map(async (mId) => ({ mId, decision: await checkMachineAccess(mId) }))
    );
    const allowedMachineIds = new Set(
      results.filter((r) => r.decision === 'allowed').map((r) => r.mId)
    );
    const machineNamesById = new Map<string, string>();
    for (const [mId, name] of rawMachineNamesById) {
      if (allowedMachineIds.has(mId)) {
        machineNamesById.set(mId, name);
      }
    }
    return { allowedMachineIds, machineNamesById };
  };

  const { roleSelector, inlineMachineSelector } = extractAgentRoleReferenceInput(
    args.agentRoleSelector
  );
  const normalizedRoleSelector = normalizeCliValue(roleSelector);
  if (!normalizedRoleSelector) {
    throw new LodyOperationStoreError(
      'AGENT_ROLE_NOT_FOUND',
      'Missing Agent Role selector.',
      false
    );
  }

  const allRoles = [...args.roleCatalog.values()];
  const readableRoles = allRoles.filter((role) =>
    args.requireManageAccess
      ? canManageAgentRole(role, args.requesterUserId)
      : canReadAgentRole(role, args.requesterUserId)
  );

  let matchedRole: AgentRole | undefined;
  let impliedMachineId: MachineId | undefined;

  const exactRole = args.roleCatalog.get(normalizedRoleSelector);
  if (
    exactRole &&
    (!args.requireManageAccess || canManageAgentRole(exactRole, args.requesterUserId))
  ) {
    matchedRole = exactRole;
  }

  if (!matchedRole && args.turnMentions) {
    const spanHit = await args.turnMentions.resolveAgentRoleMention(normalizedRoleSelector);
    if (spanHit) {
      const spanRole = args.roleCatalog.get(spanHit.roleId);
      if (
        spanRole &&
        (args.requireManageAccess
          ? canManageAgentRole(spanRole, args.requesterUserId)
          : canReadAgentRole(spanRole, args.requesterUserId))
      ) {
        matchedRole = spanRole;
        impliedMachineId = spanHit.machineId;
      }
    }
  }

  if (!matchedRole) {
    const stripped = stripLeadingAt(normalizedRoleSelector);
    const lowerStripped = stripped.toLowerCase();
    const slugQuery = normalizeAgentRoleMentionSlug(stripped).toLowerCase();

    const syntacticTargetMatches = readableRoles.flatMap((role) => {
      const targets = getAgentRoleTargets(role);
      const multi = targets.length > 1;
      return targets
        .filter((target) => {
          const machineName = rawMachineNamesById.get(target.machineId) ?? target.machineId;
          const targetSlug = getAgentRoleTargetMentionSlug({
            roleName: role.name,
            alias: target.alias,
            machineName,
            multiTarget: multi,
          });
          return (
            (target.alias !== undefined &&
              (normalizeCliValue(target.alias) === stripped ||
                normalizeCliValue(target.alias)?.toLowerCase() === lowerStripped ||
                (slugQuery.length > 0 &&
                  normalizeAgentRoleMentionSlug(target.alias).toLowerCase() === slugQuery))) ||
            (multi &&
              (targetSlug === stripped ||
                targetSlug.toLowerCase() === lowerStripped ||
                (slugQuery.length > 0 && targetSlug.toLowerCase() === slugQuery)))
          );
        })
        .map((target) => ({ role, machineId: target.machineId }));
    });
    const classifiedTargetRows =
      syntacticTargetMatches.length > 0
        ? await Promise.all(
            syntacticTargetMatches.map(async (entry) => ({
              entry,
              decision: await checkMachineAccess(entry.machineId),
            }))
          )
        : [];
    const targetMatches = classifiedTargetRows
      .filter((row) => row.decision === 'allowed')
      .map((row) => row.entry);
    const hasUnknownTargetMatch = classifiedTargetRows.some((row) => row.decision === 'unknown');

    const roleNameOrSlugMatches = readableRoles.filter((role) => {
      const roleSlug = getAgentRoleMentionSlug(role);
      return (
        normalizeCliValue(role.name) === stripped ||
        normalizeCliValue(role.name)?.toLowerCase() === lowerStripped ||
        roleSlug === stripped ||
        roleSlug.toLowerCase() === lowerStripped ||
        (slugQuery.length > 0 && roleSlug.toLowerCase() === slugQuery)
      );
    });

    const distinctMatchedRoleIds = new Set([
      ...roleNameOrSlugMatches.map((r) => r.id),
      ...targetMatches.map((entry) => entry.role.id),
    ]);

    if (
      distinctMatchedRoleIds.size > 1 ||
      roleNameOrSlugMatches.length > 1 ||
      targetMatches.length > 1
    ) {
      const ambiguousRoles = [
        ...new Map(
          [...roleNameOrSlugMatches, ...targetMatches.map((entry) => entry.role)].map((role) => [
            role.id,
            role,
          ])
        ).values(),
      ];
      const { allowedMachineIds, machineNamesById } =
        await resolveAllowedMachineContext(ambiguousRoles);
      throw new LodyOperationStoreError(
        'AGENT_ROLE_AMBIGUOUS',
        `Agent Role selector ${args.agentRoleSelector} matches multiple Roles: ${JSON.stringify(
          buildRoleHintCandidates(ambiguousRoles, machineNamesById, allowedMachineIds, {
            includeRoleWithoutTargets: Boolean(args.requireManageAccess),
          }).slice(0, MAX_HINT_CANDIDATES)
        )}`,
        false
      );
    }
    if (hasUnknownTargetMatch) {
      throwRoleTargetAuthUnavailable();
    }
    if (
      targetMatches.length === 1 &&
      (roleNameOrSlugMatches.length === 0 ||
        (roleNameOrSlugMatches.length === 1 &&
          roleNameOrSlugMatches[0]!.id === targetMatches[0]!.role.id))
    ) {
      matchedRole = targetMatches[0]!.role;
      impliedMachineId = targetMatches[0]!.machineId;
    } else if (roleNameOrSlugMatches.length === 1 && targetMatches.length === 0) {
      matchedRole = roleNameOrSlugMatches[0];
    }

    if (!matchedRole) {
      const byPrefix = prefixMatches(readableRoles, (role) => role.id, normalizedRoleSelector);
      if (byPrefix.length === 1) {
        matchedRole = byPrefix[0];
      } else if (byPrefix.length > 1) {
        const { allowedMachineIds, machineNamesById } =
          await resolveAllowedMachineContext(byPrefix);
        throw new LodyOperationStoreError(
          'AGENT_ROLE_AMBIGUOUS',
          `Agent Role id prefix ${normalizedRoleSelector} matches ${byPrefix.length} Roles: ${JSON.stringify(
            buildRoleHintCandidates(byPrefix, machineNamesById, allowedMachineIds, {
              includeRoleWithoutTargets: Boolean(args.requireManageAccess),
            }).slice(0, MAX_HINT_CANDIDATES)
          )}`,
          false
        );
      }
    }
  }

  if (!matchedRole) {
    const scoredRoles =
      readableRoles.length <= MAX_HINT_CANDIDATES
        ? readableRoles
        : readableRoles
            .map((role) => ({
              role,
              score: scoreCandidateSimilarity(normalizedRoleSelector, {
                id: role.id,
                name: role.name,
                slug: `@${getAgentRoleMentionSlug(role)}`,
              }),
            }))
            .filter(
              (entry): entry is { role: AgentRole; score: number } => entry.score !== undefined
            )
            .sort((a, b) => a.score - b.score || a.role.id.localeCompare(b.role.id))
            .slice(0, MAX_HINT_CANDIDATES * 4)
            .map((entry) => entry.role);
    const { allowedMachineIds, machineNamesById } = await resolveAllowedMachineContext(scoredRoles);
    const hints = formatDidYouMeanSuffix(
      normalizedRoleSelector,
      buildRoleHintCandidates(scoredRoles, machineNamesById, allowedMachineIds, {
        includeRoleWithoutTargets: Boolean(args.requireManageAccess),
      })
    );
    throw new LodyOperationStoreError(
      'AGENT_ROLE_NOT_FOUND',
      `Agent Role ${args.agentRoleSelector} does not exist in the workspace catalog.${hints}`,
      false
    );
  }

  const canDiscloseMatchedRoleMetadata = args.requireManageAccess
    ? canManageAgentRole(matchedRole, args.requesterUserId)
    : canReadAgentRole(matchedRole, args.requesterUserId);
  const explicitMachineSelector = normalizeCliValue(args.agentRoleMachineSelector);
  const inlineMachine = normalizeCliValue(inlineMachineSelector);
  let matchedRoleContext:
    | { allowedMachineIds: Set<string>; machineNamesById: Map<string, string> }
    | undefined;
  const getDisclosableTargets = async (): Promise<SelectorHintCandidate[]> => {
    if (!canDiscloseMatchedRoleMetadata) return [];
    matchedRoleContext ??= await resolveAllowedMachineContext([matchedRole]);
    return formatRoleTargetCandidates(
      matchedRole,
      matchedRoleContext.machineNamesById,
      matchedRoleContext.allowedMachineIds
    );
  };

  let resolvedMachineId: MachineId | undefined;
  if (explicitMachineSelector) {
    const exactTarget = getAgentRoleTargets(matchedRole).find(
      (target) => target.machineId === explicitMachineSelector
    );
    if (exactTarget) {
      resolvedMachineId = exactTarget.machineId;
    } else if (canDiscloseMatchedRoleMetadata) {
      resolvedMachineId = await resolveRoleTargetMachineSelector(
        matchedRole,
        explicitMachineSelector,
        rawMachineNamesById,
        checkMachineAccess
      );
    }
    if (!resolvedMachineId) {
      const targets = await getDisclosableTargets();
      throw new LodyOperationStoreError(
        'AGENT_ROLE_MACHINE_NOT_FOUND',
        formatRoleMachineNotFoundMessage(matchedRole.id, explicitMachineSelector, targets),
        false
      );
    }
  }

  if (inlineMachine) {
    const exactInline = getAgentRoleTargets(matchedRole).find(
      (target) => target.machineId === inlineMachine
    );
    const resolvedInline = exactInline
      ? exactInline.machineId
      : canDiscloseMatchedRoleMetadata
        ? await resolveRoleTargetMachineSelector(
            matchedRole,
            inlineMachine,
            rawMachineNamesById,
            checkMachineAccess
          )
        : undefined;
    if (!resolvedInline || (resolvedMachineId && resolvedMachineId !== resolvedInline)) {
      const targets = await getDisclosableTargets();
      throw new LodyOperationStoreError(
        'AGENT_ROLE_MACHINE_NOT_FOUND',
        formatRoleMachineNotFoundMessage(
          matchedRole.id,
          explicitMachineSelector ?? inlineMachine,
          targets
        ),
        false
      );
    }
    resolvedMachineId = resolvedInline;
  }

  if (impliedMachineId) {
    if (resolvedMachineId && resolvedMachineId !== impliedMachineId) {
      const targets = await getDisclosableTargets();
      const machinesSuffix =
        targets.length > 0 ? ` (machines: ${targets.map((t) => t.id).join(', ')})` : '';
      throw new LodyOperationStoreError(
        'AGENT_ROLE_MACHINE_NOT_FOUND',
        `Agent Role ${matchedRole.id} mention target conflicts with agentRoleMachineId ${explicitMachineSelector}${machinesSuffix}.`,
        false
      );
    }
    resolvedMachineId = impliedMachineId;
  }

  if (!resolvedMachineId && isMultiTargetAgentRole(matchedRole)) {
    const targets = await getDisclosableTargets();
    const detail =
      targets.length > 0
        ? ` (one of: ${targets.map((t) => t.id).join(', ')}; targets: ${JSON.stringify(targets)})`
        : '';
    throw new LodyOperationStoreError(
      'AGENT_ROLE_MACHINE_REQUIRED',
      `Agent Role ${matchedRole.id} runs on several machines; pass agentRoleMachineId${detail}.`,
      false
    );
  }

  const boundRole = resolvedMachineId
    ? bindAgentRoleTarget(matchedRole, resolvedMachineId)
    : matchedRole;
  if (!boundRole) {
    const targets = await getDisclosableTargets();
    throw new LodyOperationStoreError(
      'AGENT_ROLE_MACHINE_NOT_FOUND',
      formatRoleMachineNotFoundMessage(
        matchedRole.id,
        resolvedMachineId ?? explicitMachineSelector,
        targets
      ),
      false
    );
  }

  return {
    role: matchedRole,
    boundRole,
    ...(resolvedMachineId ? { explicitOrImpliedMachineId: resolvedMachineId } : {}),
  };
}

export function matchCandidateMachines(
  rawSelector: string,
  machines: readonly MachineMeta[]
): MachineMeta[] {
  const selector = normalizeCliValue(rawSelector);
  if (!selector) return [];
  const exactId = machines.filter((machine) => machine.id === selector);
  if (exactId.length > 0) return exactId;
  const byName = uniqueCaseInsensitiveMatches(machines, (machine) => machine.name, selector);
  if (byName.length > 0) return byName;
  return prefixMatches(machines, (machine) => machine.id, selector);
}

export function resolveMcpMachineSelection(
  rawSelector: string,
  authorizedMachines: readonly MachineMeta[]
): MachineMeta | undefined {
  const selector = normalizeCliValue(rawSelector);
  if (!selector) return undefined;

  const exactId = authorizedMachines.find((machine) => machine.id === selector);
  if (exactId) return exactId;

  const byName = uniqueCaseInsensitiveMatches(
    authorizedMachines,
    (machine) => machine.name,
    selector
  );
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new LodyOperationStoreError(
      'MACHINE_AMBIGUOUS',
      `Machine selector ${selector} matches multiple machines: ${JSON.stringify(
        byName.slice(0, MAX_HINT_CANDIDATES).map((m) => withShortId({ id: m.id, name: m.name }))
      )}`,
      false
    );
  }

  const byPrefix = prefixMatches(authorizedMachines, (machine) => machine.id, selector);
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new LodyOperationStoreError(
      'MACHINE_AMBIGUOUS',
      `Machine id prefix ${selector} matches ${byPrefix.length} machines: ${JSON.stringify(
        byPrefix.slice(0, MAX_HINT_CANDIDATES).map((m) => withShortId({ id: m.id, name: m.name }))
      )}`,
      false
    );
  }

  return undefined;
}

export function formatMachineNotFoundMessage(
  rawSelector: string,
  authorizedMachines: readonly MachineMeta[],
  prefix = 'Machine not found'
): string {
  const hints = formatDidYouMeanSuffix(
    rawSelector,
    authorizedMachines.map((machine) => ({ id: machine.id, name: machine.name }))
  );
  return `${prefix}: ${rawSelector}.${hints}`;
}

export function resolveMcpAgentConfigSelection(
  rawSelector: string,
  configs: readonly AgentConfigMeta[]
): AgentConfigMeta | undefined {
  const selector = normalizeCliValue(rawSelector);
  if (!selector) return undefined;

  const exactId = configs.find((config) => config.id === selector);
  if (exactId) return exactId;

  const byName = uniqueCaseInsensitiveMatches(configs, (config) => config.name, selector);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new LodyOperationStoreError(
      'AGENT_CONFIG_AMBIGUOUS',
      `Agent config selector ${selector} matches multiple configs: ${JSON.stringify(
        byName.slice(0, MAX_HINT_CANDIDATES).map((c) => withShortId({ id: c.id, name: c.name }))
      )}`,
      false
    );
  }

  const byPrefix = prefixMatches(configs, (config) => config.id, selector);
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new LodyOperationStoreError(
      'AGENT_CONFIG_AMBIGUOUS',
      `Agent config id prefix ${selector} matches ${byPrefix.length} configs: ${JSON.stringify(
        byPrefix.slice(0, MAX_HINT_CANDIDATES).map((c) => withShortId({ id: c.id, name: c.name }))
      )}`,
      false
    );
  }

  return undefined;
}

export function formatAgentConfigNotFoundMessage(
  rawSelector: string,
  configs: readonly AgentConfigMeta[],
  prefix = 'Agent config not found'
): string {
  const hints = formatDidYouMeanSuffix(
    rawSelector,
    configs.map((config) => ({ id: config.id, name: config.name }))
  );
  return `${prefix}: ${rawSelector}.${hints}`;
}

export function resolveMcpLocalProjectSelection(
  rawSelector: string,
  projects: readonly LocalProjectMeta[],
  exactOrPathMatches?: readonly LocalProjectMeta[]
): LocalProjectMeta | undefined {
  const selector = normalizeCliValue(rawSelector);
  if (!selector) return undefined;

  const exactId = projects.find((project) => project.id === selector);
  if (exactId) return exactId;

  if (exactOrPathMatches && exactOrPathMatches.length === 1) return exactOrPathMatches[0];
  if (exactOrPathMatches && exactOrPathMatches.length > 1) {
    throw new LodyOperationStoreError(
      'PROJECT_AMBIGUOUS',
      `Local project selector ${selector} matches multiple projects: ${JSON.stringify(
        exactOrPathMatches
          .slice(0, MAX_HINT_CANDIDATES)
          .map((p) => withShortId({ id: p.id, name: p.name, rootPath: p.rootPath }))
      )}`,
      false
    );
  }

  const byName = uniqueCaseInsensitiveMatches(projects, (project) => project.name, selector);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new LodyOperationStoreError(
      'PROJECT_AMBIGUOUS',
      `Local project selector ${selector} matches multiple projects: ${JSON.stringify(
        byName
          .slice(0, MAX_HINT_CANDIDATES)
          .map((p) => withShortId({ id: p.id, name: p.name, rootPath: p.rootPath }))
      )}`,
      false
    );
  }

  const byPrefix = prefixMatches(projects, (project) => project.id, selector);
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new LodyOperationStoreError(
      'PROJECT_AMBIGUOUS',
      `Local project id prefix ${selector} matches ${byPrefix.length} projects: ${JSON.stringify(
        byPrefix
          .slice(0, MAX_HINT_CANDIDATES)
          .map((p) => withShortId({ id: p.id, name: p.name, rootPath: p.rootPath }))
      )}`,
      false
    );
  }

  return undefined;
}

export function formatLocalProjectNotFoundMessage(
  rawSelector: string,
  projects: readonly LocalProjectMeta[],
  machineId: string
): string {
  const hints = formatDidYouMeanSuffix(
    rawSelector,
    projects.map((project) => ({ id: project.id, name: project.name, rootPath: project.rootPath }))
  );
  return `Local project not found on ${machineId}: ${rawSelector}.${hints}`;
}

export function resolveMcpServerIdsSelection(
  rawIds: readonly string[],
  servers: readonly WorkspaceMcpServerMeta[]
): string[] {
  if (rawIds.length === 0) return [];
  const resolved = rawIds.map((rawSelector) => {
    const selector = normalizeCliValue(rawSelector);
    if (!selector) {
      throw new LodyOperationStoreError(
        'MCP_SERVER_NOT_FOUND',
        'Empty MCP server selector.',
        false
      );
    }
    const exact = servers.find((server) => server.id === selector);
    if (exact) return exact.id;

    const byName = uniqueCaseInsensitiveMatches(servers, (server) => server.name, selector);
    if (byName.length === 1) return byName[0]!.id;
    if (byName.length > 1) {
      throw new LodyOperationStoreError(
        'MCP_SERVER_AMBIGUOUS',
        `MCP server selector ${selector} matches multiple servers: ${JSON.stringify(
          byName.slice(0, MAX_HINT_CANDIDATES).map((s) => withShortId({ id: s.id, name: s.name }))
        )}`,
        false
      );
    }

    const byPrefix = prefixMatches(servers, (server) => server.id, selector);
    if (byPrefix.length === 1) return byPrefix[0]!.id;
    if (byPrefix.length > 1) {
      throw new LodyOperationStoreError(
        'MCP_SERVER_AMBIGUOUS',
        `MCP server id prefix ${selector} matches ${byPrefix.length} servers: ${JSON.stringify(
          byPrefix.slice(0, MAX_HINT_CANDIDATES).map((s) => withShortId({ id: s.id, name: s.name }))
        )}`,
        false
      );
    }

    const hints = formatDidYouMeanSuffix(
      selector,
      servers.map((server) => ({ id: server.id, name: server.name }))
    );
    throw new LodyOperationStoreError(
      'MCP_SERVER_NOT_FOUND',
      `Workspace MCP server not found: ${selector}.${hints}`,
      false
    );
  });
  return [...new Set(resolved)];
}

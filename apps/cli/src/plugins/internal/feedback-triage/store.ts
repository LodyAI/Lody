import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildTriageSourceKey,
  DEFAULT_TRIAGE_SETTINGS,
  TriageCardSchema,
  TriageSettingsSchema,
  type TriageApplyActionInput,
  type TriageCard,
  type TriageDeckCounts,
  type TriageGetDeckInput,
  type TriageGetDeckOutput,
  type TriageHistoryEntry,
  type TriageListCardsToolInput,
  type TriageListCardsToolOutput,
  type TriageSettings,
  type TriageSortBy,
  type TriageUpdateCardToolInput,
  type TriageUpdateCardToolOutput,
  type TriageUpsertCardInput,
  type TriageUpsertCardOutput,
} from '@lody/shared/plugins/feedback-triage';

const MAX_HISTORY_ENTRIES = 100;
const PRIORITY_RANK: Readonly<Record<string, number>> = {
  p0: 0,
  p1: 1,
  p2: 2,
  p3: 3,
};

function appendHistory(
  history: readonly TriageHistoryEntry[],
  entry: TriageHistoryEntry
): TriageHistoryEntry[] {
  const next = [...history, entry];
  return next.length > MAX_HISTORY_ENTRIES ? next.slice(-MAX_HISTORY_ENTRIES) : next;
}

function parseSourceTimestamp(card: TriageCard): number {
  const raw = card.sourceCreatedAt?.trim();
  if (!raw) return card.createdAt;
  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) {
      return raw.length <= 10 ? num * 1000 : num;
    }
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : card.createdAt;
}

function compareCards(a: TriageCard, b: TriageCard, sortBy: TriageSortBy): number {
  switch (sortBy) {
    case 'priority': {
      const rankA = a.priority ? (PRIORITY_RANK[a.priority] ?? 9) : 9;
      const rankB = b.priority ? (PRIORITY_RANK[b.priority] ?? 9) : 9;
      if (rankA !== rankB) return rankA - rankB;
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    }
    case 'newest':
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    case 'oldest':
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    case 'source_newest': {
      const diff = parseSourceTimestamp(b) - parseSourceTimestamp(a);
      if (diff !== 0) return diff;
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    }
    case 'source_oldest': {
      const diff = parseSourceTimestamp(a) - parseSourceTimestamp(b);
      if (diff !== 0) return diff;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    }
    case 'updated':
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.sourceKey.localeCompare(b.sourceKey);
  }
}

function normalizeSettings(raw: TriageSettings): TriageSettings {
  const parsed = TriageSettingsSchema.parse(raw);
  const hasDefault = parsed.rightActions.some(
    (action) => action.id === parsed.defaultRightActionId
  );
  return {
    ...parsed,
    defaultSortBy: parsed.defaultSortBy ?? DEFAULT_TRIAGE_SETTINGS.defaultSortBy,
    defaultRightActionId: hasDefault ? parsed.defaultRightActionId : parsed.rightActions[0]!.id,
  };
}

function parseCardRow(raw: unknown): TriageCard | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = TriageCardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class FeedbackTriageStore {
  private connection?: DatabaseSync;

  constructor(private readonly dataDir: string) {}

  private get db(): DatabaseSync {
    if (!this.connection) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(join(this.dataDir, 'triage.sqlite'));
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS cards (
          source_key TEXT PRIMARY KEY,
          source_kind TEXT NOT NULL,
          source_id TEXT NOT NULL,
          repo TEXT,
          status TEXT NOT NULL,
          assignee_user_id TEXT,
          priority TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          skipped_at INTEGER,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cards_status_updated ON cards(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_cards_source_kind ON cards(source_kind);
        CREATE TABLE IF NOT EXISTS settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      this.connection = db;
    }
    return this.connection;
  }

  private readCard(sourceKey: string): TriageCard | null {
    const row = this.db.prepare('SELECT payload FROM cards WHERE source_key = ?').get(sourceKey) as
      | { payload?: string }
      | undefined;
    return parseCardRow(row?.payload);
  }

  private writeCard(card: TriageCard): void {
    const validated = TriageCardSchema.parse(card);
    this.db
      .prepare(
        `INSERT INTO cards (
          source_key, source_kind, source_id, repo, status, assignee_user_id,
          priority, created_at, updated_at, skipped_at, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_key) DO UPDATE SET
          source_kind = excluded.source_kind,
          source_id = excluded.source_id,
          repo = excluded.repo,
          status = excluded.status,
          assignee_user_id = excluded.assignee_user_id,
          priority = excluded.priority,
          updated_at = excluded.updated_at,
          skipped_at = excluded.skipped_at,
          payload = excluded.payload`
      )
      .run(
        validated.sourceKey,
        validated.sourceKind,
        validated.sourceId,
        validated.repo ?? null,
        validated.status,
        validated.assigneeUserId ?? null,
        validated.priority ?? null,
        validated.createdAt,
        validated.updatedAt,
        validated.skippedAt ?? null,
        JSON.stringify(validated)
      );
  }

  getSettings(): TriageSettings {
    const row = this.db.prepare('SELECT payload FROM settings WHERE id = 1').get() as
      | { payload?: string }
      | undefined;
    if (!row?.payload) return DEFAULT_TRIAGE_SETTINGS;
    try {
      const parsed = TriageSettingsSchema.safeParse(JSON.parse(row.payload));
      return parsed.success ? normalizeSettings(parsed.data) : DEFAULT_TRIAGE_SETTINGS;
    } catch {
      return DEFAULT_TRIAGE_SETTINGS;
    }
  }

  saveSettings(input: TriageSettings, now = Date.now()): TriageSettings {
    const normalized = normalizeSettings(input);
    this.db
      .prepare(
        `INSERT INTO settings (id, payload, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(normalized), now);
    return normalized;
  }

  upsertCard(
    input: TriageUpsertCardInput,
    meta?: { createdBySessionId?: string; now?: number }
  ): TriageUpsertCardOutput {
    const now = meta?.now ?? Date.now();
    const sourceKey = buildTriageSourceKey({
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      repo: input.repo,
    });
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.readCard(sourceKey);
      if (existing) {
        if (!input.overwrite) {
          db.exec('COMMIT');
          return { created: false, deduplicated: true, sourceKey, card: existing };
        }
        const updated: TriageCard = TriageCardSchema.parse({
          ...existing,
          repo: input.repo ?? existing.repo,
          url: input.url ?? existing.url,
          author: input.author ?? existing.author,
          labels: input.labels ?? existing.labels,
          priority: input.priority ?? existing.priority,
          sourceCreatedAt: input.sourceCreatedAt ?? existing.sourceCreatedAt,
          title: input.title,
          summary: input.summary,
          background: input.background,
          nextSteps: input.nextSteps,
          suggestedAction: input.suggestedAction ?? existing.suggestedAction,
          suggestedReason: input.suggestedReason ?? existing.suggestedReason,
          rawExcerpt: input.rawExcerpt ?? existing.rawExcerpt,
          assigneeUserId: input.assigneeUserId ?? existing.assigneeUserId,
          assigneeName: input.assigneeName ?? existing.assigneeName,
          updatedAt: now,
          history: appendHistory(existing.history, {
            at: now,
            kind: 'updated',
            label: 'Analysis refreshed',
            ...(meta?.createdBySessionId ? { sessionId: meta.createdBySessionId } : {}),
          }),
        });
        this.writeCard(updated);
        db.exec('COMMIT');
        return { created: false, deduplicated: false, sourceKey, card: updated };
      }

      const card: TriageCard = TriageCardSchema.parse({
        sourceKey,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        ...(input.repo ? { repo: input.repo } : {}),
        ...(input.url ? { url: input.url } : {}),
        ...(input.author ? { author: input.author } : {}),
        labels: input.labels ?? [],
        ...(input.priority ? { priority: input.priority } : {}),
        ...(input.sourceCreatedAt ? { sourceCreatedAt: input.sourceCreatedAt } : {}),
        title: input.title,
        summary: input.summary,
        background: input.background ?? '',
        nextSteps: input.nextSteps ?? '',
        ...(input.suggestedAction ? { suggestedAction: input.suggestedAction } : {}),
        ...(input.suggestedReason ? { suggestedReason: input.suggestedReason } : {}),
        ...(input.rawExcerpt ? { rawExcerpt: input.rawExcerpt } : {}),
        status: 'pending',
        ...(input.assigneeUserId ? { assigneeUserId: input.assigneeUserId } : {}),
        ...(input.assigneeName ? { assigneeName: input.assigneeName } : {}),
        ...(meta?.createdBySessionId ? { createdBySessionId: meta.createdBySessionId } : {}),
        history: [
          {
            at: now,
            kind: 'created',
            label: 'Card generated',
            ...(meta?.createdBySessionId ? { sessionId: meta.createdBySessionId } : {}),
          },
        ],
        createdAt: now,
        updatedAt: now,
      });
      this.writeCard(card);
      db.exec('COMMIT');
      return { created: true, deduplicated: false, sourceKey, card };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  listCardsForTool(input: TriageListCardsToolInput): TriageListCardsToolOutput {
    const allRows = this.db
      .prepare('SELECT payload FROM cards ORDER BY updated_at DESC')
      .all() as Array<{ payload?: string }>;
    const allCards = allRows
      .map((row) => parseCardRow(row.payload))
      .filter((card): card is TriageCard => card !== null);

    const filtered = allCards.filter((card) => {
      if (input.status && card.status !== input.status) return false;
      if (input.sourceKind && card.sourceKind !== input.sourceKind) return false;
      if (input.assigneeUserId && card.assigneeUserId !== input.assigneeUserId) return false;
      return true;
    });
    const limit = input.limit ?? 100;
    return {
      total: filtered.length,
      sourceKeys: allCards.map((card) => card.sourceKey),
      items: filtered.slice(0, limit).map((card) => ({
        sourceKey: card.sourceKey,
        sourceKind: card.sourceKind,
        sourceId: card.sourceId,
        ...(card.repo ? { repo: card.repo } : {}),
        title: card.title,
        status: card.status,
        ...(card.priority ? { priority: card.priority } : {}),
        ...(card.assigneeUserId ? { assigneeUserId: card.assigneeUserId } : {}),
        ...(card.assigneeName ? { assigneeName: card.assigneeName } : {}),
        updatedAt: card.updatedAt,
      })),
    };
  }

  updateCardForTool(
    input: TriageUpdateCardToolInput,
    meta?: { sessionId?: string; now?: number }
  ): TriageUpdateCardToolOutput {
    const now = meta?.now ?? Date.now();
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.readCard(input.sourceKey);
      if (!existing) {
        db.exec('COMMIT');
        return { updated: false, card: null };
      }
      const nextAssigneeUserId =
        input.assigneeUserId === undefined
          ? existing.assigneeUserId
          : input.assigneeUserId || undefined;
      const nextAssigneeName =
        input.assigneeName === undefined
          ? input.assigneeUserId === null
            ? undefined
            : existing.assigneeName
          : input.assigneeName || undefined;
      const updated: TriageCard = TriageCardSchema.parse({
        ...existing,
        ...(input.status ? { status: input.status } : {}),
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.background !== undefined ? { background: input.background } : {}),
        ...(input.nextSteps !== undefined ? { nextSteps: input.nextSteps } : {}),
        assigneeUserId: nextAssigneeUserId,
        assigneeName: nextAssigneeName,
        updatedAt: now,
        history: appendHistory(existing.history, {
          at: now,
          kind: 'updated',
          label: input.status ? `Status → ${input.status}` : 'Card updated',
          ...(input.note ? { note: input.note } : {}),
          ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
        }),
      });
      this.writeCard(updated);
      db.exec('COMMIT');
      return { updated: true, card: updated };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  getDeck(input: TriageGetDeckInput): TriageGetDeckOutput {
    const rows = this.db
      .prepare('SELECT payload FROM cards ORDER BY updated_at DESC')
      .all() as Array<{ payload?: string }>;
    const allCards = rows
      .map((row) => parseCardRow(row.payload))
      .filter((card): card is TriageCard => card !== null);

    const counts: TriageDeckCounts = {
      pending: 0,
      skipped: 0,
      dispatched: 0,
      archived: 0,
      github_issue: 0,
      github_pr: 0,
      lody_feedback: 0,
      custom: 0,
    };
    for (const card of allCards) {
      counts[card.status] += 1;
      if (card.status === 'pending' || card.status === 'skipped') {
        counts[card.sourceKind] += 1;
      }
    }

    const statusFilter = input.status ?? 'pending';
    const sourceFilter = input.sourceKind ?? 'all';
    const filtered = allCards.filter((card) => {
      if (statusFilter !== 'all' && card.status !== statusFilter) return false;
      if (sourceFilter !== 'all' && card.sourceKind !== sourceFilter) return false;
      if (input.assigneeUserId) {
        if (input.assigneeUserId === '__unassigned__') {
          if (card.assigneeUserId) return false;
        } else if (card.assigneeUserId !== input.assigneeUserId) {
          return false;
        }
      }
      return true;
    });

    const settings = this.getSettings();
    const resolvedSortBy: TriageSortBy =
      input.sortBy ??
      (statusFilter === 'pending' ? (settings.defaultSortBy ?? 'priority') : 'updated');

    filtered.sort((a, b) => compareCards(a, b, resolvedSortBy));

    const limit = input.limit ?? 200;
    return {
      cards: filtered.slice(0, limit),
      counts,
      settings,
    };
  }

  applyAction(input: TriageApplyActionInput, now = Date.now()): TriageCard {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.readCard(input.sourceKey);
      if (!existing) throw new Error(`Card not found: ${input.sourceKey}`);

      let next: TriageCard;
      switch (input.kind) {
        case 'dispatch':
          next = TriageCardSchema.parse({
            ...existing,
            status: 'dispatched',
            dispatchedActionLabel: input.actionLabel,
            dispatchedPrompt: input.prompt,
            ...(input.sessionId ? { dispatchedSessionId: input.sessionId } : {}),
            updatedAt: now,
            history: appendHistory(existing.history, {
              at: now,
              kind: input.direction,
              label: input.actionLabel,
              ...(input.note ? { note: input.note } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            }),
          });
          break;
        case 'skip':
          next = TriageCardSchema.parse({
            ...existing,
            status: 'skipped',
            skippedAt: now,
            updatedAt: now,
            history: appendHistory(existing.history, {
              at: now,
              kind: 'skip',
              label: 'Skipped',
            }),
          });
          break;
        case 'assign':
          next = TriageCardSchema.parse({
            ...existing,
            assigneeUserId: input.assigneeUserId || undefined,
            assigneeName: input.assigneeUserId ? (input.assigneeName ?? undefined) : undefined,
            updatedAt: now,
            history: appendHistory(existing.history, {
              at: now,
              kind: 'assign',
              label: input.assigneeUserId
                ? `Assigned to ${input.assigneeName || input.assigneeUserId}`
                : 'Unassigned',
              ...(input.assigneeUserId ? { assigneeUserId: input.assigneeUserId } : {}),
              ...(input.assigneeUserId && input.assigneeName
                ? { assigneeName: input.assigneeName }
                : {}),
            }),
          });
          break;
        case 'restore':
          next = TriageCardSchema.parse({
            ...existing,
            status: 'pending',
            skippedAt: undefined,
            updatedAt: now,
            history: appendHistory(existing.history, {
              at: now,
              kind: 'restore',
              label: 'Restored to deck',
            }),
          });
          break;
        case 'archive':
          next = TriageCardSchema.parse({
            ...existing,
            status: 'archived',
            updatedAt: now,
            history: appendHistory(existing.history, {
              at: now,
              kind: 'archive',
              label: 'Archived',
              ...(input.note ? { note: input.note } : {}),
            }),
          });
          break;
      }

      this.writeCard(next);
      db.exec('COMMIT');
      return next;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteCard(sourceKey: string): boolean {
    const result = this.db.prepare('DELETE FROM cards WHERE source_key = ?').run(sourceKey);
    return Number(result.changes) > 0;
  }

  close(): void {
    this.connection?.close();
    this.connection = undefined;
  }
}

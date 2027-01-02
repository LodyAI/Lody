import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  appendTriageHistory,
  applyTriageCardAction,
  buildTriageSourceKey,
  DEFAULT_TRIAGE_SETTINGS,
  normalizeTriageSettings,
  queryTriageDeck,
  TriageCardSchema,
  TriageSettingsSchema,
  type TriageApplyActionInput,
  type TriageAssignee,
  type TriageCard,
  type TriageGetDeckInput,
  type TriageGetDeckOutput,
  type TriageListCardsToolInput,
  type TriageListCardsToolOutput,
  type TriageSettings,
  type TriageUpdateCardToolInput,
  type TriageUpdateCardToolOutput,
  type TriageUpsertCardInput,
  type TriageUpsertCardOutput,
} from '@lody/shared/plugins/feedback-triage';

/**
 * Local SQLite persistence for `feedback-triage` (`<dataDir>/triage.sqlite`).
 *
 * Invariants:
 * - Single generation ownership: once `close()` succeeds, further DB access
 *   throws rather than resurrecting an unowned handle.
 * - All writes serialize via `BEGIN IMMEDIATE` under WAL + `busy_timeout = 5000`.
 * - Corrupt rows are skipped on read; corrupt/missing settings fall back to
 *   `DEFAULT_TRIAGE_SETTINGS`.
 */

function parseCardRow(raw: unknown): TriageCard | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = TriageCardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function buildAssignee(
  userId: string | undefined,
  name: string | undefined
): TriageAssignee | undefined {
  if (!userId) return undefined;
  return name ? { userId, name } : { userId };
}

export class FeedbackTriageStore {
  private connection?: DatabaseSync;
  private closed = false;

  constructor(private readonly dataDir: string) {}

  private get db(): DatabaseSync {
    if (this.closed) {
      throw new Error('FeedbackTriageStore is closed');
    }
    if (!this.connection) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(join(this.dataDir, 'triage.sqlite'));
      try {
        db.exec(`
          PRAGMA busy_timeout = 5000;
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS cards (
            source_key TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            payload TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_cards_updated ON cards(updated_at DESC);
          CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
      } catch (error) {
        try {
          db.close();
        } catch {
          // Preserve the initialization error.
        }
        throw error;
      }
      this.connection = db;
    }
    return this.connection;
  }

  private transaction<T>(work: (db: DatabaseSync) => T): T {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite may have already rolled back on disk/constraint error.
      }
      throw error;
    }
  }

  private readCard(sourceKey: string): TriageCard | null {
    const row = this.db.prepare('SELECT payload FROM cards WHERE source_key = ?').get(sourceKey) as
      | { payload?: string }
      | undefined;
    return parseCardRow(row?.payload);
  }

  private readAllCards(): TriageCard[] {
    const rows = this.db
      .prepare('SELECT payload FROM cards ORDER BY updated_at DESC')
      .all() as Array<{ payload?: string }>;
    return rows
      .map((row) => parseCardRow(row.payload))
      .filter((card): card is TriageCard => card !== null);
  }

  private writeCard(card: TriageCard): TriageCard {
    const validated = TriageCardSchema.parse(card);
    this.db
      .prepare(
        `INSERT INTO cards (source_key, updated_at, payload) VALUES (?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           updated_at = excluded.updated_at,
           payload = excluded.payload`
      )
      .run(validated.sourceKey, validated.updatedAt, JSON.stringify(validated));
    return validated;
  }

  getSettings(): TriageSettings {
    const row = this.db.prepare('SELECT payload FROM settings WHERE id = 1').get() as
      | { payload?: string }
      | undefined;
    if (!row?.payload) return DEFAULT_TRIAGE_SETTINGS;
    try {
      const parsed = TriageSettingsSchema.safeParse(JSON.parse(row.payload));
      return parsed.success ? normalizeTriageSettings(parsed.data) : DEFAULT_TRIAGE_SETTINGS;
    } catch {
      return DEFAULT_TRIAGE_SETTINGS;
    }
  }

  saveSettings(input: TriageSettings, now = Date.now()): TriageSettings {
    const normalized = normalizeTriageSettings(input);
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
    const inputAssignee = buildAssignee(input.assigneeUserId, input.assigneeName);

    return this.transaction(() => {
      const existing = this.readCard(sourceKey);
      if (existing) {
        if (!input.overwrite) {
          return { created: false, deduplicated: true, sourceKey, card: existing };
        }
        const nextSuggestedAction = input.suggestedAction ?? existing.suggestedAction;
        const nextSuggestedReason =
          input.suggestedReason !== undefined
            ? input.suggestedReason
            : nextSuggestedAction
              ? existing.suggestedReason
              : undefined;
        const refreshed = this.writeCard({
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
          ...(nextSuggestedAction ? { suggestedAction: nextSuggestedAction } : {}),
          ...(nextSuggestedReason ? { suggestedReason: nextSuggestedReason } : {}),
          rawExcerpt: input.rawExcerpt ?? existing.rawExcerpt,
          assignee: inputAssignee ?? existing.assignee,
          updatedAt: now,
          history: appendTriageHistory(existing.history, {
            at: now,
            kind: 'updated',
            label: 'Analysis refreshed',
            ...(meta?.createdBySessionId ? { sessionId: meta.createdBySessionId } : {}),
          }),
        });
        return { created: false, deduplicated: false, sourceKey, card: refreshed };
      }

      const created = this.writeCard({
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
        ...(inputAssignee ? { assignee: inputAssignee } : {}),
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
      return { created: true, deduplicated: false, sourceKey, card: created };
    });
  }

  listCardsForTool(input: TriageListCardsToolInput): TriageListCardsToolOutput {
    const allCards = this.readAllCards();
    const filtered = allCards.filter((card) => {
      if (input.status && card.status !== input.status) return false;
      if (input.sourceKind && card.sourceKind !== input.sourceKind) return false;
      if (input.assigneeUserId && card.assignee?.userId !== input.assigneeUserId) return false;
      return true;
    });
    const limit = input.limit ?? 100;
    return {
      total: filtered.length,
      // Always unfiltered and uncapped so intake agents deduplicate against every stored card.
      sourceKeys: allCards.map((card) => card.sourceKey),
      items: filtered.slice(0, limit).map((card) => ({
        sourceKey: card.sourceKey,
        sourceKind: card.sourceKind,
        sourceId: card.sourceId,
        ...(card.repo ? { repo: card.repo } : {}),
        title: card.title,
        status: card.status,
        ...(card.priority ? { priority: card.priority } : {}),
        ...(card.assignee ? { assignee: card.assignee } : {}),
        updatedAt: card.updatedAt,
      })),
    };
  }

  updateCardForTool(
    input: TriageUpdateCardToolInput,
    meta?: { sessionId?: string; now?: number }
  ): TriageUpdateCardToolOutput {
    const now = meta?.now ?? Date.now();
    return this.transaction(() => {
      const existing = this.readCard(input.sourceKey);
      if (!existing) return { updated: false, card: null };

      let nextAssignee: TriageAssignee | undefined;
      if (input.assigneeUserId === undefined) {
        nextAssignee = existing.assignee;
      } else if (input.assigneeUserId === null) {
        nextAssignee = undefined;
      } else {
        // Switching to a different user must never retain the previous user's display name.
        const name =
          input.assigneeName !== undefined
            ? (input.assigneeName ?? undefined)
            : existing.assignee?.userId === input.assigneeUserId
              ? existing.assignee.name
              : undefined;
        nextAssignee = buildAssignee(input.assigneeUserId, name);
      }

      let candidate: TriageCard = existing;
      if (input.status && input.status !== existing.status) {
        candidate = applyTriageCardAction(
          existing,
          input.status === 'skipped'
            ? { kind: 'skip', sourceKey: existing.sourceKey }
            : input.status === 'archived'
              ? { kind: 'archive', sourceKey: existing.sourceKey }
              : { kind: 'restore', sourceKey: existing.sourceKey },
          now
        );
      }

      const updated = this.writeCard({
        ...candidate,
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.background !== undefined ? { background: input.background } : {}),
        ...(input.nextSteps !== undefined ? { nextSteps: input.nextSteps } : {}),
        assignee: nextAssignee,
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: 'updated',
          label: input.status ? `Status → ${input.status}` : 'Card updated',
          ...(input.note ? { note: input.note } : {}),
          ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
        }),
      });
      return { updated: true, card: updated };
    });
  }

  getDeck(input: TriageGetDeckInput): TriageGetDeckOutput {
    return queryTriageDeck(this.readAllCards(), input, this.getSettings());
  }

  applyAction(input: TriageApplyActionInput, now = Date.now()): TriageCard {
    return this.transaction(() => {
      const existing = this.readCard(input.sourceKey);
      if (!existing) throw new Error(`Card not found: ${input.sourceKey}`);
      return this.writeCard(applyTriageCardAction(existing, input, now));
    });
  }

  deleteCard(sourceKey: string): boolean {
    const result = this.db.prepare('DELETE FROM cards WHERE source_key = ?').run(sourceKey);
    return Number(result.changes) > 0;
  }

  close(): void {
    const connection = this.connection;
    if (connection) {
      connection.close();
      this.connection = undefined;
    }
    this.closed = true;
  }
}

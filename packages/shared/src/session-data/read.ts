import { normalizeSessionTurnInputConfig } from '../message-schemas';
import type { SessionEntry } from './domain';
import type { SessionHistoryReader } from './types';
import type { SessionTurn } from './domain';

/** Read newest directory pages first, materializing only matching turn bodies. */
export async function readLatestTurn(
  reader: SessionHistoryReader,
  role: SessionTurn['role']
): Promise<SessionTurn | undefined> {
  const pageSize = 40;
  let page =
    reader.readLatestDirectoryPage && reader.readOlderDirectoryPage
      ? await reader.readLatestDirectoryPage(pageSize)
      : undefined;
  let rows = page?.rows ?? (await reader.readDirectory(0, await reader.count()));
  for (;;) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row?.turnId || row.scalars?.role !== role) continue;
      const read = await reader.readTurn(row.turnId);
      if (read.state === 'ready' && read.turn.role === role) return read.turn;
    }
    if (
      page === undefined ||
      !page.hasMoreOlder ||
      page.cursor === null ||
      page.cursor.length === 0 ||
      reader.readOlderDirectoryPage === undefined
    )
      return undefined;
    page = await reader.readOlderDirectoryPage(page.cursor, pageSize);
    rows = page.rows;
  }
}

/** Find the newest attributed user turn through bounded directory observations. */
export async function readLatestUserId(reader: SessionHistoryReader): Promise<string | undefined> {
  const limit = 40;
  let page =
    reader.readLatestDirectoryPage && reader.readOlderDirectoryPage
      ? await reader.readLatestDirectoryPage(limit)
      : undefined;
  let rows = page?.rows ?? (await reader.readDirectory(0, await reader.count()));
  for (;;) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row?.turnId || row.scalars?.role !== 'user') continue;
      if (typeof row.userId === 'string' && row.userId.trim()) return row.userId;
      if (row.metadataVersion !== 1) {
        const read = await reader.readTurn(row.turnId);
        if (
          read.state === 'ready' &&
          typeof read.turn.userId === 'string' &&
          read.turn.userId.trim()
        )
          return read.turn.userId;
      }
    }
    if (!page?.hasMoreOlder || !page.cursor || !reader.readOlderDirectoryPage) return undefined;
    page = await reader.readOlderDirectoryPage(page.cursor, limit);
    rows = page.rows;
  }
}

/** Read identity, state and configuration from one metadata observation. */
export async function readSessionHistoryMetadata(
  reader: Pick<SessionHistoryReader, 'readDirectory' | 'readMetadata'>
): Promise<import('./domain').SessionHistoryMetadata[]> {
  if (reader.readMetadata) return [...(await reader.readMetadata())];
  const rows = await reader.readDirectory(0, Number.MAX_SAFE_INTEGER);
  return rows.flatMap((row) =>
    row.scalars
      ? [
          {
            ...row.scalars,
            inputConfig: (() => {
              try {
                return normalizeSessionTurnInputConfig(row.inputConfig);
              } catch {
                return undefined;
              }
            })(),
            ...(row.userId !== undefined ? { userId: row.userId } : {}),
            ...(row.scheduleRun !== undefined ? { scheduleRun: row.scheduleRun } : {}),
          },
        ]
      : []
  );
}

/** Legacy business projection. Keep the authoritative readAll/snapshot unchanged
 * for export and hashes; dispatch consumers normalize their input configuration.
 * Invalid raw slots are skipped here, never removed from stored history. */
export function readSessionHistory(reader: { readAll(): readonly unknown[] }): SessionEntry[] {
  const snapshot = reader.readAll();
  return snapshot
    .filter(
      (entry): entry is SessionEntry =>
        Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    )
    .map((entry) => ({
      ...entry,
      inputConfig: (() => {
        try {
          return normalizeSessionTurnInputConfig(entry.inputConfig);
        } catch {
          return undefined;
        }
      })(),
    }));
}

/** Stable reply identities emitted by the Node and Rust execution owners. */
export function assistantTurnIdCandidates(inputId: string): readonly string[] {
  return [`assistant:${inputId}`, `assistant-${inputId}`];
}

/** Adapter-side selection for a consistent output observation. `scalars` never
 * reads items; only the selected assistant (and failure notices) needs a body. */
export function selectTurnOutput(
  count: number,
  userTurnId: string,
  scalars: (index: number) => import('./domain').SessionDirectoryScalars | undefined,
  body: (index: number) => SessionEntry | undefined
): SessionEntry[] {
  // Across writers a reply can sort before its input. Keep the existing
  // first-following choice when both are present and load only the winner.
  let earlier: number | undefined;
  for (let i = 0; i < count; i++) {
    const user = scalars(i);
    if (
      user?.role === 'assistant' &&
      user.userTurnId === userTurnId &&
      assistantTurnIdCandidates(userTurnId).includes(user.id)
    )
      earlier ??= i;
    if (user?.id !== userTurnId || user.role !== 'user') continue;
    const selected: SessionEntry[] = [{ ...user, role: 'user', items: [], fileDiff: [] }];
    let assistantFound = false;
    for (let j = i + 1; j < count; j++) {
      const row = scalars(j);
      const assistant =
        !assistantFound && row?.role === 'assistant' && row.userTurnId === userTurnId;
      if (assistant || (user.status === 'failed' && row?.role === 'system')) {
        const turn = body(j);
        if (turn) selected.push(turn);
        if (assistant) assistantFound = true;
      }
      if (assistantFound && user.status !== 'failed') break;
    }
    if (!assistantFound && earlier !== undefined) {
      const reply = body(earlier);
      if (reply) selected.splice(1, 0, reply);
    }
    return selected;
  }
  return [];
}

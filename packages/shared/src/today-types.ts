import type { WorkspaceId } from './ids';
import { LODY_PROTOCOLS } from './session-link-schemes.mjs';
import type { TodayNodeId } from './today-outline';

/**
 * Today outline page identity: one Loro document per member per day.
 * Behavior: specs/today-outline.md (Data ownership).
 *
 * The user id is always `encodeURIComponent`-encoded so local ids such as
 * `local:…` cannot add segments to the Stream id. The date is the fixed-length
 * suffix, so parsing never depends on characters inside the user id.
 */
export const TODAY_DOC_PREFIX = 'today-';
export const LORO_TODAY_STREAM_SEGMENT = 'td';

export type TodayDate = string & { readonly __todayDate: unique symbol };
export type TodayDocId = string & { readonly __todayDocId: unique symbol };
export type TodayFocus = 'day' | TodayNodeId;

const TODAY_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TODAY_DATE_LENGTH = 10;

/** A real calendar date in `YYYY-MM-DD` form, or null. */
export function parseTodayDate(value: string): TodayDate | null {
  const match = TODAY_DATE_PATTERN.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return value as TodayDate;
}

export const encodeTodayUserId = (userId: string): string => encodeURIComponent(userId);

export function getTodayDocIdPrefix(userId: string): string {
  return `${TODAY_DOC_PREFIX}${encodeTodayUserId(userId)}-`;
}

export function getTodayDocId(userId: string, date: TodayDate): TodayDocId {
  if (!userId) throw new Error('Today page id requires a user id');
  return `${getTodayDocIdPrefix(userId)}${date}` as TodayDocId;
}

export function parseTodayDocId(docId: string): { userId: string; date: TodayDate } | null {
  if (!docId.startsWith(TODAY_DOC_PREFIX)) return null;
  const rest = docId.slice(TODAY_DOC_PREFIX.length);
  if (rest.length < TODAY_DATE_LENGTH + 2) return null;
  const date = parseTodayDate(rest.slice(-TODAY_DATE_LENGTH));
  if (!date || rest.at(-TODAY_DATE_LENGTH - 1) !== '-') return null;
  const encodedUser = rest.slice(0, -TODAY_DATE_LENGTH - 1);
  let userId: string;
  try {
    userId = decodeURIComponent(encodedUser);
  } catch {
    return null;
  }
  // Exactly one docId per user: reject non-canonical encodings.
  if (!userId || encodeTodayUserId(userId) !== encodedUser) return null;
  return { userId, date };
}

/** Prefix scans also match longer user ids (`abc` vs `abc-def`); check exactly. */
export function isTodayDocOfUser(docId: string, userId: string): boolean {
  return parseTodayDocId(docId)?.userId === userId;
}

export function getLoroTodayStreamId(
  workspaceId: WorkspaceId,
  userId: string,
  date: TodayDate
): string {
  return `${workspaceId}:${LORO_TODAY_STREAM_SEGMENT}:${encodeTodayUserId(userId)}:${date}`;
}

/** Valid Today focus target: the day itself or a Loro TreeID (`<counter>@<peer>`). */
export const TODAY_FOCUS_PATTERN = /^(day|\d+@\d+)$/;

export function parseTodayFocus(value: string): TodayFocus | null {
  return TODAY_FOCUS_PATTERN.test(value) ? (value as TodayFocus) : null;
}

/** `lody://today/<userId>/<date>?workspace=<id>[&focus=<focus>]`: a member's page or focused node. */
export function buildTodayLink(
  workspaceId: string,
  userId: string,
  date: TodayDate,
  focus?: TodayFocus
): string {
  const base = `${LODY_PROTOCOLS.resource}://today/${encodeTodayUserId(userId)}/${date}?workspace=${encodeURIComponent(workspaceId)}`;
  if (focus === undefined) return base;
  if (!parseTodayFocus(focus)) {
    throw new Error(`Invalid Today focus target: ${focus}`);
  }
  return `${base}&focus=${encodeURIComponent(focus)}`;
}

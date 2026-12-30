import { resolveFeaturedReviewYear } from './policy';

const STORAGE_KEY = 'lody:since-you-came:notes:v1';
export const NOTE_MAX_LENGTH = 60;

export type YearNote = { readonly text: string; readonly writtenAt: number };
type Notes = Record<string, readonly YearNote[]>;

/**
 * By season, not by 365 days: the story is only open in December and January, so next year's
 * visit can fall days short of a full year, and an unarrived note is there to be overwritten.
 */
const hasArrived = (note: YearNote, now: number): boolean =>
  resolveFeaturedReviewYear(new Date(note.writtenAt)) < resolveFeaturedReviewYear(new Date(now));

function readAll(): Notes {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Notes) : {};
  } catch {
    return {};
  }
}

function readFor(owner: string): YearNote[] {
  const notes = readAll()[owner];
  if (!Array.isArray(notes)) return [];
  return notes.filter(
    (note): note is YearNote => typeof note?.text === 'string' && Number.isFinite(note.writtenAt)
  );
}

/** What is still sealed, and what a past self wrote in an earlier season. */
export function readYearNotes(
  owner: string,
  now: number
): { readonly sealed: YearNote | null; readonly arrived: YearNote | null } {
  const notes = readFor(owner);
  return {
    sealed: notes.findLast((note) => !hasArrived(note, now)) ?? null,
    arrived: notes.findLast((note) => hasArrived(note, now)) ?? null,
  };
}

/** Keeps every note that has arrived; the sealed one is replaced, or taken back when empty. */
export function writeYearNote(owner: string, text: string, now: number): boolean {
  const arrived = readFor(owner).filter((note) => hasArrived(note, now));
  const words = text.trim().slice(0, NOTE_MAX_LENGTH);
  const next = words ? [...arrived, { text: words, writtenAt: now }] : arrived;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [owner]: next }));
    return true;
  } catch {
    return false;
  }
}

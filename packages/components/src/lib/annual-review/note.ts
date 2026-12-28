const STORAGE_KEY = 'lody:since-you-came:notes:v1';
export const NOTE_MAX_LENGTH = 60;

export type YearNote = { readonly text: string; readonly writtenAt: number };
type Notes = Record<string, readonly YearNote[]>;

const oneYearAfter = (ms: number): number => {
  const at = new Date(ms);
  at.setFullYear(at.getFullYear() + 1);
  return at.getTime();
};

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

/** What is still sealed, and what a past self wrote at least a year ago. */
export function readYearNotes(
  owner: string,
  now: number
): { readonly sealed: YearNote | null; readonly arrived: YearNote | null } {
  const notes = readFor(owner);
  return {
    sealed: notes.findLast((note) => oneYearAfter(note.writtenAt) > now) ?? null,
    arrived: notes.findLast((note) => oneYearAfter(note.writtenAt) <= now) ?? null,
  };
}

/** Keeps every note that has arrived; the sealed one is replaced, or taken back when empty. */
export function writeYearNote(owner: string, text: string, now: number): boolean {
  const arrived = readFor(owner).filter((note) => oneYearAfter(note.writtenAt) <= now);
  const words = text.trim().slice(0, NOTE_MAX_LENGTH);
  const next = words ? [...arrived, { text: words, writtenAt: now }] : arrived;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [owner]: next }));
    return true;
  } catch {
    return false;
  }
}

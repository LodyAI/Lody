import { scoreFuzzy } from '@lody/views/mentions/fuzzy';

export type SlashMatchFields = {
  /** The canonical text committed to the composer, without the slash. */
  token: string;
  name?: string;
  description?: string;
};

export type SlashMatchRank = {
  /** Exact, prefix, word prefix, substring, fuzzy, description. */
  tier: number;
  /** Canonical token wins a tie against a display name. */
  field: number;
  position: number;
  gaps: number;
  extraLength: number;
  fuzzyScore: number;
};

const WORD_BOUNDARY_CHARS = new Set([' ', '\t', '\n', '\r', '-', '_', '/', ':', '.']);

export function cleanSlashSearchTerm(value: string): string {
  return value.trim().replace(/^[/、]+/, '');
}

export function normalizeSlashSearchTerm(value: string): string {
  return cleanSlashSearchTerm(value).toLowerCase();
}

export function compareSlashMatchRanks(a: SlashMatchRank, b: SlashMatchRank): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 4) {
    return (
      b.fuzzyScore - a.fuzzyScore ||
      a.field - b.field ||
      a.position - b.position ||
      a.gaps - b.gaps ||
      a.extraLength - b.extraLength
    );
  }
  return (
    a.field - b.field ||
    a.position - b.position ||
    b.fuzzyScore - a.fuzzyScore ||
    a.gaps - b.gaps ||
    a.extraLength - b.extraLength
  );
}

function findWordPrefixIndex(text: string, term: string): number {
  for (let index = 1; index < text.length; index += 1) {
    if (WORD_BOUNDARY_CHARS.has(text[index - 1] ?? '') && text.startsWith(term, index)) {
      return index;
    }
  }
  return -1;
}

export function scoreSlashFuzzy(
  target: string,
  rawQuery: string,
  normalizedTerm: string
): { fuzzyScore: number; position: number; gaps: number } | null {
  const targetLower = target.toLowerCase();
  const fuzzyTarget = target.length === targetLower.length ? target : targetLower;
  const fuzzyQuery = rawQuery.length === normalizedTerm.length ? rawQuery : normalizedTerm;
  const [fuzzyScore, positions] = scoreFuzzy(fuzzyTarget, fuzzyQuery, normalizedTerm, true);
  if (fuzzyScore <= 0 || positions.length === 0) return null;
  const position = positions[0]!;
  let gaps = 0;
  for (let index = 1; index < positions.length; index += 1) {
    gaps += positions[index]! - positions[index - 1]! - 1;
  }
  return { fuzzyScore, position, gaps };
}

function rankName(
  text: string | undefined,
  rawQuery: string,
  normalizedTerm: string,
  field: number
): SlashMatchRank | null {
  const cleanedOriginal = text?.trim().replace(/^\/+/, '');
  if (!cleanedOriginal) return null;
  const normalized = cleanedOriginal.toLowerCase();
  const extraLength = normalized.length - normalizedTerm.length;
  if (normalized === normalizedTerm) {
    const fuzzy = scoreSlashFuzzy(cleanedOriginal, rawQuery, normalizedTerm);
    return {
      tier: 0,
      field,
      position: 0,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  if (normalized.startsWith(normalizedTerm)) {
    const fuzzy = scoreSlashFuzzy(cleanedOriginal, rawQuery, normalizedTerm);
    return {
      tier: 1,
      field,
      position: 0,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  const wordIndex = findWordPrefixIndex(normalized, normalizedTerm);
  if (wordIndex !== -1) {
    const fuzzy = scoreSlashFuzzy(cleanedOriginal, rawQuery, normalizedTerm);
    return {
      tier: 2,
      field,
      position: wordIndex,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  const substringIndex = normalized.indexOf(normalizedTerm);
  if (substringIndex !== -1) {
    const fuzzy = scoreSlashFuzzy(cleanedOriginal, rawQuery, normalizedTerm);
    return {
      tier: 3,
      field,
      position: substringIndex,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  const fuzzy = scoreSlashFuzzy(cleanedOriginal, rawQuery, normalizedTerm);
  return fuzzy ? { tier: 4, field, ...fuzzy, extraLength } : null;
}

/** One ranking contract for Agent Commands and Prompt Shortcuts. */
export function rankSlashMatch(
  fields: SlashMatchFields,
  searchTerm: string
): SlashMatchRank | null {
  const rawQuery = cleanSlashSearchTerm(searchTerm);
  const term = rawQuery.toLowerCase();
  if (!term) return { tier: 0, field: 0, position: 0, gaps: 0, extraLength: 0, fuzzyScore: 0 };
  const matches = [
    rankName(fields.token, rawQuery, term, 0),
    rankName(fields.name, rawQuery, term, 1),
  ];
  const description = fields.description?.trim().toLowerCase();
  const descriptionIndex = description?.indexOf(term) ?? -1;
  if (description && descriptionIndex !== -1) {
    matches.push({
      tier: 5,
      field: 2,
      position: descriptionIndex,
      gaps: 0,
      extraLength: description.length - term.length,
      fuzzyScore: 0,
    });
  }
  return (
    matches
      .filter((match): match is SlashMatchRank => match !== null)
      .sort(compareSlashMatchRanks)[0] ?? null
  );
}

export function rankSlashItems<T>(
  items: readonly T[],
  searchTerm: string,
  fields: (item: T) => SlashMatchFields,
  limit = 50
): Array<{ item: T; rank: SlashMatchRank }> {
  const term = normalizeSlashSearchTerm(searchTerm);
  return items
    .map((item, index) => ({ item, index, rank: rankSlashMatch(fields(item), searchTerm) }))
    .filter(
      (entry): entry is { item: T; index: number; rank: SlashMatchRank } => entry.rank !== null
    )
    .sort((a, b) => (term ? compareSlashMatchRanks(a.rank, b.rank) : 0) || a.index - b.index)
    .slice(0, limit)
    .map(({ item, rank }) => ({ item, rank }));
}

export function sortRankedSlashItems<
  T extends {
    rank: SlashMatchRank;
    disabled?: boolean;
    token: string;
    id: string;
  },
>(items: readonly T[], limit = 50): T[] {
  return [...items]
    .sort(
      (a, b) =>
        Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)) ||
        compareSlashMatchRanks(a.rank, b.rank) ||
        a.token.localeCompare(b.token) ||
        a.id.localeCompare(b.id)
    )
    .slice(0, limit);
}

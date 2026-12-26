/** Quoted text inside one rendered text item of a message. */
export interface QuotePassage {
  itemIndex: number;
  /** Non-whitespace characters rendered before the quoted text. */
  start: number;
  /** The quoted rendered text without whitespace; verifies the position. */
  text: string;
}

/** Where a quote was taken from: always one message. Local to the device's draft, never sent. */
export interface QuoteSource {
  messageId: string;
  passages: readonly [QuotePassage, ...QuotePassage[]];
}

const isOffset = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

export function parseQuoteSource(value: unknown): QuoteSource | undefined {
  const source = value as Partial<QuoteSource> | null | undefined;
  if (typeof source?.messageId !== 'string') return undefined;
  if (!Array.isArray(source.passages) || source.passages.length === 0) return undefined;
  const valid = source.passages.every(
    (passage: Partial<QuotePassage> | null) =>
      isOffset(passage?.itemIndex) &&
      isOffset(passage.start) &&
      typeof passage.text === 'string' &&
      passage.text.length > 0
  );
  return valid ? (source as QuoteSource) : undefined;
}

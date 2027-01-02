import type { MessageContent } from './ai';
import { LODY_INTERNAL_PROMPT_SCAN_TAIL, sanitizeLodyInternalInstructions } from './goal';
import { isDraft, original } from 'immer';

type StreamText = Extract<MessageContent, { type: 'text' | 'thought' }>;
type TextAnalysis = {
  source: string;
  clean: boolean;
  tags: boolean;
  closes: boolean;
  tail: string;
};
const textAnalysis = new WeakMap<object, TextAnalysis>();
const textTailLength = Math.max(LODY_INTERNAL_PROMPT_SCAN_TAIL, '<proposed_plan>'.length - 1);
const containsAssistantTags = (text: string) =>
  text.includes('<thinking>') || text.includes('<proposed_plan>');
const containsClosingTags = (text: string) =>
  text.includes('</thinking>') || text.includes('</proposed_plan>');
const analyzeText = (item: StreamText): TextAnalysis => {
  const key = isDraft(item) ? (original(item) ?? item) : item;
  const cached = textAnalysis.get(key);
  if (cached?.source === item.text) return cached;
  const analysis = {
    source: item.text,
    clean: sanitizeLodyInternalInstructions(item.text) === item.text,
    tags: containsAssistantTags(item.text),
    closes: containsClosingTags(item.text),
    tail: item.text.slice(-textTailLength),
  };
  textAnalysis.set(key, analysis);
  return analysis;
};

export const mergeHistoryStreamText = (item: StreamText, delta: string) => {
  // Malformed stored fields retain the old reducer's repair/refusal behavior.
  if (typeof item.text !== 'string') {
    // Runtime history can predate the declared schema. Retain its existing JS
    // coercion/refusal path rather than silently converting malformed values.
    const stored = item.text as string;
    const merged = !stored || delta.startsWith(stored) ? delta : stored + delta;
    return { item: { ...item, text: sanitizeLodyInternalInstructions(merged) }, suffix: undefined };
  }
  const prior = analyzeText(item);
  const merged = item.text + delta;
  const boundary = prior.tail + delta;
  const clean = prior.clean && sanitizeLodyInternalInstructions(boundary) === boundary;
  const text = clean ? merged : sanitizeLodyInternalInstructions(merged);
  const next: StreamText = { ...item, text };
  if (clean)
    textAnalysis.set(next, {
      source: text,
      clean: true,
      tags: prior.tags || containsAssistantTags(boundary),
      closes: prior.closes || containsClosingTags(boundary),
      tail: boundary.slice(-textTailLength),
    });
  return { item: next, suffix: clean ? delta : undefined };
};

export const hasAssistantTextTags = (item: StreamText): boolean => {
  const analysis = analyzeText(item);
  // Both existing structural parsers require a complete closing delimiter.
  return analysis.tags && analysis.closes;
};

/** Validation changes object identity, never the already checked string's bytes. */
export function inheritHistoryStreamText(input: unknown, parsed: unknown): void {
  if (!input || !parsed || typeof input !== 'object' || typeof parsed !== 'object') return;
  const source = isDraft(input) ? (original(input) ?? input) : input;
  const analysis = textAnalysis.get(source);
  if (analysis && 'text' in parsed && parsed.text === analysis.source)
    textAnalysis.set(parsed, analysis);
}

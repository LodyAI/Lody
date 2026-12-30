export const escapeJsonForXmlTag = (json: string): string => json.replace(/</g, '\\u003c');

export const escapeXmlTagNames = (text: string, tagPattern: RegExp): string =>
  text.replace(tagPattern, '&lt;$1$2');

export const sanitizeEnvelopeHeaderLine = (
  value: string | undefined,
  maxLen: number
): string | undefined => {
  const collapsed = value?.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
};

export const formatJsonTagEnvelope = (tag: string, payload: unknown): string =>
  `<${tag}>${escapeJsonForXmlTag(JSON.stringify(payload))}</${tag}>`;

export function parseJsonTagEnvelope(text: string, tag: string): unknown | null {
  if (!text) return null;
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  if (end === -1) return null;
  try {
    return JSON.parse(text.slice(start + open.length, end)) as unknown;
  } catch {
    return null;
  }
}

export function parseKvTagHeader(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('<')) continue;
    const sep = line.indexOf(':');
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (key && val) fields.set(key, val);
  }
  return fields;
}

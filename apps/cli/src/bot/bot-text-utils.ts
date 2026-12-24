import { normalizeSessionTurnInputConfig } from '@lody/shared';
import type { SessionTurn } from '@lody/shared/session-data';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function truncatePlainText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function extractTurnPlainText(
  turn: SessionTurn,
  options?: { readonly separator?: string; readonly fallbackToInputConfig?: boolean }
): string {
  const parts: string[] = [];
  for (const item of turn.items ?? []) {
    if (!isRecord(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0) {
      parts.push(item.text.trim());
    }
  }
  if (parts.length > 0) return parts.join(options?.separator ?? '\n');
  if (options?.fallbackToInputConfig ?? turn.role === 'user') {
    return normalizeSessionTurnInputConfig(turn.inputConfig)?.prompt?.trim() ?? '';
  }
  return '';
}

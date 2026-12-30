import { isValidLoroStreamsResourceId, isValidLoroStreamsSpaceId } from './loro-streams-routing';
import {
  BOT_INBOX_RETENTION_LIMIT,
  normalizeBotInboxCardDoc,
  selectPrunableBotInboxCardIds,
  type BotInboxCardDoc,
} from './bot-inbox';
import type { BotFlockReadable, BotFlockScanRow, BotFlockWritable } from './bot-flock';
import type { WorkspaceId } from './ids';

export const BOT_INBOX_FLOCK_STREAM_SEGMENT = 'bi';

export type BotInboxCardKey = ['card', string];

export const botInboxFlockKeys = {
  card: (cardId: string): BotInboxCardKey => ['card', cardId],
} as const;

const base64urlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const base64urlLookup = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < base64urlAlphabet.length; index += 1) {
    table[base64urlAlphabet.charCodeAt(index)] = index;
  }
  return table;
})();
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const encodedKeyPattern = /^[A-Za-z0-9_-]{1,320}$/;

const encodeUserKey = (userKey: string): string => {
  const bytes = utf8Encoder.encode(userKey.trim());
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]!;
    const has1 = index + 1 < bytes.length;
    const has2 = index + 2 < bytes.length;
    const b1 = has1 ? bytes[index + 1]! : 0;
    const b2 = has2 ? bytes[index + 2]! : 0;
    out += base64urlAlphabet[b0 >> 2];
    out += base64urlAlphabet[((b0 & 3) << 4) | (b1 >> 4)];
    if (has1) out += base64urlAlphabet[((b1 & 15) << 2) | (b2 >> 6)];
    if (has2) out += base64urlAlphabet[b2 & 63];
  }
  return out;
};

const decodeUserKey = (key: string): string | null => {
  if (!encodedKeyPattern.test(key) || key.length % 4 === 1) return null;
  const byteLength = Math.floor((key.length * 3) / 4);
  const bytes = new Uint8Array(byteLength);
  let outIndex = 0;
  for (let index = 0; index < key.length; index += 4) {
    const c0 = key.charCodeAt(index);
    const c1 = key.charCodeAt(index + 1);
    const v0 = c0 < 128 ? base64urlLookup[c0]! : -1;
    const v1 = c1 < 128 ? base64urlLookup[c1]! : -1;
    if (v0 < 0 || v1 < 0) return null;
    bytes[outIndex++] = (v0 << 2) | (v1 >> 4);
    if (index + 2 < key.length) {
      const c2 = key.charCodeAt(index + 2);
      const v2 = c2 < 128 ? base64urlLookup[c2]! : -1;
      if (v2 < 0) return null;
      bytes[outIndex++] = ((v1 & 15) << 4) | (v2 >> 2);
      if (index + 3 < key.length) {
        const c3 = key.charCodeAt(index + 3);
        const v3 = c3 < 128 ? base64urlLookup[c3]! : -1;
        if (v3 < 0) return null;
        bytes[outIndex++] = ((v2 & 3) << 6) | v3;
      }
    }
  }
  try {
    const decoded = utf8Decoder.decode(bytes).trim();
    if (!decoded || encodeUserKey(decoded) !== key) return null;
    return decoded;
  } catch {
    return null;
  }
};

export const getBotInboxFlockDocId = (workspaceId: WorkspaceId, userKey: string): string => {
  const trimmedWorkspace = workspaceId.trim();
  const trimmedUser = userKey.trim();
  if (!isValidLoroStreamsSpaceId(trimmedWorkspace)) {
    throw new Error(`invalid workspace id for Bot Inbox doc: ${workspaceId}`);
  }
  if (!trimmedUser) throw new Error('Bot Inbox doc requires a non-empty userKey');
  const encoder = encodeUserKey(trimmedUser);
  if (!encoder) throw new Error('Bot Inbox doc userKey could not be encoded');
  const docId = `${trimmedWorkspace}:${BOT_INBOX_FLOCK_STREAM_SEGMENT}:${encoder}`;
  if (!isValidLoroStreamsResourceId(docId)) {
    throw new Error(`invalid Bot Inbox Flock doc id: ${docId}`);
  }
  return docId;
};

export const parseBotInboxFlockDocId = (
  docId: string
): { readonly workspaceId: WorkspaceId; readonly userKey: string } | null => {
  if (!isValidLoroStreamsResourceId(docId)) return null;
  const firstSeparator = docId.indexOf(':');
  if (firstSeparator <= 0) return null;
  const workspaceId = docId.slice(0, firstSeparator);
  if (!isValidLoroStreamsSpaceId(workspaceId)) return null;
  const rest = docId.slice(firstSeparator + 1);
  const prefix = `${BOT_INBOX_FLOCK_STREAM_SEGMENT}:`;
  if (!rest.startsWith(prefix)) return null;
  const encoded = rest.slice(prefix.length);
  if (!encoded || encoded.includes(':')) return null;
  const userKey = decodeUserKey(encoded);
  if (!userKey) return null;
  return { workspaceId: workspaceId as WorkspaceId, userKey };
};

const jsonEqual = (left: unknown, right: unknown): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right));

const readExactRow = (
  flock: BotFlockReadable,
  key: readonly string[]
): BotFlockScanRow | undefined => {
  for (const candidate of flock.scan({ prefix: key })) {
    if (
      candidate.key.length === key.length &&
      candidate.key.every((segment, index) => segment === key[index])
    ) {
      return candidate;
    }
  }
  return undefined;
};

const parseBotInboxCardRow = (
  key: readonly unknown[],
  value: unknown
): { readonly key: BotInboxCardKey; readonly value: BotInboxCardDoc } | undefined => {
  if (key.length !== 2 || key[0] !== 'card' || typeof key[1] !== 'string') return undefined;
  const cardId = key[1].trim();
  if (!cardId) return undefined;
  const doc = normalizeBotInboxCardDoc(value, cardId);
  if (!doc || doc.id !== cardId) return undefined;
  return { key: botInboxFlockKeys.card(cardId), value: doc };
};

export const readBotInboxCardsFromFlock = (
  flock: BotFlockReadable
): Record<string, BotInboxCardDoc> => {
  const out: Record<string, BotInboxCardDoc> = {};
  for (const candidate of flock.scan({ prefix: ['card'] })) {
    const parsed = parseBotInboxCardRow(candidate.key, candidate.value);
    if (parsed) out[parsed.value.id] = parsed.value;
  }
  return out;
};

export const writeBotInboxCardToFlock = (
  flock: BotFlockWritable<BotInboxCardKey>,
  card: BotInboxCardDoc
): boolean => {
  const normalized = normalizeBotInboxCardDoc(card, card.id);
  if (!normalized) return false;
  const key = botInboxFlockKeys.card(normalized.id);
  const existing = readExactRow(flock, key);
  const previous = existing ? parseBotInboxCardRow(existing.key, existing.value) : undefined;
  if (previous && jsonEqual(previous.value, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotInboxCardFromFlock = (
  flock: BotFlockWritable<BotInboxCardKey>,
  cardId: string
): boolean => {
  const normalizedId = cardId.trim();
  if (!normalizedId) return false;
  const key = botInboxFlockKeys.card(normalizedId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotInboxCardFlockEvents = (
  previous: Readonly<Record<string, BotInboxCardDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotInboxCardDoc>> => {
  let next: Record<string, BotInboxCardDoc> | null = null;
  const mutable = (): Record<string, BotInboxCardDoc> => {
    next ??= { ...previous };
    return next;
  };
  for (const event of events) {
    if (event.key.length !== 2 || event.key[0] !== 'card' || typeof event.key[1] !== 'string') {
      continue;
    }
    const cardId = event.key[1].trim();
    if (!cardId) continue;
    const current = next ?? previous;
    const parsed =
      event.value === undefined ? undefined : parseBotInboxCardRow(event.key, event.value);
    if (!parsed) {
      if (Object.prototype.hasOwnProperty.call(current, cardId)) {
        delete mutable()[cardId];
      }
      continue;
    }
    if (!jsonEqual(current[cardId], parsed.value)) {
      mutable()[cardId] = parsed.value;
    }
  }
  return next ?? previous;
};

export const pruneBotInboxCardsInFlock = (
  flock: BotFlockWritable<BotInboxCardKey>,
  limit: number = BOT_INBOX_RETENTION_LIMIT
): string[] => {
  const cards = readBotInboxCardsFromFlock(flock);
  return selectPrunableBotInboxCardIds(cards, limit).filter((cardId) =>
    deleteBotInboxCardFromFlock(flock, cardId)
  );
};

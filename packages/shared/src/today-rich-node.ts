/**
 * Today rich node forms: code blocks, tables and images.
 * Contract: .agents/docs/today-rich-nodes.md (§1 node data, §3 image size rules,
 * §4 rendering). Every implementation (TS, Rust, iOS, Android) follows the same
 * rules; the Rust port mirrors these functions name for name.
 */

/** Stored `kind` values; a node without one is a text node. */
export type TodayBlockKind = 'code' | 'table';
export type TodayNodeKind = 'text' | TodayBlockKind;
const BLOCK_KINDS: readonly unknown[] = ['code', 'table'];
export const isTodayBlockKind = (value: unknown): value is TodayBlockKind =>
  BLOCK_KINDS.includes(value);

/** The node's block form as stored: absent for text. */
export type TodayNodeBlock = { kind: 'code'; lang: string } | { kind: 'table' };

/** `lang` is the first word of a fence info string, lowercased; at most 32 characters. */
export function normalizeTodayCodeLang(value: unknown): string {
  if (typeof value !== 'string') return '';
  const word = value.trim().split(/\s+/)[0] ?? '';
  return word.toLowerCase().slice(0, 32);
}

export function readTodayNodeBlock(kind: unknown, lang: unknown): TodayNodeBlock | undefined {
  if (kind === 'code') return { kind: 'code', lang: normalizeTodayCodeLang(lang) };
  if (kind === 'table') return { kind: 'table' };
  return undefined;
}

// ---------------------------------------------------------------------------
// Images

export const TODAY_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export type TodayImageMime = (typeof TODAY_IMAGE_MIME_TYPES)[number];
export const isTodayImageMime = (value: unknown): value is TodayImageMime =>
  (TODAY_IMAGE_MIME_TYPES as readonly unknown[]).includes(value);

/** Hard limit per image, enforced by every uploader and the service. */
export const TODAY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Still images above this, or with a side above the max side, are compressed first. */
export const TODAY_IMAGE_COMPRESS_ABOVE_BYTES = 5 * 1024 * 1024;
export const TODAY_IMAGE_MAX_SIDE = 4096;
/**
 * Pixel budget of an uploaded image: Safari's canvas area limit is 16,777,216
 * px, so every uploader stays under it. Long screenshots (one side at least 3x
 * the other) skip the side cap and only keep within this budget.
 */
export const TODAY_IMAGE_MAX_PIXELS = 16_000_000;
export const TODAY_IMAGE_LONG_RATIO = 3;
/** Absolute cap on a long screenshot's long side. */
export const TODAY_IMAGE_MAX_LONG_SIDE = 16384;
/** Quality range searched by bisection, lossy encodes only. */
export const TODAY_IMAGE_QUALITY_MIN = 0.6;
export const TODAY_IMAGE_QUALITY_MAX = 0.92;
/** Keep the original unless the re-encode saves at least this share. */
export const TODAY_IMAGE_MIN_SAVING = 0.1;
/** Uploaders accept inputs up to this size before compressing them. */
export const TODAY_IMAGE_MAX_INPUT_BYTES = 50 * 1024 * 1024;
export const TODAY_IMAGE_QUALITY = 0.85;
/** Rendered height cap before "Expand". */
export const TODAY_IMAGE_COLLAPSED_MAX_HEIGHT = 480;

/** `ta_` + 26 Crockford base32 characters (a ULID). */
export const TODAY_ASSET_ID_PATTERN = /^ta_[0-9A-HJKMNP-TV-Z]{26}$/;
export type TodayAssetId = string & { readonly __todayAssetId: unique symbol };
export const isTodayAssetId = (value: unknown): value is TodayAssetId =>
  typeof value === 'string' && TODAY_ASSET_ID_PATTERN.test(value);

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new asset id: 48-bit millisecond time then 80 random bits, as a ULID. */
export function createTodayAssetId(
  now: number = Date.now(),
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer> = (bytes) =>
    crypto.getRandomValues(bytes)
): TodayAssetId {
  let time = '';
  let rest = Math.max(0, Math.floor(now));
  for (let index = 0; index < 10; index += 1) {
    time = CROCKFORD[rest % 32]! + time;
    rest = Math.floor(rest / 32);
  }
  const bytes = random(new Uint8Array(16));
  let tail = '';
  for (let index = 0; index < 16; index += 1) tail += CROCKFORD[bytes[index]! % 32]!;
  return `ta_${time}${tail}` as TodayAssetId;
}

/**
 * The `image` value on a node's data map. Stored as one plain JSON value and
 * written whole (last writer wins), so every runtime reads it without nested
 * containers.
 */
export type TodayImageRef = {
  assetId: TodayAssetId;
  transport: 'cloud' | 'local';
  /** `transport: 'local'`: the machine whose daemon store holds the bytes. */
  machineId?: string;
  mime: TodayImageMime;
  bytes: number;
  width: number;
  height: number;
  /** CSS px the user chose; absent means auto (intrinsic width, fit to the column). */
  displayWidth?: number;
  /** Only when the user unlocked the aspect ratio. */
  displayHeight?: number;
  alt?: string;
  /** Encrypted workspaces: the encrypted attachment manifest as JSON. */
  encryption?: string;
  /** ThumbHash of the image, base64; a blurred placeholder shown before the bytes load. */
  thumbhash?: string;
};

/** A ThumbHash is at most 25 bytes: 36 base64 characters (padding included). */
const THUMBHASH_PATTERN = /^[A-Za-z0-9+/]{4,36}={0,2}$/;

const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** A stored `image` value, or undefined when it is missing or malformed (rendered as no image). */
export function readTodayImageRef(value: unknown): TodayImageRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!isTodayAssetId(record.assetId)) return undefined;
  if (record.transport !== 'cloud' && record.transport !== 'local') return undefined;
  if (record.transport === 'local' && typeof record.machineId !== 'string') return undefined;
  if (!isTodayImageMime(record.mime)) return undefined;
  if (!positiveInt(record.bytes) || !positiveInt(record.width) || !positiveInt(record.height)) {
    return undefined;
  }
  return {
    assetId: record.assetId,
    transport: record.transport,
    ...(record.transport === 'local' ? { machineId: record.machineId as string } : {}),
    mime: record.mime,
    bytes: record.bytes,
    width: record.width,
    height: record.height,
    ...(positive(record.displayWidth) ? { displayWidth: record.displayWidth } : {}),
    ...(positive(record.displayWidth) && positive(record.displayHeight)
      ? { displayHeight: record.displayHeight }
      : {}),
    ...(typeof record.alt === 'string' && record.alt ? { alt: record.alt } : {}),
    ...(typeof record.encryption === 'string' && record.encryption
      ? { encryption: record.encryption }
      : {}),
    ...(typeof record.thumbhash === 'string' && THUMBHASH_PATTERN.test(record.thumbhash)
      ? { thumbhash: record.thumbhash }
      : {}),
  };
}

export type TodayImageUploadPlan =
  | { action: 'upload' }
  | {
      action: 'compress';
      width: number;
      height: number;
      maxBytes: number;
      /** Try a lossless encode (PNG, or lossless WebP) at this size first: screenshots keep crisp text. */
      losslessFirst: boolean;
      quality: { min: number; max: number };
    }
  | { action: 'reject'; reason: 'unsupported-type' | 'too-large' };

/**
 * What an uploader does with a picked image before upload (§3). Compressing:
 * apply EXIF orientation, convert to sRGB and drop metadata; scale to the plan
 * size; if `losslessFirst`, keep a lossless encode that fits `maxBytes`;
 * otherwise bisect lossy quality in `quality` (WebP where the platform can
 * encode it, checked on the output type, else JPEG); if the lowest quality
 * still exceeds `maxBytes`, scale by 0.85 and repeat. Upload the original
 * instead when it is within the hard limit and the result saves less than
 * `TODAY_IMAGE_MIN_SAVING`. Animated GIFs are never re-encoded.
 */
export function planTodayImageUpload(input: {
  mime: string;
  bytes: number;
  width: number;
  height: number;
  animated?: boolean;
}): TodayImageUploadPlan {
  if (!isTodayImageMime(input.mime)) return { action: 'reject', reason: 'unsupported-type' };
  if (input.bytes > TODAY_IMAGE_MAX_INPUT_BYTES) return { action: 'reject', reason: 'too-large' };
  if (input.mime === 'image/gif' && input.animated !== false) {
    return input.bytes <= TODAY_IMAGE_MAX_BYTES
      ? { action: 'upload' }
      : { action: 'reject', reason: 'too-large' };
  }
  const long = Math.max(input.width, input.height);
  const short = Math.max(1, Math.min(input.width, input.height));
  const pixels = input.width * input.height;
  const isLong = long / short >= TODAY_IMAGE_LONG_RATIO;
  const sideScale = isLong ? TODAY_IMAGE_MAX_LONG_SIDE / long : TODAY_IMAGE_MAX_SIDE / long;
  const scale = Math.min(1, sideScale, Math.sqrt(TODAY_IMAGE_MAX_PIXELS / pixels));
  if (scale >= 1 && input.bytes <= TODAY_IMAGE_COMPRESS_ABOVE_BYTES) return { action: 'upload' };
  return {
    action: 'compress',
    width: Math.max(1, Math.floor(input.width * scale)),
    height: Math.max(1, Math.floor(input.height * scale)),
    maxBytes: TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
    losslessFirst: input.mime === 'image/png' || input.mime === 'image/webp',
    quality: { min: TODAY_IMAGE_QUALITY_MIN, max: TODAY_IMAGE_QUALITY_MAX },
  };
}

/**
 * The box an image renders in, given the width available (§4): never wider
 * than the column, aspect kept (or the unlocked `displayHeight` scaled by the
 * same factor), height capped at 480 px until expanded.
 */
export function todayImageDisplayBox(
  image: Pick<TodayImageRef, 'width' | 'height' | 'displayWidth' | 'displayHeight'>,
  available: number,
  expanded = false
): { width: number; height: number; fullHeight: number; cropped: boolean } {
  const wanted = image.displayWidth ?? image.width;
  const width = Math.max(1, Math.min(wanted, available));
  const factor = width / wanted;
  const naturalHeight = image.displayHeight ?? (wanted * image.height) / image.width;
  const fullHeight = Math.max(1, Math.round(naturalHeight * factor));
  const cropped = !expanded && fullHeight > TODAY_IMAGE_COLLAPSED_MAX_HEIGHT;
  return {
    width: Math.round(width),
    height: cropped ? TODAY_IMAGE_COLLAPSED_MAX_HEIGHT : fullHeight,
    fullHeight,
    cropped,
  };
}

// ---------------------------------------------------------------------------
// Tables (GFM text in the node's `text`)

export type TodayTableAlign = 'left' | 'center' | 'right' | null;
export type TodayTable = { header: string[]; align: TodayTableAlign[]; rows: string[][] };

const DELIMITER_CELL = /^:?-+:?$/;

/** Split one table line into raw cells, honouring `\|` escapes. */
function splitTableLine(line: string): string[] | null {
  let body = line.trim();
  if (!body.includes('|')) return null;
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === '\\' && body[index + 1] === '|') {
      current += '\\|';
      index += 1;
    } else if (char === '|') {
      cells.push(current);
      current = '';
    } else current += char;
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

/** Raw cell markup → cell text: `\|` → `|`, `<br>` → line break. */
export function decodeTodayTableCell(raw: string): string {
  return raw.replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, '\n');
}

/** Cell text → raw cell markup. */
export function encodeTodayTableCell(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\|/g, '\\|')
    .split('\n')
    .map((line) => line.trim())
    .join('<br>');
}

/** True when `lines[index]` and `lines[index + 1]` open a GFM table. */
export function isTodayTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index] === undefined ? null : splitTableLine(lines[index]!);
  const delimiter = lines[index + 1] === undefined ? null : splitTableLine(lines[index + 1]!);
  return (
    !!header &&
    !!delimiter &&
    delimiter.length === header.length &&
    delimiter.every((cell) => DELIMITER_CELL.test(cell))
  );
}

/** A GFM table's text, or null when it is not one. Ragged rows are padded or cut to the header width. */
export function parseTodayTable(text: string): TodayTable | null {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim());
  if (lines.length < 2 || !isTodayTableStart(lines, 0)) return null;
  const header = splitTableLine(lines[0]!)!.map(decodeTodayTableCell);
  const align = splitTableLine(lines[1]!)!.map((cell): TodayTableAlign => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
  const rows: string[][] = [];
  for (const line of lines.slice(2)) {
    const cells = splitTableLine(line);
    if (!cells) break;
    const decoded = cells.map(decodeTodayTableCell).slice(0, header.length);
    while (decoded.length < header.length) decoded.push('');
    rows.push(decoded);
  }
  return { header, align, rows };
}

const DELIMITER_BY_ALIGN: Record<string, string> = {
  left: ':--',
  center: ':-:',
  right: '--:',
  none: '---',
};

/** Canonical stored form: `| a | b |` lines, one delimiter row, no trailing newline. */
export function serializeTodayTable(table: TodayTable): string {
  const width = table.header.length;
  const line = (cells: readonly string[]) => {
    const padded = Array.from({ length: width }, (_, index) => cells[index] ?? '');
    return `| ${padded.map(encodeTodayTableCell).join(' | ')} |`;
  };
  return [
    line(table.header),
    `| ${Array.from({ length: width }, (_, index) => DELIMITER_BY_ALIGN[table.align[index] ?? 'none']).join(' | ')} |`,
    ...table.rows.map(line),
  ].join('\n');
}

/** The canonical form of a table's text, or null when it is not a table. */
export function normalizeTodayTable(text: string): string | null {
  const table = parseTodayTable(text);
  return table ? serializeTodayTable(table) : null;
}

/** Replace one cell (row 0 is the header) and return the canonical text, or null when out of range. */
export function setTodayTableCell(
  text: string,
  row: number,
  col: number,
  value: string
): string | null {
  const table = parseTodayTable(text);
  if (!table || col < 0 || col >= table.header.length || row < 0 || row > table.rows.length) {
    return null;
  }
  if (row === 0) table.header[col] = value;
  else table.rows[row - 1]![col] = value;
  return serializeTodayTable(table);
}

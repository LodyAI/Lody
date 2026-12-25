const encoder = new TextEncoder();

export const ROOST_STREAM_CONTENT_PURPOSE = 'roost-update' as const;
export const ROOST_STREAM_CONTENT_PURPOSE_CODE = 10;
export const ROOST_STREAM_LSCE_VERSION = 2;
export const ROOST_STREAM_LSCE_UPDATE_BATCH_KIND = 1;
export const ROOST_STREAM_LSCE_PROVIDER_HEADER_BYTE = 3;
export const ROOST_STREAM_LSCE_AAD_DOMAIN = 'loro-streams-crdt-payload-protection/v2\0';

/**
 * Version of the stored Roost download progress (explicit cursor and backward paging state).
 *
 * Bump it whenever the Roost SDK starts reading a new wire version: an SDK that does not know a
 * frame drops it while the cursor moves on, so progress recorded by that SDK would hide the frame
 * for good. Progress of another version is ignored and the stream is downloaded again once.
 * Version 2 reads Roost wire v2.
 */
export const ROOST_STREAM_PROGRESS_VERSION = 2;

/** Hard plaintext content-v1 limit aligned with `@lody/e2ee-core` `MAX_CONTENT_BYTES`. */
export const ROOST_STREAM_MAX_CONTENT_BYTES = 16 * 1024 * 1024;
/** Fixed `content-v1` non-snapshot overhead (39B header + 24B nonce + 16B tag + 96B P-384 signature). */
export const ROOST_STREAM_CONTENT_OVERHEAD_BYTES = 175;
/** Outer item framing (4B) + LSCE v2 header3 (11B) + `content-v1` overhead (175B). */
export const ROOST_STREAM_LSCE_UPDATE_BATCH_OVERHEAD_BYTES =
  4 + 11 + ROOST_STREAM_CONTENT_OVERHEAD_BYTES;
/** Provider sealing overhead cap shared by `streams-crdt` and `e2ee-core`. */
export const ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES = 4096;
/**
 * Writer plaintext batch cap (`encodeItems(items)` byte length) for `makeDurableStream`.
 * Reserving the 4 KiB seal-overhead budget keeps both the sealed LSCE v2 wire body
 * (`+190 B`) and device P-384 signing inputs strictly within the 16 MiB
 * host-admission and custody ceilings.
 */
export const ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES =
  ROOST_STREAM_MAX_CONTENT_BYTES - ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES;

const LSCE_UPDATE_BATCH_PREFIX = new Uint8Array([
  0x4c,
  0x53,
  0x43,
  0x45,
  ROOST_STREAM_LSCE_VERSION,
  ROOST_STREAM_LSCE_UPDATE_BATCH_KIND,
  0,
  1,
  0,
  0,
  ROOST_STREAM_LSCE_PROVIDER_HEADER_BYTE,
]);
const LSCE_AAD_DOMAIN_BYTES = encoder.encode(ROOST_STREAM_LSCE_AAD_DOMAIN);

export type RoostStreamFormatErrorCode =
  | 'empty-batch'
  | 'empty-item'
  | 'invalid-item'
  | 'invalid-payload'
  | 'invalid-limit'
  | 'batch-too-large'
  | 'truncated-frame';

export class RoostStreamFormatError extends Error {
  override readonly name = 'RoostStreamFormatError';
  readonly code: RoostStreamFormatErrorCode;

  constructor(code: RoostStreamFormatErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function validateMaxPlaintextBytes(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > ROOST_STREAM_MAX_CONTENT_BYTES) {
    throw new RoostStreamFormatError(
      'invalid-limit',
      `Roost stream batch plaintext limit must be an integer in 1..${ROOST_STREAM_MAX_CONTENT_BYTES}`
    );
  }
  return limit;
}

/** Fresh 11-byte LSCE v2 `update_batch` header-3 prefix (`"LSCE" | 2 | 1 | u16be(1) | 0x0000 | 3`). */
export function roostStreamLsceUpdateBatchPrefix(): Uint8Array {
  return new Uint8Array(LSCE_UPDATE_BATCH_PREFIX);
}

/** Fresh 51-byte `streams-crdt` LSCE v2 envelope AAD for encrypted Roost update batches. */
export function roostStreamLsceUpdateBatchAad(): Uint8Array {
  const aad = new Uint8Array(
    LSCE_AAD_DOMAIN_BYTES.byteLength + LSCE_UPDATE_BATCH_PREFIX.byteLength
  );
  aad.set(LSCE_AAD_DOMAIN_BYTES, 0);
  aad.set(LSCE_UPDATE_BATCH_PREFIX, LSCE_AAD_DOMAIN_BYTES.byteLength);
  return aad;
}

/** Whether `bytes` begins with the 11-byte LSCE v2 header-3 prefix and carries a non-empty payload. */
export function isRoostStreamLsceUpdateBatchEnvelope(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength <= LSCE_UPDATE_BATCH_PREFIX.byteLength) {
    return false;
  }
  for (let i = 0; i < LSCE_UPDATE_BATCH_PREFIX.byteLength; i++) {
    if (bytes[i] !== LSCE_UPDATE_BATCH_PREFIX[i]) return false;
  }
  return true;
}

/** Exact `encodeItems(items)` byte length (`sum(4 + item.byteLength)`), rejecting non-Uint8Array or empty items. */
export function measureRoostStreamItemsBytes(items: readonly Uint8Array[]): number {
  if (!Array.isArray(items)) {
    throw new RoostStreamFormatError('invalid-item', 'Roost stream items must be an array');
  }
  let total = 0;
  for (const item of items) {
    if (!(item instanceof Uint8Array)) {
      throw new RoostStreamFormatError('invalid-item', 'Roost stream item must be a Uint8Array');
    }
    if (item.byteLength === 0) {
      throw new RoostStreamFormatError('empty-item', 'Roost stream item must not be empty');
    }
    total += 4 + item.byteLength;
  }
  return total;
}

/** Encode a non-empty Roost frame batch using big-endian u32 length-prefixed `encodeItems` framing. */
export function encodeRoostStreamItems(
  items: readonly Uint8Array[],
  maxPlaintextBytes: number = ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES
): Uint8Array {
  const limit = validateMaxPlaintextBytes(maxPlaintextBytes);
  if (!Array.isArray(items) || items.length === 0) {
    throw new RoostStreamFormatError(
      'empty-batch',
      'Roost stream batch must contain at least one item'
    );
  }
  let total = 0;
  for (const item of items) {
    if (!(item instanceof Uint8Array)) {
      throw new RoostStreamFormatError('invalid-item', 'Roost stream item must be a Uint8Array');
    }
    if (item.byteLength === 0) {
      throw new RoostStreamFormatError('empty-item', 'Roost stream item must not be empty');
    }
    total += 4 + item.byteLength;
    if (total > limit) {
      throw new RoostStreamFormatError(
        'batch-too-large',
        `Roost stream batch exceeds ${limit} plaintext bytes`
      );
    }
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let cursor = 0;
  for (const item of items) {
    view.setUint32(cursor, item.byteLength, false);
    cursor += 4;
    out.set(item, cursor);
    cursor += item.byteLength;
  }
  return out;
}

/** Decode a non-empty `encodeItems`-framed Roost batch into owned `Uint8Array` slices. */
export function decodeRoostStreamItems(
  payload: Uint8Array,
  maxPlaintextBytes: number = ROOST_STREAM_MAX_CONTENT_BYTES
): Uint8Array[] {
  const limit = validateMaxPlaintextBytes(maxPlaintextBytes);
  if (!(payload instanceof Uint8Array)) {
    throw new RoostStreamFormatError(
      'invalid-payload',
      'Roost stream payload must be a Uint8Array'
    );
  }
  if (payload.byteLength === 0) {
    throw new RoostStreamFormatError('empty-batch', 'Roost stream payload must not be empty');
  }
  if (payload.byteLength > limit) {
    throw new RoostStreamFormatError(
      'batch-too-large',
      `Roost stream payload exceeds ${limit} plaintext bytes`
    );
  }
  const out: Uint8Array[] = [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let cursor = 0;
  while (cursor < payload.byteLength) {
    if (payload.byteLength - cursor < 4) {
      throw new RoostStreamFormatError(
        'truncated-frame',
        'Roost stream payload has a truncated item length prefix'
      );
    }
    const len = view.getUint32(cursor, false);
    cursor += 4;
    if (len === 0) {
      throw new RoostStreamFormatError('empty-item', 'Roost stream payload contains an empty item');
    }
    if (len > payload.byteLength - cursor) {
      throw new RoostStreamFormatError(
        'truncated-frame',
        'Roost stream payload has a truncated item body'
      );
    }
    const item = new Uint8Array(len);
    item.set(new Uint8Array(payload.buffer, payload.byteOffset + cursor, len));
    out.push(item);
    cursor += len;
  }
  return out;
}

const BINARY_TAG_KEY = '__lodyWireBinary';

type EncodedBinary = {
  readonly [BINARY_TAG_KEY]: 'base64';
  readonly data: string;
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function isEncodedBinary(value: unknown): value is EncodedBinary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record[BINARY_TAG_KEY] === 'base64' && typeof record.data === 'string';
}

export function encodeBrowserWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof ArrayBuffer) {
    return {
      [BINARY_TAG_KEY]: 'base64',
      data: bytesToBase64(new Uint8Array(value)),
    } satisfies EncodedBinary;
  }
  if (ArrayBuffer.isView(value)) {
    return {
      [BINARY_TAG_KEY]: 'base64',
      data: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    } satisfies EncodedBinary;
  }
  if (Array.isArray(value)) {
    return value.map(encodeBrowserWireValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = encodeBrowserWireValue(entry);
      }
    }
    return out;
  }
  return value;
}

export function decodeBrowserWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isEncodedBinary(value)) {
    return base64ToArrayBuffer(value.data);
  }
  if (Array.isArray(value)) {
    return value.map(decodeBrowserWireValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = decodeBrowserWireValue(entry);
    }
    return out;
  }
  return value;
}

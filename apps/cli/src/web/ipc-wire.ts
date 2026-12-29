export type WebIpcClientFrame =
  | {
      type: 'invoke';
      id: string;
      channel: string;
      args: unknown[];
    }
  | {
      type: 'send';
      channel: string;
      payload?: unknown;
    };

export type WebIpcPlatformInfo = {
  os: string;
  osVersion: string;
  architecture: string;
  electronVersion: string;
  chromiumVersion: string;
  homeDir: string;
  machineName: string;
  preferredSystemLanguages: string[];
};

export type WebIpcServerFrame =
  | {
      type: 'hello';
      platform: WebIpcPlatformInfo;
    }
  | {
      type: 'invoke-result';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'invoke-result';
      id: string;
      ok: false;
      error: string;
    }
  | {
      type: 'push';
      channel: string;
      payload: unknown;
    };

export type WebRelayClient = {
  readonly id: number;
  push: (channel: string, payload: unknown) => void;
};

const BINARY_TAG_KEY = '__lodyWireBinary';

type EncodedBinary = {
  readonly [BINARY_TAG_KEY]: 'base64';
  readonly data: string;
};

function isEncodedBinary(value: unknown): value is EncodedBinary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record[BINARY_TAG_KEY] === 'base64' && typeof record.data === 'string';
}

/**
 * Encodes ArrayBuffer / TypedArray values recursively for JSON WebSocket frames.
 */
export function encodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof ArrayBuffer) {
    return {
      [BINARY_TAG_KEY]: 'base64',
      data: Buffer.from(value).toString('base64'),
    } satisfies EncodedBinary;
  }
  if (ArrayBuffer.isView(value)) {
    return {
      [BINARY_TAG_KEY]: 'base64',
      data: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    } satisfies EncodedBinary;
  }
  if (Array.isArray(value)) {
    return value.map(encodeWireValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = encodeWireValue(entry);
      }
    }
    return out;
  }
  return value;
}

/**
 * Decodes wire binary wrappers back into standalone ArrayBuffers for local IPC handlers.
 */
export function decodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isEncodedBinary(value)) {
    const buf = Buffer.from(value.data, 'base64');
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  if (Array.isArray(value)) {
    return value.map(decodeWireValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = decodeWireValue(entry);
    }
    return out;
  }
  return value;
}

export function parseClientFrame(raw: string): WebIpcClientFrame | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null;
  }
  const frame = decoded as Record<string, unknown>;
  if (frame.type === 'invoke') {
    if (
      typeof frame.id !== 'string' ||
      frame.id.length === 0 ||
      frame.id.length > 128 ||
      typeof frame.channel !== 'string' ||
      frame.channel.length === 0 ||
      frame.channel.length > 128 ||
      !Array.isArray(frame.args)
    ) {
      return null;
    }
    return {
      type: 'invoke',
      id: frame.id,
      channel: frame.channel,
      args: frame.args.map(decodeWireValue),
    };
  }
  if (frame.type === 'send') {
    if (
      typeof frame.channel !== 'string' ||
      frame.channel.length === 0 ||
      frame.channel.length > 128
    ) {
      return null;
    }
    return {
      type: 'send',
      channel: frame.channel,
      payload: decodeWireValue(frame.payload),
    };
  }
  return null;
}

export function serializeServerFrame(frame: WebIpcServerFrame): string {
  return JSON.stringify(encodeWireValue(frame));
}

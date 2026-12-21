import { describe, expect, it } from 'vitest';

import { DaemonReleaseSchema, RustDaemonReleaseSchema } from '../src/daemon-release';

// The private installer route validates exactly this shape; the publisher writes it.
const manifest = {
  format: 1,
  product: 'lody-cloud',
  distribution: 'lody-rs-daemon',
  version: '0.124.0-nightly.1',
  channel: 'nightly',
  platform: 'linux-x64',
  source: 'a'.repeat(40),
  binary: {
    file: 'lody.gz',
    sha256: 'b'.repeat(64),
    size: 123,
    contentSha256: 'c'.repeat(64),
    contentSize: 456,
  },
};

describe('Rust daemon release manifest', () => {
  it('accepts the fixed channel manifest and keeps the Node daemon schema unchanged', () => {
    expect(RustDaemonReleaseSchema.parse(manifest)).toEqual(manifest);
    expect(DaemonReleaseSchema.safeParse(manifest).success).toBe(false);
  });

  it.each([
    ['an extra top-level key', { ...manifest, serviceProtocol: 1 }],
    ['an extra binary key', { ...manifest, binary: { ...manifest.binary, extra: true } }],
    ['a Windows platform', { ...manifest, platform: 'win32-x64' }],
    ['the Node distribution', { ...manifest, distribution: 'lody-cloud-daemon' }],
    ['another artifact file', { ...manifest, binary: { ...manifest.binary, file: 'daemon.gz' } }],
    ['a short source revision', { ...manifest, source: 'a'.repeat(39) }],
    ['an empty archive', { ...manifest, binary: { ...manifest.binary, size: 0 } }],
  ])('rejects %s', (_name, candidate) => {
    expect(RustDaemonReleaseSchema.safeParse(candidate).success).toBe(false);
  });
});

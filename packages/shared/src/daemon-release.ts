import { z } from 'zod';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
const artifact = z
  .object({
    file: z.string().regex(/^[a-zA-Z0-9_-]+\.gz$/),
    sha256: hash,
    size: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024),
    contentSha256: hash,
    contentSize: z
      .number()
      .int()
      .positive()
      .max(1024 * 1024 * 1024),
  })
  .strict();
export const DaemonReleaseSchema = z
  .object({
    format: z.literal(1),
    product: z.enum(['lody-oss', 'lody-cloud']),
    distribution: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
    version,
    channel: z.enum(['stable', 'next', 'nightly']),
    platform: z.enum([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ]),
    serviceProtocol: z.literal(1),
    dataFormat: z.literal(1),
    source: z.string().regex(/^[a-f0-9]{40}$/),
    payloadSha256: hash,
    nodeVersion: z.literal('26.13.0'),
    capsule: artifact,
    node: artifact,
  })
  .strict();
export type DaemonRelease = z.infer<typeof DaemonReleaseSchema>;

/** Distribution published for the experimental Rust `lody` daemon, never served as `DaemonRelease`. */
export const RUST_DAEMON_DISTRIBUTION = 'lody-rs-daemon';

/**
 * Channel manifest and frozen per-platform `manifest.json` of the Rust daemon: one compressed
 * single-file executable, no Node archive, no service or data-format versions. The installer
 * route validates exactly this shape (strict, no extra keys). Windows has no Rust artifact.
 */
export const RustDaemonReleaseSchema = z
  .object({
    format: z.literal(1),
    product: z.literal('lody-cloud'),
    distribution: z.literal(RUST_DAEMON_DISTRIBUTION),
    version,
    channel: z.enum(['stable', 'next', 'nightly']),
    platform: z.enum(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']),
    source: z.string().regex(/^[a-f0-9]{40}$/),
    binary: artifact.extend({ file: z.literal('lody.gz') }).strict(),
  })
  .strict();
export type RustDaemonRelease = z.infer<typeof RustDaemonReleaseSchema>;

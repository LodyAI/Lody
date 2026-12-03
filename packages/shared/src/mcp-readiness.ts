import { z } from 'zod';
import { mcpConnectionIdentity } from './mcp-authentication';
import type { McpConnectionSpec } from './workspace-mcp';

/**
 * What a machine's daemon last observed when its owner checked or authorized a
 * workspace MCP entry. It is published to that machine's own Flock so other
 * surfaces can show "ready on N machines" without Machine RPC. It is a
 * credential-free observation, never a login: no token, header, environment
 * value, URL, authorization link or account identity, and it never makes an
 * entry usable on another machine.
 */
export const McpMachineReadinessStateSchema = z.enum([
  /** Tools were listed with this machine's local credentials, if any. */
  'ready',
  /** Local credentials exist, but tools have not been listed since. */
  'authorized',
  /** The service needs this machine's owner to sign in or add a token. */
  'authorization_required',
  /** The service could not be reached or started on this machine. */
  'unavailable',
]);
export type McpMachineReadinessState = z.infer<typeof McpMachineReadinessStateSchema>;

export const McpMachineReadinessSchema = z
  .object({
    v: z.literal(1),
    /** `mcpConnectionFingerprint` of the entry the observation applies to. */
    fingerprint: z.string().regex(/^[0-9a-f]{8}$/),
    state: McpMachineReadinessStateSchema,
    toolCount: z.number().int().nonnegative().max(10_000).optional(),
    observedAt: z.number().finite(),
  })
  .strict();
export type McpMachineReadiness = z.infer<typeof McpMachineReadinessSchema>;

/**
 * A short digest of the entry's shared connection, so an observation made
 * before an edit is not shown as the current state. It is computed from
 * already-shared fields and is only an identity check, not a secret.
 */
export function mcpConnectionFingerprint(connection: McpConnectionSpec | undefined): string {
  const source = mcpConnectionIdentity(connection);
  // FNV-1a: synchronous and identical in daemon and renderer.
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

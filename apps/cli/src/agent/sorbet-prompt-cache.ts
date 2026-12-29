import { z } from 'zod';
import type { SessionPromptCacheObservation } from '@lody/shared';
import { isPlainRecord } from './drivers/shared/wire-codecs';

/**
 * Sorbet's agent-vendor usage metadata (`_meta.sorbet.promptCache`, versioned
 * inside the `sorbet` envelope by the agent). Vendor namespaces are not part of
 * the `acp-extension-core` contract, so this parser lives with the other
 * Sorbet-aware integration code rather than in the provider-neutral codecs.
 * Lenient: any malformed or missing piece degrades to no observation rather
 * than dropping the usage update itself.
 */
const SorbetPromptCacheSchema = z.object({
  retention: z.enum(['none', 'short', 'long']).optional(),
  ttlMs: z.number().positive().optional(),
  warm: z.boolean(),
  lastSettledAtUnixMs: z.number().positive().optional(),
  expiresAtUnixMs: z.number().positive().optional(),
  compactedSince: z.boolean(),
});

export function parseSorbetPromptCacheMeta(
  params: Record<string, unknown>
): SessionPromptCacheObservation | null {
  const meta = isPlainRecord(params._meta) ? params._meta : undefined;
  const sorbet = meta && isPlainRecord(meta.sorbet) ? meta.sorbet : undefined;
  const raw = sorbet && isPlainRecord(sorbet.promptCache) ? sorbet.promptCache : undefined;
  if (!raw) return null;
  const parsed = SorbetPromptCacheSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

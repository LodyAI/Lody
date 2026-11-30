/**
 * Lody multi-model usage ledger normalization (`drivers/extensions/usage-ledger-port.ts`).
 *
 * Sanitizes `_lody/session/usage_update` payloads (`modelUsage` + `delta`) so
 * unattributed legacy totals never fabricate a model ID from UI selection.
 */

import type { SessionUsageUpdate } from 'acp-extension-core';

/** Sanitize per-model token/cost entries inside a `SessionUsageUpdate`. */
export const sanitizeLodyModelUsageMap = (
  modelUsage: SessionUsageUpdate['modelUsage']
): SessionUsageUpdate['modelUsage'] => {
  if (!modelUsage) return undefined;
  const sanitized: NonNullable<SessionUsageUpdate['modelUsage']> = {};
  for (const [modelId, usage] of Object.entries(modelUsage)) {
    sanitized[modelId] = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      reasoningOutputTokens: usage.reasoningOutputTokens,
      webSearchRequests: usage.webSearchRequests,
      costUSD: usage.costUSD,
    };
  }
  return sanitized;
};

/** Normalize a raw `SessionUsageUpdate` before delivering it to Lody's usage ledger. */
export const normalizeLodySessionUsageUpdate = (
  update: SessionUsageUpdate
): SessionUsageUpdate => ({
  ...update,
  modelUsage: sanitizeLodyModelUsageMap(update.modelUsage),
});

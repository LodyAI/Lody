import type {
  E2eeAccountPairingPreview,
  E2eeAutomaticPairingReview,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { refusalOf } from '@/lib/e2ee-pairing-refusal';

/** Finds what a code belongs to: the announced request it was entered for, another announced
 * one, or one nobody announced. Null when no request uses it. */
export async function findRequest(
  runtime: E2eeWorkspaceRuntime,
  rows: readonly E2eeAutomaticPairingReview[],
  request: string | undefined,
  code: string
): Promise<{ row: E2eeAutomaticPairingReview } | { preview: E2eeAccountPairingPreview } | null> {
  const verify = async (id: string) => {
    try {
      return await runtime.verifyAutomaticPairingCode?.(id, code);
    } catch (cause) {
      // Only a refusal says something about this code; an outage has to be tried again.
      if (refusalOf(cause) === null) throw cause;
      return undefined;
    }
  };
  const own = request && (await verify(request));
  if (own) return { row: own };
  const preview = await runtime.inspectAccountPairing?.(code);
  if (!preview) return null;
  // An announcement and its request share the exact deadline.
  const other = rows.find(
    (row) => row.id !== request && row.phase === 'waiting' && row.expiresAt === preview.expiresAt
  );
  const row = other && (await verify(other.id));
  return row ? { row } : { preview };
}

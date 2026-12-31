import { parseMemberOffer } from './e2ee-member-offer';

/** Reads the ledger position that a newer invitation link pins, or a bare `position:hash`.
 * A link into another workspace reads as null. */
export function parseRecoveryAnchor(
  raw: string,
  expected: { workspaceId: string; genesisHash: string }
): { checkpointPosition: number; checkpointHash: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 20_480) return null;
  const pair = /^(\d+):([0-9a-f]{64})$/i.exec(trimmed);
  if (pair) {
    const position = Number(pair[1]);
    const checkpointHash = pair[2]!.toLowerCase();
    if (Number.isSafeInteger(position) && position >= 0) {
      if (position === 0 && checkpointHash !== expected.genesisHash) return null;
      return { checkpointPosition: position, checkpointHash };
    }
    return null;
  }
  let candidateJson = trimmed;
  const e2eeIndex = trimmed.lastIndexOf('e2ee=');
  if (e2eeIndex >= 0) {
    const extracted = new URLSearchParams(trimmed.slice(e2eeIndex)).get('e2ee');
    if (extracted) candidateJson = extracted;
  } else if (trimmed.includes('memberOffer=')) {
    const queryIndex = trimmed.indexOf('?');
    if (queryIndex >= 0) {
      const extracted = new URLSearchParams(trimmed.slice(queryIndex + 1)).get('memberOffer');
      if (extracted) candidateJson = extracted;
    }
  }
  const offer = parseMemberOffer(candidateJson);
  if (offer) {
    if (offer.workspaceId !== expected.workspaceId || offer.genesisHash !== expected.genesisHash)
      return null;
    return {
      checkpointPosition: offer.checkpointPosition,
      checkpointHash: offer.checkpointHash,
    };
  }
  try {
    const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isSafeInteger(parsed.checkpointPosition) &&
      (parsed.checkpointPosition as number) >= 0 &&
      typeof parsed.checkpointHash === 'string' &&
      /^[0-9a-f]{64}$/.test(parsed.checkpointHash)
    ) {
      if (parsed.workspaceId !== undefined && parsed.workspaceId !== expected.workspaceId)
        return null;
      if (parsed.genesisHash !== undefined && parsed.genesisHash !== expected.genesisHash)
        return null;
      if (parsed.checkpointPosition === 0 && parsed.checkpointHash !== expected.genesisHash)
        return null;
      return {
        checkpointPosition: parsed.checkpointPosition as number,
        checkpointHash: parsed.checkpointHash,
      };
    }
  } catch {
    return null;
  }
  return null;
}

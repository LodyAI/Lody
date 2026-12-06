// Cancel-request marker and policy helpers for the session control document.
//
// Kept separate from `session-control-plane.ts`, which builds a loro-mirror
// `Mirror`/`schema` and therefore retains `loro-crdt` (WASM) in any chunk that
// value-imports it. The renderer boot path needs these helpers but not the
// Mirror, so the pure helpers live in this loro-free module reachable through
// the `@lody/shared` barrel.

import {
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  machineSupportsSessionCancelPolicy,
  OPERATION_INBOX_PROTOCOL_VERSION,
  type MachineProtocolCapabilityCarrier,
} from './machine-protocol-capabilities';

const CANCEL_REQUEST_PREFIX = 'cancel-request:';

/** Distinguishes control-document requests from legacy metadata turn IDs. */
export function getSessionCancelRequestMarker(requestId: string): string {
  return `${CANCEL_REQUEST_PREFIX}${requestId}`;
}

export function isSessionCancelRequestMarker(marker: string): boolean {
  return marker.startsWith(CANCEL_REQUEST_PREFIX);
}

export type SessionCancelMode = 'stop' | 'interrupt';

export type SessionCancelDurablePlan =
  | {
      kind: 'control-request';
      cancelRequest: { id: string; turnId: string; pauseInbox: false | undefined };
      lastCanceledTurn: string;
    }
  | {
      kind: 'legacy-turn-marker';
      lastCanceledTurn: string;
    }
  | { kind: 'none' };

export type SessionCancelPlan = {
  rpc: { cancelId?: string; pauseInbox?: false };
  durable: SessionCancelDurablePlan;
  pauseLocalDrafts: boolean;
};

/**
 * Derive the wire RPC options and durable control-plane writes for one cancel
 * intent (`stop` vs `interrupt`) given the target machine's advertised
 * capabilities.
 *
 * Invariant: an `interrupt` never pauses local drafts and never writes a raw
 * `lastCanceledTurn: turnId` legacy marker, because daemons lacking
 * `sessionCancelPolicy` interpret raw markers as Stop and pause queued input.
 */
export function planSessionCancel(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  turnId: string,
  mode: SessionCancelMode,
  createCancelId: () => string = () => crypto.randomUUID()
): SessionCancelPlan {
  const supportsInbox = machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.operationInbox,
    OPERATION_INBOX_PROTOCOL_VERSION
  );
  const cancelId = supportsInbox ? createCancelId() : undefined;
  const rpc: { cancelId?: string; pauseInbox?: false } = {
    ...(cancelId ? { cancelId } : {}),
    ...(mode === 'interrupt' && supportsInbox ? { pauseInbox: false as const } : {}),
  };

  if (mode === 'interrupt') {
    if (cancelId && machineSupportsSessionCancelPolicy(machine)) {
      return {
        rpc,
        durable: {
          kind: 'control-request',
          cancelRequest: { id: cancelId, turnId, pauseInbox: false },
          lastCanceledTurn: getSessionCancelRequestMarker(cancelId),
        },
        pauseLocalDrafts: false,
      };
    }
    return {
      rpc,
      durable: { kind: 'none' },
      pauseLocalDrafts: false,
    };
  }

  return {
    rpc,
    durable: cancelId
      ? {
          kind: 'control-request',
          // Mirror keeps optional keys present as undefined, which diffed data treats as absent.
          cancelRequest: { id: cancelId, turnId, pauseInbox: undefined },
          lastCanceledTurn: getSessionCancelRequestMarker(cancelId),
        }
      : {
          kind: 'legacy-turn-marker',
          lastCanceledTurn: turnId,
        },
    pauseLocalDrafts: true,
  };
}

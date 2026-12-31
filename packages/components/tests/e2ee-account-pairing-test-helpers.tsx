import { act } from 'react';
import type {
  E2eeAccountPairingPreview,
  E2eeAccountPairingRequestState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { pairingLookupId } from '../src/components/pages/e2ee-account-pairing';

// Synthetic code from packages/e2ee-core/test/pairing-vector.json, parsed by real core.
export const CODE = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';

export const TYPO = CODE.replace('HA79', 'HA78');

/** Just as valid as `CODE`, for a request that is over or was never made. */
export const OLD_CODE = '070W-3GE1-R70W-3GE1-R70W-3GE1-R7H5';

export const NOW = 1_800_000_000_000;

/** Replaces what a field holds, the way React hears of typing. */
export const typeInto = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

/** The code this device shows, as a person reads it: a computer's is behind its QR code. */
export async function shownPairingCode() {
  const find = (part: string) =>
    document.querySelector<HTMLElement>(`[data-testid="e2ee-auto-pair-${part}"]`);
  if (find('qr')) await act(async () => find('switch-code')!.click());
  return find('code')?.textContent.replaceAll(' ', '-');
}

/** A host holding one request and its progress, like a desktop or portable host. */
export function requesterHost(initial: E2eeAccountPairingRequestState | null = null) {
  const host = {
    state: initial,
    nextCode: CODE,
    runtime: {} as Pick<
      E2eeWorkspaceRuntime,
      'requestAccountPairing' | 'accountPairingRequest' | 'cancelAccountPairing'
    >,
  };
  host.runtime = {
    requestAccountPairing: async (input) => {
      // Without a code the host resends the open original, even for another window.
      if (!input.pairingString && host.state?.status === 'waiting') {
        if (input.expiresAt !== undefined && input.expiresAt !== host.state.expiresAt) {
          const code = input.preserveExisting ? 'pairing-elsewhere' : 'pairing-tampered';
          throw Object.assign(new Error(`e2ee_${code}`), { code });
        }
        return host.state;
      }
      host.state = {
        lookupId: pairingLookupId(input.pairingString ?? host.nextCode)!,
        direction: input.pairingString ? 'approver-shows' : 'requester-shows',
        pairingString: input.pairingString ? null : host.nextCode,
        expiresAt: input.expiresAt ?? Date.now() + 600_000,
        status: 'waiting',
        workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'pending' }],
      };
      return host.state;
    },
    accountPairingRequest: async () => host.state,
    cancelAccountPairing: async (input) => {
      if (!input || host.state?.lookupId === input.expectedLookupId) host.state = null;
    },
  };
  return host;
}

export const preview: E2eeAccountPairingPreview = {
  requestId: 'request-1',
  deviceName: 'Synthetic phone',
  approximateLocation: null,
  requestedAt: NOW,
  expiresAt: NOW + 600_000,
  workspaces: [
    { workspaceId: 'w1', name: 'Alpha' },
    { workspaceId: 'w2', name: 'Beta' },
  ],
  unavailable: [{ workspaceId: 'w3', name: 'Gamma' }],
};

export function approverHost() {
  const host = {
    request: preview as E2eeAccountPairingPreview | null,
    failure: null as Error | null,
    inspected: [] as string[],
    approved: [] as string[][],
    declined: [] as string[],
    runtime: {} as Pick<
      E2eeWorkspaceRuntime,
      | 'accountPairingCode'
      | 'inspectAccountPairing'
      | 'approveAccountPairing'
      | 'declineAccountPairing'
    >,
  };
  host.runtime = {
    accountPairingCode: async () => ({ pairingString: CODE, expiresAt: NOW + 600_000 }),
    inspectAccountPairing: async (code) => {
      host.inspected.push(code);
      if (host.failure) throw host.failure;
      return host.request;
    },
    approveAccountPairing: async (input) => {
      host.approved.push(input.workspaceIds);
      return {
        workspaces: input.workspaceIds.map((workspaceId, index) => ({
          workspaceId,
          outcome: index === 0 ? ('admitted' as const) : ('awaiting-delivery' as const),
        })),
      };
    },
    declineAccountPairing: async (input) => {
      host.declined.push(input.requestId);
    },
  };
  return host;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MachineId } from '@lody/shared';
import type { BinaryStatus, MachineAcpBinaryStatusArgs } from './use-machine-acp-binary-actions';

export type MacUpdateCandidate = { id: string; os?: string; cliVersion?: string };

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export const isMacOs = (os: string | undefined): boolean => os === 'darwin' || os === 'macos';

const cacheKey = (machine: MacUpdateCandidate) => `${machine.id}\0${machine.cliVersion ?? ''}`;

/**
 * Lody releases no longer include an Intel Mac build, but machine metadata carries only the OS.
 * Every daemon already answers the read-only `machine/acp-binary-status` with its own platform,
 * so that identifies installed Intel daemons, which can no longer receive code themselves.
 */
export function useIntelMacMachines(
  /** Machines a newer release would be offered to; only the Macs among them are asked. */
  candidates: readonly MacUpdateCandidate[],
  checkBinaryStatus: (args: MachineAcpBinaryStatusArgs) => Promise<BinaryStatus>
) {
  const [intelByKey, setIntelByKey] = useState<ReadonlyMap<string, boolean>>(new Map());
  const known = useRef(new Map<string, boolean>());
  const inFlight = useRef(new Map<string, Promise<boolean>>());
  const checkRef = useRef(checkBinaryStatus);
  checkRef.current = checkBinaryStatus;

  /** Rejects when the machine did not answer, so a caller can retry instead of guessing. */
  const readIntelMac = useCallback((machine: MacUpdateCandidate): Promise<boolean> => {
    if (!isMacOs(machine.os)) return Promise.resolve(false);
    const key = cacheKey(machine);
    const cached = known.current.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = inFlight.current.get(key);
    if (pending) return pending;
    const request = checkRef
      .current({ machineId: machine.id as MachineId, agentType: 'claude' })
      .then((status) => {
        const intel = status.platformArch === 'darwin-x64';
        known.current.set(key, intel);
        setIntelByKey(new Map(known.current));
        return intel;
      })
      .finally(() => inFlight.current.delete(key));
    inFlight.current.set(key, request);
    return request;
  }, []);

  const macs = candidates.filter((machine) => isMacOs(machine.os));
  const macsRef = useRef(macs);
  macsRef.current = macs;
  const macsKey = macs.map(cacheKey).sort().join('\n');
  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let cancelled = false;
    const attempt = (machine: MacUpdateCandidate, failures: number) => {
      void readIntelMac(machine).catch(() => {
        if (cancelled) return;
        const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)];
        const timer = setTimeout(() => {
          timers.delete(timer);
          attempt(machine, failures + 1);
        }, delay);
        timers.add(timer);
      });
    };
    for (const machine of macsRef.current) attempt(machine, 0);
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [macsKey, readIntelMac]);

  /** False for an Intel Mac, and for a Mac that has not answered yet. */
  const canOfferRelease = useCallback(
    (machine: MacUpdateCandidate): boolean =>
      !isMacOs(machine.os) || intelByKey.get(cacheKey(machine)) === false,
    [intelByKey]
  );

  return { canOfferRelease, readIntelMac };
}

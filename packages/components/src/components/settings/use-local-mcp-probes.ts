import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  mcpConnectionFingerprint,
  type MachineId,
  type McpAuthenticationResult,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { userAtom } from '@/atoms';
import type { McpToolProbe } from './mcp-row-state';

type Probe = { tools?: McpToolProbe; authentication?: McpAuthenticationResult };

/** Probes belong to one connection: editing it starts from nothing. */
const probeKey = (entry: WorkspaceMcpServerMeta) =>
  `${entry.id}:${mcpConnectionFingerprint(entry.connection)}`;

/**
 * What this window learned from its own daemon about each entry: sign-in state
 * and tool listings. Sign-in lives in this machine's vault, so each entry's
 * status is asked once rather than trusted from an older published row. A
 * change of workspace runtime, machine or user drops everything and fences
 * replies still in flight.
 */
export function useLocalMcpProbes(servers: readonly WorkspaceMcpServerMeta[]) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom) as MachineId | null | undefined;
  const userId = useAtomValue(userAtom)?.id;
  const [probes, setProbes] = useState<Record<string, Probe>>({});
  const scope = useRef(0);
  const asked = useRef(new Set<string>());

  useEffect(() => {
    setProbes({});
    asked.current = new Set();
    return () => {
      scope.current += 1;
    };
  }, [runtime, localMachineId, userId]);

  const update = (entry: WorkspaceMcpServerMeta, change: (probe: Probe) => Probe) => {
    const key = probeKey(entry);
    setProbes((current) => ({ ...current, [key]: change(current[key] ?? {}) }));
  };
  /** True until the runtime, machine or user changes. */
  const current = () => {
    const requestScope = scope.current;
    return () => requestScope === scope.current;
  };

  const askStatus = (entry: WorkspaceMcpServerMeta) =>
    runtime && localMachineId && userId
      ? runtime.requestLocalMcpAuthentication(localMachineId, {
          requesterUserId: userId,
          action: 'status',
          server: entry,
        })
      : Promise.reject(new Error('This machine is not connected.'));

  useEffect(() => {
    if (!runtime || !localMachineId || !userId) return;
    for (const entry of servers) {
      if (entry.connection?.authentication !== 'local') continue;
      const key = probeKey(entry);
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      const live = current();
      askStatus(entry)
        .then((status) => {
          if (live())
            update(entry, (probe) =>
              probe.authentication ? probe : { ...probe, authentication: status }
            );
        })
        .catch(() => undefined);
    }
  }, [runtime, localMachineId, userId, servers]);

  const reachable = Boolean(runtime && localMachineId);

  /** Lists the entry's tools on this machine; on failure, asks why. */
  const check = async (entry: WorkspaceMcpServerMeta) => {
    if (!runtime || !localMachineId || !entry.connection) return;
    const live = current();
    const pending: McpToolProbe = { status: 'loading' };
    const settle = (tools: McpToolProbe) => {
      if (live()) update(entry, (probe) => (probe.tools === pending ? { ...probe, tools } : probe));
    };
    update(entry, (probe) => ({ ...probe, tools: pending }));
    try {
      const { tools } = await runtime.requestLocalMcpTools(localMachineId, entry, userId);
      settle({ status: 'success', tools });
    } catch {
      const status = await askStatus(entry).catch(() => undefined);
      if (status && live()) update(entry, (probe) => ({ ...probe, authentication: status }));
      settle({ status: 'error' });
    }
  };

  return {
    reachable,
    probe: (entry: WorkspaceMcpServerMeta): Probe => probes[probeKey(entry)] ?? {},
    check,
    setAuthentication: (entry: WorkspaceMcpServerMeta, status: McpAuthenticationResult) =>
      update(entry, (probe) => ({ ...probe, authentication: status })),
  };
}

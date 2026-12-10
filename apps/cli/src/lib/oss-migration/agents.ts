import { randomUUID } from 'node:crypto';
import {
  acceptSharedAgentConfig,
  getMachineFlockAgentConfigs,
  readMachineFlockRowsFromFlock,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigMeta,
  type MachineId,
} from '@lody/shared';
import { MachineAgentStore, ordinaryAgentFile } from '../machine-agent-store';
import { rowSchema, type Manifest, type MigrationRow } from './model';

const AGENT_FAMILIES: readonly unknown[] = [
  'agentConfig',
  'agentConfigIndex',
  'sessionLaunchConfig',
];

export const isAgentRow = (row: { key: readonly unknown[] }): boolean =>
  AGENT_FAMILIES.includes(row.key[0]);

/** The OSS machine's own Agents; undefined when its document still holds them. */
export function readSourceAgentRows(
  source: Pick<Manifest, 'sourcePath' | 'sourceWorkspaceId' | 'sourceMachineId' | 'targetMachineId'>
): MigrationRow[] | undefined {
  const store = new MachineAgentStore({
    file: ordinaryAgentFile(source.sourcePath, source.sourceWorkspaceId, source.sourceMachineId),
    machineId: source.sourceMachineId as MachineId,
    now: Date.now,
    importsSharedAgents: true,
  });
  if (store.damaged)
    throw new Error(
      'The file that holds the OSS Agents is damaged. Restore or remove it. Nothing has been uploaded.'
    );
  if (!store.migrated) return undefined;
  return [...store.flock.scan({ prefix: ['agentConfig'] })].map((row) =>
    rowSchema.parse({
      key: row.key,
      value: { ...(row.value as AgentConfigMeta), machineId: source.targetMachineId },
    })
  );
}

/**
 * Splits a frozen snapshot into what is uploaded and the Agents that only the target machine
 * may store. Commands and keys never enter the shared document.
 */
export function takeMachineAgents(manifest: Manifest): {
  manifest: Manifest;
  agents: AgentConfigMeta[];
} {
  const rows = manifest.flocks.flatMap((flock) => flock.rows);
  const agents = Object.values(
    getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock({ scan: () => rows }))
  );
  const flocks = manifest.flocks
    .map((flock) => ({
      ...flock,
      rows: flock.rows.filter((row) => !isAgentRow(row)),
    }))
    .filter((flock) => flock.rows.length > 0);
  return { manifest: { ...manifest, flocks }, agents };
}

/**
 * Creates the Agents on the target machine and returns those it did not take. An Agent the
 * machine already knows, also as a deleted one, stays as it is, so a repeated run is safe.
 */
export async function createMigratedAgents(
  agents: readonly AgentConfigMeta[],
  request: (operation: AgentConfigControlOperation) => Promise<AgentConfigControlResult>
): Promise<{ name: string; reason: string }[]> {
  const failed: { name: string; reason: string }[] = [];
  for (const agent of agents) {
    const config = acceptSharedAgentConfig(agent);
    if (!config) {
      failed.push({ name: agent.name, reason: 'The Agent configuration is not valid.' });
      continue;
    }
    const outcome = await request({
      action: 'save',
      operationId: randomUUID(),
      expectedRevision: null,
      config,
    }).catch((error: unknown) => ({
      ok: false as const,
      code: 'unavailable' as const,
      error: error instanceof Error ? error.message : 'The machine did not answer.',
    }));
    if (!outcome.ok && outcome.code !== 'conflict')
      failed.push({ name: agent.name, reason: outcome.error });
  }
  return failed;
}

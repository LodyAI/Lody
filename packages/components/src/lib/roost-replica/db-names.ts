// Dependency-free so cache clearing and E2EE removal can name the database without loading Roost.
export const ROOST_HISTORY_REPLICA_DB_PREFIX = 'lody-roost-replica-v2:';

export function encryptedRoostReplicaDbName(instance: string): string {
  return `${ROOST_HISTORY_REPLICA_DB_PREFIX}${instance}`;
}

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { AgentConfigId, MachineId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import type { Credential } from '@/components/harness/store';
import { useLodyQueryClient } from '@/lib/query-client';
import {
  sorbetAuthCatalogQueryOptions,
  sorbetCredentialsQueryOptions,
  sorbetProvidersQueryOptions,
} from '@/queries/sorbet';
import { FormMessage } from './form-primitives';
import {
  LodyAgentConnections,
  type LodyAgentConnectionRef,
  type LodyAgentCredential,
  type LodyAgentCustomProvider,
  type LodyAgentCustomProviderDraft,
} from './lody-agent-connections';

const EMPTY_CREDENTIALS: readonly LodyAgentCredential[] = [];
const EMPTY_PROVIDERS: readonly LodyAgentCustomProvider[] = [];

function toConnectionCredentials(
  rows: Record<string, Credential> | undefined
): readonly LodyAgentCredential[] {
  if (!rows) return EMPTY_CREDENTIALS;
  return Object.values(rows).map((row) => ({
    providerId: row.provider,
    type: row.method === 'oauth' ? 'oauth' : row.method === 'key' ? 'api_key' : 'local',
  }));
}

export function LodyAgentConnectionsController({
  machineId,
  configId,
  supported,
  refreshVersion,
  onProvidersChanged,
  signIn,
  endpointSignIn,
}: {
  machineId: MachineId;
  configId: AgentConfigId;
  supported: boolean;
  refreshVersion: number;
  /**
   * Re-probe the agent after a Provider definition changes. A new Provider only becomes a
   * sign-in method once the capability probe reads it, so saving one is not enough.
   */
  onProvidersChanged?: () => Promise<void>;
  /** Sign-in methods drawn inside the connections card. */
  signIn?: (providerIds: readonly string[]) => ReactNode;
  endpointSignIn?: (provider: LodyAgentCustomProvider) => ReactNode;
}) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { t } = useTranslation();
  const queryClient = useLodyQueryClient();
  const workspaceId = runtime?.workspaceId ?? '';
  const available = supported && !!runtime;

  /**
   * Removals whose outcome is unknown, each with the read generation current when it
   * became unknown. Only a read that started after that can say what happened.
   */
  const [uncertain, setUncertain] = useState<readonly { id: string; since: number }[]>([]);
  const [removing, setRemoving] = useState<string | undefined>(undefined);
  const [signInStale, setSignInStale] = useState(false);
  const generation = useRef(0);
  const lastRefreshVersion = useRef(refreshVersion);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Each list starts its own agent process against one data directory, so providers
  // only query after credentials settle.
  const authCatalogQuery = useQuery(
    sorbetAuthCatalogQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled: available,
    }),
    queryClient
  );
  const credentialsQuery = useQuery(
    sorbetCredentialsQueryOptions({
      runtime,
      workspaceId,
      machineId,
      configId,
      enabled: available,
    }),
    queryClient
  );
  const providersEnabled =
    available &&
    !credentialsQuery.isFetching &&
    (credentialsQuery.isSuccess || credentialsQuery.isError);
  const providersQuery = useQuery(
    sorbetProvidersQueryOptions({
      runtime,
      workspaceId,
      machineId,
      configId,
      enabled: providersEnabled,
    }),
    queryClient
  );

  /**
   * Reads both lists in turn and keeps whatever was shown until the new answer lands:
   * a failed read leaves the last good list in place rather than blanking it.
   */
  const read = useCallback(async () => {
    const current = ++generation.current;
    if (!available || !runtime) return;
    let credentialsOk = false;
    try {
      await queryClient.fetchQuery({
        ...sorbetCredentialsQueryOptions({
          runtime,
          workspaceId,
          machineId,
          configId,
          enabled: true,
        }),
        staleTime: 0,
      });
      credentialsOk = true;
    } catch {
      // Reported through query status; the last good list stays.
    }
    if (generation.current !== current) return;
    let providersOk = false;
    try {
      await queryClient.fetchQuery({
        ...sorbetProvidersQueryOptions({
          runtime,
          workspaceId,
          machineId,
          configId,
          enabled: true,
        }),
        staleTime: 0,
      });
      providersOk = true;
    } catch {
      // Reported through query status; the last good list stays.
    }
    if (generation.current !== current) return;
    if (credentialsOk && providersOk && mounted.current) {
      // A complete read started after a removal became unknown settles it: the row is
      // either gone or still there. An older read cannot.
      setUncertain((previous) => previous.filter((entry) => entry.since >= current));
    }
  }, [available, configId, machineId, queryClient, runtime, workspaceId]);

  useEffect(() => {
    setUncertain([]);
    setRemoving(undefined);
    return () => {
      generation.current++;
    };
  }, [available, runtime, machineId, configId]);

  useEffect(() => {
    if (lastRefreshVersion.current === refreshVersion) return;
    lastRefreshVersion.current = refreshVersion;
    void read();
  }, [read, refreshVersion]);

  /** A Provider write changes the agent's advertised sign-in methods, not just the list. */
  const reprobeSignIn = async () => {
    if (!onProvidersChanged) return;
    try {
      await onProvidersChanged();
      setSignInStale(false);
    } catch {
      setSignInStale(true);
    }
  };

  const remove = async (connection: LodyAgentConnectionRef) => {
    if (!available || !runtime || removing) return;
    setRemoving(connection.id);
    let outcome: 'removed' | 'unknown' = 'removed';
    try {
      if (connection.kind === 'endpoint') {
        const result = await runtime.requestLocalSorbetProviders(machineId, {
          method: 'sorbet/providers-delete',
          params: { configId, providerId: connection.id },
        });
        if (result.type !== 'sorbet/providers-delete') throw new Error('Unexpected response');
      } else {
        const result = await runtime.requestLocalSorbetCredentials(machineId, {
          method: 'sorbet/credentials-logout',
          params: { configId, providerId: connection.id },
        });
        if (result.type !== 'sorbet/credentials-logout') throw new Error('Unexpected response');
      }
    } catch {
      // An interrupted logout or delete may still have happened on the machine, so it
      // is neither retried nor reported as failed; a later read settles it.
      outcome = 'unknown';
    }
    // Reads that ran meanwhile do not own this removal: whatever happened to them, the
    // list stops being busy, and an unknown outcome is kept until a newer read answers it.
    if (!mounted.current) return;
    setRemoving(undefined);
    if (outcome === 'unknown') {
      setUncertain((previous) => [
        ...previous.filter((entry) => entry.id !== connection.id),
        { id: connection.id, since: generation.current },
      ]);
      return;
    }
    await read();
    if (connection.kind === 'endpoint') await reprobeSignIn();
  };

  const create = async (draft: LodyAgentCustomProviderDraft) => {
    if (!available || !runtime) throw new Error('Lody Agent is unavailable');
    const result = await runtime.requestLocalSorbetProviders(machineId, {
      method: 'sorbet/providers-create',
      params: {
        configId,
        provider: {
          name: draft.name,
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          models: [],
        },
      },
    });
    if (result.type !== 'sorbet/providers-create') throw new Error('Unexpected response');
    await read();
    await reprobeSignIn();
  };

  const accountNames = useMemo<Record<string, string>>(() => {
    const names: Record<string, string> = {};
    for (const method of authCatalogQuery.data?.methods ?? []) {
      if (!method.isCustom && method.providerName.trim()) {
        names[method.providerId] = method.providerName.trim();
      }
    }
    return names;
  }, [authCatalogQuery.data]);
  const credentials = useMemo(
    () => (available ? toConnectionCredentials(credentialsQuery.data) : EMPTY_CREDENTIALS),
    [available, credentialsQuery.data]
  );
  const providers: readonly LodyAgentCustomProvider[] = available
    ? (providersQuery.data ?? EMPTY_PROVIDERS)
    : EMPTY_PROVIDERS;
  const isLoading =
    credentialsQuery.isFetching ||
    providersQuery.isFetching ||
    (available && !credentialsQuery.isSuccess && !credentialsQuery.isError) ||
    (providersEnabled && !providersQuery.isSuccess && !providersQuery.isError);
  const isError = !isLoading && (credentialsQuery.isError || providersQuery.isError);

  return (
    <>
      <LodyAgentConnections
        machineId={machineId}
        status={!available ? 'unsupported' : isError ? 'error' : isLoading ? 'loading' : 'ready'}
        credentials={credentials}
        providers={providers}
        accountNames={accountNames}
        uncertainRemovalIds={uncertain.map((entry) => entry.id)}
        removingId={removing}
        onRetry={() => void read()}
        onRemove={(connection) => void remove(connection)}
        onCreate={create}
        signIn={signIn?.(providers.map((provider) => provider.id))}
        endpointSignIn={endpointSignIn}
      />
      {signInStale ? (
        <FormMessage tone="warning">{t('lodyAgentConnections.signInRefreshFailed')}</FormMessage>
      ) : null}
    </>
  );
}

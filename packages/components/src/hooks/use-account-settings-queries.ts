import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useStableSession } from '@/hooks/useStableSession';
import { useLodyQueryClient } from '@/lib/query-client';
import { useAuthClient } from '../providers/convex-provider';
import { cliApiKeysQueryOptions, linkedAccountsQueryOptions } from '@/queries/settings';

/** The account page's own reads, shared with the preload that keeps them cached. */
export function useAccountSettingsQueries() {
  const authClient = useAuthClient();
  const { data: session, rawData: rawSession } = useStableSession();
  const userId = session?.user?.id ?? null;
  const sessionToken = rawSession?.session?.token ?? session?.session?.token ?? null;
  const authBaseUrl = import.meta.env.VITE_CONVEX_SITE_URL;
  const queryClient = useLodyQueryClient();
  const listAccounts = useMemo(
    () =>
      typeof authClient.listAccounts === 'function' ? () => authClient.listAccounts() : undefined,
    [authClient]
  );
  const cliApiKeysQuery = useQuery(
    cliApiKeysQueryOptions({ userId, authBaseUrl, sessionToken }),
    queryClient
  );
  const linkedAccountsQuery = useQuery(
    linkedAccountsQueryOptions({ userId, listAccounts }),
    queryClient
  );
  return { authBaseUrl, sessionToken, queryClient, cliApiKeysQuery, linkedAccountsQuery };
}

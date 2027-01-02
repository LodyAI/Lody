import { useRouter } from '@tanstack/react-router';
import { useStore } from 'jotai';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';

export function buildPluginPanelCloseNavigation(
  pathname: string,
  panelParams: URLSearchParams
): { href: string; replace: true } {
  const next = new URLSearchParams(panelParams);
  next.delete('panel');
  const query = next.toString();
  return {
    href: pathname + (query ? `?${query}` : ''),
    replace: true,
  };
}

export function usePluginNavigation() {
  const router = useRouter({ warn: false });
  const store = useStore();
  const navigate = (
    caller: string,
    id: string,
    kind: 'screen' | 'project' | 'panel',
    params: Readonly<Record<string, string>> = {},
    target?: {
      machineId: string;
      projectId?: string;
      sessionId?: string;
      parentSessionId?: string;
    }
  ) => {
    const workspace = router.state.matches.flatMap(({ params }) =>
      'workspaceName' in params ? [params.workspaceName] : []
    )[0];
    if (!workspace) throw Error('Workspace unavailable');
    const [plugin, item] = id.includes(':') ? id.split(':') : [caller, id];
    const parentSessionId =
      kind === 'panel' && target?.sessionId
        ? (target.parentSessionId ??
          store.get(allSessionsIncludingArchivedAtom).find((s) => s.id === target.sessionId)
            ?.parentSessionId)
        : undefined;
    const segments =
      kind === 'panel'
        ? ['sessions', parentSessionId ?? target!.sessionId!]
        : kind === 'project'
          ? ['projects', target!.machineId, target!.projectId!, 'p', plugin, item]
          : ['p', plugin, item];
    const path = '/' + [workspace, ...segments].map(encodeURIComponent).join('/');
    const samePathPanel = kind === 'panel' && path === router.state.location.pathname;
    const search = new URLSearchParams(samePathPanel ? router.state.location.searchStr : '');
    for (const [key, value] of Object.entries(params)) search.set(key, value);
    if (kind === 'panel') {
      if (parentSessionId && target?.sessionId) search.set('tab', target.sessionId);
      search.set('panel', `${plugin}:${item}`);
    }
    void router.navigate({
      href: path + (search.size ? '?' + search : ''),
      ...(samePathPanel ? { replace: true } : {}),
    });
  };
  return Object.assign(navigate, {
    setParams(caller: string, next: Readonly<Record<string, string>>, replace = false) {
      const { pathname } = router.state.location;
      const parts = pathname.split('/').map(decodeURIComponent);
      if (parts.length !== 5 || parts[2] !== 'p' || parts[3] !== caller)
        throw Error('Screen not active');
      void router.navigate({ href: pathname + '?' + new URLSearchParams(next), replace });
    },
  });
}

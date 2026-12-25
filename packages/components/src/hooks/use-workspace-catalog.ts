import { workflowCatalogAtom } from '@/atoms/agents';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import {
  acquireWorkspaceCatalog,
  EMPTY_WORKSPACE_CATALOG,
  peekWorkspaceCatalog,
  type WorkspaceCatalogSnapshot,
} from '@/lib/workspace-catalog-room';

/**
 * Subscribe to a derived slice of `{workspaceId}:wf:workspace` so updates to
 * unrelated catalog families (e.g. Pin sections, MCP servers, Roles, or Bots)
 * do not trigger React re-renders in consumers of other slices.
 */
export function useWorkspaceCatalogSelector<T>(
  selector: (snapshot: WorkspaceCatalogSnapshot) => T,
  isEqual: (left: T, right: T) => boolean = Object.is
): T {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const [state, setState] = useState<{ runtime: WorkspaceRuntime | null; value: T }>(() => ({
    runtime,
    value: selector(peekWorkspaceCatalog(runtime) ?? EMPTY_WORKSPACE_CATALOG),
  }));

  useEffect(() => {
    if (!runtime) {
      const next = selectorRef.current(EMPTY_WORKSPACE_CATALOG);
      setState((prev) =>
        prev.runtime === null && isEqualRef.current(prev.value, next)
          ? prev
          : { runtime: null, value: next }
      );
      return undefined;
    }
    const update = (snapshot: WorkspaceCatalogSnapshot) => {
      const next = selectorRef.current(snapshot);
      setState((prev) =>
        prev.runtime === runtime && isEqualRef.current(prev.value, next)
          ? prev
          : { runtime, value: next }
      );
    };
    const lease = acquireWorkspaceCatalog(runtime, update);
    update(lease.snapshot);
    return lease.release;
  }, [runtime]);

  if (!runtime) {
    return selector(EMPTY_WORKSPACE_CATALOG);
  }
  return state.runtime === runtime
    ? state.value
    : selector(peekWorkspaceCatalog(runtime) ?? EMPTY_WORKSPACE_CATALOG);
}

/**
 * The workspace document's catalogs. Every consumer in a workspace reads one
 * shared, ref-counted room, so the snapshot object is identity-stable across
 * mounts as well as renders.
 *
 * The snapshot is stored with the runtime it came from and only returned for
 * that runtime: the effect that joins the next workspace's room runs after the
 * first render of the switch, and that render must not show — or send with —
 * the previous workspace's catalog or project defaults.
 */
export function useWorkspaceCatalog(): WorkspaceCatalogSnapshot {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const base = useWorkspaceCatalogSelector((snapshot) => snapshot);
  const extra = useAtomValue(workflowCatalogAtom);
  return useMemo(
    () =>
      extra && runtime?.workspaceId === extra.workspaceId && extra.servers.length
        ? { ...base, servers: [...base.servers, ...extra.servers] }
        : base,
    [extra, runtime, base]
  );
}

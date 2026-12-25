import { useCallback, useLayoutEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { userAtom } from '../atoms';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '../atoms/runtime';
import { workspaceContentModeAtom } from '../atoms/workspace-content-mode';
import { useWorkspaceRouteTargetSlug } from '../providers/workspace-route-target';
import { useWorkspaceLocalAccountId } from '../lib/e2ee-account';

/** Cancel only the UI waiter. Capture/native adapters retain their own cleanup through settlement. */
async function waitForCopy<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void pending.catch(() => {});
    signal.throwIfAborted();
  }
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * One local export (clipboard, or a file the user saves), bound to its original
 * runtime and selected source. The content is already on screen and no server
 * receives it, so it runs without a confirmation in every workspace mode.
 */
export function usePlaintextCopy(
  runtime: WorkspaceRuntime | null,
  source: unknown,
  enabled = true
) {
  const store = useStore();
  const platform = usePlatform();
  const userId = useAtomValue(userAtom)?.id ?? null;
  const accountId = useWorkspaceLocalAccountId();
  const routeTarget = useWorkspaceRouteTargetSlug();
  const currentRoute = useRef(routeTarget);
  currentRoute.current = routeTarget;
  const currentSource = useRef(source);
  currentSource.current = source;
  const flight = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      flight.current?.abort();
    },
    [runtime, source, enabled, accountId, userId, routeTarget]
  );

  const run = useCallback(
    async <T>(
      operation: (assertCurrent: () => void, admitOutput: () => Promise<void>) => Promise<T>
    ): Promise<T | undefined> => {
      if (!enabled || !runtime || source == null) return undefined;
      flight.current?.abort();
      const controller = new AbortController();
      let admittedGenesis: string | undefined;
      flight.current = controller;
      const assertSource = () => {
        controller.signal.throwIfAborted();
        const session = platform.identity.session.get();
        if (
          currentSource.current !== source ||
          runtime !== store.get(activeWorkspaceRuntimeAtom) ||
          (currentRoute.current !== null && currentRoute.current !== runtime.workspaceSlug) ||
          userId !== (store.get(userAtom)?.id ?? null) ||
          (platform.kind === 'cloud' &&
            (runtime.accountId !== accountId ||
              (session.status === 'unauthenticated' && !session.uncertain) ||
              (session.status === 'authenticated' && session.user.id !== accountId)))
        )
          throw new DOMException('Copy source changed', 'AbortError');
      };
      const assertCurrent = () => {
        assertSource();
        if (platform.kind === 'local') return;
        const mode = store.get(workspaceContentModeAtom);
        const descriptor = mode?.descriptor;
        if (
          !accountId ||
          mode?.accountId !== accountId ||
          mode.workspaceId !== runtime.workspaceId ||
          mode.workspaceSlug !== runtime.workspaceSlug ||
          descriptor?.workspaceId !== runtime.workspaceId ||
          !(runtime.contentMode === 'e2ee'
            ? 'contentMode' in descriptor &&
              descriptor.contentMode === 'e2ee' &&
              descriptor.contentModeVersion === 1
            : ('contentMode' in descriptor &&
                descriptor.contentMode === 'plaintext' &&
                descriptor.contentModeVersion === 1) ||
              ('admission' in descriptor && descriptor.admission === 'legacy-unclassified'))
        )
          throw new DOMException('Copy admission changed', 'AbortError');
        if ('genesisHash' in descriptor) {
          if (admittedGenesis !== undefined && admittedGenesis !== descriptor.genesisHash)
            throw new DOMException('Copy genesis changed', 'AbortError');
          admittedGenesis = descriptor.genesisHash;
        }
      };
      const admitOutput = async () => {
        assertCurrent();
        await waitForCopy(
          Promise.resolve(runtime.waitForContentAdmission?.(controller.signal)),
          controller.signal
        );
        assertCurrent();
      };
      try {
        assertSource();
        await waitForCopy(
          Promise.resolve(runtime.waitForContentAdmission?.(controller.signal)),
          controller.signal
        );
        assertCurrent();
        const result = await waitForCopy(operation(assertCurrent, admitOutput), controller.signal);
        assertCurrent();
        return result;
      } catch (error) {
        if (
          controller.signal.aborted ||
          ((error instanceof Error || error instanceof DOMException) && error.name === 'AbortError')
        )
          return undefined;
        throw error;
      } finally {
        if (flight.current === controller) flight.current = null;
        controller.abort();
      }
    },
    [accountId, userId, enabled, platform, runtime, source, store]
  );

  return { run };
}

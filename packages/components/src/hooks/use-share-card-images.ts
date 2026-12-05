import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { ConversationMessage, SessionId, WorkspaceId } from '@lody/shared';
import { authTokenAtom, runtimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import {
  collectShareCardImageRequests,
  resolveShareCardImages,
  type ResolvedShareCardImage,
  type ShareCardImageResolver,
} from '@/lib/share-card-images';

export interface UseShareCardImagesResult {
  /** Resolved images keyed by request key; absent keys are hidden. */
  images: ReadonlyMap<string, ResolvedShareCardImage>;
  /** True while a resolution flight is in progress; exports wait for it. */
  pending: boolean;
}

/**
 * Resolve the share-card image references of a selection into data URLs.
 *
 * Resolution restarts when the dialog opens, the selection changes, or the
 * destination changes the content width the height budget measures against.
 * Restarting is cheap: the session image cache deduplicates the underlying
 * fetches. A failed resolution hides the affected images instead of failing
 * the share — the card keeps its prose.
 *
 * `resolver` is an injection seam for stories and tests; the product path
 * resolves through the session image cache with the current workspace's
 * token.
 */
export function useShareCardImages(
  messages: ReadonlyArray<ConversationMessage>,
  options: {
    enabled: boolean;
    sessionId?: SessionId | null;
    contentWidthPx: number;
    resolver?: ShareCardImageResolver;
  }
): UseShareCardImagesResult {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const authToken = useAtomValue(authTokenAtom);
  const runtime = useAtomValue(runtimeAtom);
  const requests = useMemo(
    () => (options.enabled ? collectShareCardImageRequests(messages) : []),
    // `messages` identity is caller-stable per selection; enabled gates it.
    [messages, options.enabled]
  );
  const [images, setImages] = useState<ReadonlyMap<string, ResolvedShareCardImage>>(
    () => new Map()
  );
  const [pending, setPending] = useState(false);
  const flight = useRef<AbortController | null>(null);
  const resolverRef = useRef(options.resolver);
  resolverRef.current = options.resolver;

  useEffect(() => {
    flight.current?.abort();
    if (!options.enabled || requests.length === 0) {
      setImages(new Map());
      setPending(false);
      return undefined;
    }
    const controller = new AbortController();
    flight.current = controller;
    setPending(true);
    void resolveShareCardImages(requests, {
      contentWidthPx: options.contentWidthPx,
      workspaceId,
      sessionId: options.sessionId ?? null,
      token: authToken,
      attachmentToken: runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
      ...(resolverRef.current ? { resolver: resolverRef.current } : {}),
      signal: controller.signal,
    })
      .then((resolved) => {
        if (controller.signal.aborted) return;
        setImages(resolved);
        setPending(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // Hidden images, kept prose: a resolution failure never fails the share.
        setImages(new Map());
        setPending(false);
      });
    return () => controller.abort();
  }, [
    options.enabled,
    options.sessionId,
    // The height budget measures against the destination's content width, so
    // switching size re-plans which images fit; the image cache keeps the
    // refetch cheap.
    options.contentWidthPx,
    requests,
    workspaceId,
    authToken,
    runtime,
  ]);

  return { images, pending };
}

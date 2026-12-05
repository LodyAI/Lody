import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { ConversationMessage, SessionId } from '@lody/shared';
import { authTokenAtom, type WorkspaceRuntime } from '@/atoms/runtime';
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

const EMPTY_IMAGES: ReadonlyMap<string, ResolvedShareCardImage> = new Map();

/**
 * Resolve the share-card image references of a selection into data URLs,
 * scoped to the caller-provided `sourceRuntime`.
 */
export function useShareCardImages(
  messages: ReadonlyArray<ConversationMessage>,
  options: {
    enabled: boolean;
    sourceRuntime?: WorkspaceRuntime | null;
    sessionId?: SessionId | null;
    contentWidthPx: number;
    resolver?: ShareCardImageResolver;
  }
): UseShareCardImagesResult {
  const store = useStore();
  const hasAuthToken = useAtomValue(authTokenAtom) !== null;
  const requests = useMemo(
    () => (options.enabled ? collectShareCardImageRequests(messages) : []),
    [messages, options.enabled]
  );
  const hasCustomResolver = Boolean(options.resolver);
  const resolverRef = useRef(options.resolver);
  resolverRef.current = options.resolver;

  const flightKey = useMemo(
    () =>
      options.enabled && requests.length > 0
        ? {
            requests,
            contentWidthPx: options.contentWidthPx,
            workspaceId: options.sourceRuntime?.workspaceId ?? null,
            sessionId: options.sessionId ?? null,
            contentMode: options.sourceRuntime?.contentMode,
            attachmentToken: options.sourceRuntime?.attachmentToken,
            hasAuthToken,
            hasCustomResolver,
          }
        : null,
    [
      options.enabled,
      requests,
      options.contentWidthPx,
      options.sourceRuntime,
      options.sessionId,
      hasAuthToken,
      hasCustomResolver,
    ]
  );

  const [settled, setSettled] = useState<{
    flightKey: typeof flightKey;
    images: ReadonlyMap<string, ResolvedShareCardImage>;
  }>({ flightKey: null, images: EMPTY_IMAGES });

  useEffect(() => {
    if (!flightKey) {
      setSettled((current) =>
        current.flightKey === null && current.images === EMPTY_IMAGES
          ? current
          : { flightKey: null, images: EMPTY_IMAGES }
      );
      return undefined;
    }
    const controller = new AbortController();
    void resolveShareCardImages(flightKey.requests, {
      contentWidthPx: flightKey.contentWidthPx,
      workspaceId: flightKey.workspaceId,
      sessionId: flightKey.sessionId,
      contentMode: flightKey.contentMode,
      getToken: () => store.get(authTokenAtom),
      attachmentToken: flightKey.attachmentToken,
      ...(resolverRef.current ? { resolver: resolverRef.current } : {}),
      signal: controller.signal,
    })
      .then((resolved) => {
        if (controller.signal.aborted) return;
        setSettled({ flightKey, images: resolved });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setSettled({ flightKey, images: EMPTY_IMAGES });
      });
    return () => controller.abort();
  }, [flightKey, store]);

  const pending = flightKey !== null && settled.flightKey !== flightKey;
  const images =
    flightKey !== null && settled.flightKey === flightKey ? settled.images : EMPTY_IMAGES;

  return { images, pending };
}

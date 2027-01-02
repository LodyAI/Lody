import {
  getSessionRoomId,
  parseBrowserAddress,
  type ElectronPublicBrowserState,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { atom, useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { optimisticForkRegistryAtom } from '@/lib/optimistic-session-fork';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { PublicBrowserSurface } from '@/components/sessions/public-browser-surface';
import { SessionBrowserPanelView } from '@/components/sessions/session-browser-panel-view';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';

/**
 * Conversations opened from the board into the coordinator's right panel. They
 * are independent Sessions (own machine, workspace and lifecycle), shown in the
 * panel the way a Side Chat is; closing the tab never deletes them.
 */
export function usePanelSessionMetas(sessionIds: readonly SessionId[]): SessionMeta[] {
  const key = sessionIds.join('\n');
  const metasAtom = useMemo(() => {
    const ids = key ? (key.split('\n') as SessionId[]) : [];
    let previous: SessionMeta[] = [];
    return atom((get) => {
      const optimisticRegistry = get(optimisticForkRegistryAtom);
      const next = ids.flatMap((id) => {
        const meta =
          get(sessionMetaAtomFamily(getSessionRoomId(id))) ??
          optimisticRegistry.active[id]?.optimisticMeta;
        return meta ? [meta] : [];
      });
      if (next.length === previous.length && next.every((meta, i) => meta === previous[i])) {
        return previous;
      }
      previous = next;
      return next;
    });
  }, [key]);
  return useAtomValue(metasAtom);
}

/** Real (non-optimistic) Session IDs currently present in metadata cache for the panel. */
export function usePanelSessionRealMetaIds(
  sessionIds: readonly SessionId[]
): ReadonlySet<SessionId> {
  const key = sessionIds.join('\n');
  const realIdsAtom = useMemo(() => {
    const ids = key ? (key.split('\n') as SessionId[]) : [];
    let previous = new Set<SessionId>();
    return atom((get) => {
      const next = new Set<SessionId>();
      for (const id of ids) {
        if (get(sessionMetaAtomFamily(getSessionRoomId(id)))) {
          next.add(id);
        }
      }
      if (next.size === previous.size && [...next].every((id) => previous.has(id))) {
        return previous;
      }
      previous = next;
      return next;
    });
  }, [key]);
  return useAtomValue(realIdsAtom);
}

const noop = () => {};

export function formatExternalUrlTabLabel(logicalUrl: string, linkLabel?: string): string {
  const githubRef = parseGitHubReferenceUrl(logicalUrl);
  if (githubRef) {
    return `${githubRef.repo} #${githubRef.number}`;
  }
  const trimmedLabel = linkLabel?.trim();
  if (trimmedLabel && !/^https?:\/\//i.test(trimmedLabel) && !/^www\./i.test(trimmedLabel)) {
    return trimmedLabel;
  }
  try {
    const parsed = new URL(logicalUrl);
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    if (/^(?:www\.)?github\.com$/i.test(parsed.hostname) && cleanPath) {
      return cleanPath;
    }
    return cleanPath ? `${parsed.hostname}/${cleanPath}` : parsed.hostname;
  } catch {
    return logicalUrl;
  }
}

/**
 * External HTTP(S) link opened from the coordinator conversation as an
 * independent right-panel tab using Electron's sandboxed PublicBrowserSurface.
 */
export function OwnedUrlViewer({
  tabId,
  initialUrl,
  active,
  className,
  onTitleChange,
}: {
  tabId: string;
  initialUrl: string;
  active: boolean;
  className?: string;
  onTitleChange?: (title: string) => void;
}) {
  const { t } = useTranslation();
  const browserId = useMemo(
    () => `coordinator-${tabId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 96)}`,
    [tabId]
  );
  const seqRef = useRef(1);
  const [address, setAddress] = useState(initialUrl);
  const [committedUrl, setCommittedUrl] = useState(initialUrl);
  const [publicState, setPublicState] = useState<ElectronPublicBrowserState | null>(null);
  const [navigationRequest, setNavigationRequest] = useState<{ id: number; url: string } | null>({
    id: 1,
    url: initialUrl,
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => () => {
      void getPublicBrowserBridge()
        ?.destroy(browserId)
        .catch(() => undefined);
    },
    [browserId]
  );

  const handleStateChange = useCallback(
    (state: ElectronPublicBrowserState) => {
      setPublicState(state);
      if (state.url) {
        setCommittedUrl(state.url);
        setAddress(state.url);
      }
      const nextTitle = state.title?.trim();
      if (nextTitle) {
        onTitleChange?.(nextTitle);
      }
    },
    [onTitleChange]
  );

  const handleNavigate = useCallback(() => {
    try {
      const parsed = parseBrowserAddress(address);
      if (parsed.engine !== 'public-web') {
        setError(t('sessions.browser.errors.invalidAddress', 'Enter a valid HTTP(S) URL.'));
        return;
      }
      setError(null);
      setAddress(parsed.logicalUrl);
      setCommittedUrl(parsed.logicalUrl);
      setNavigationRequest({ id: ++seqRef.current, url: parsed.logicalUrl });
    } catch (navigationError) {
      setError(
        navigationError instanceof Error ? navigationError.message : String(navigationError)
      );
    }
  }, [address, t]);

  const handleNavigationRequestConsumed = useCallback((consumed: { id: number; url: string }) => {
    setNavigationRequest((current) => (current?.id === consumed.id ? null : current));
  }, []);

  return (
    <SessionBrowserPanelView
      className={className}
      error={error}
      onDismissError={() => setError(null)}
      toolbar={{
        address,
        canGoBack: publicState?.canGoBack ?? false,
        canGoForward: publicState?.canGoForward ?? false,
        loading: publicState?.phase === 'loading',
        annotationEnabled: false,
        annotationAvailable: false,
        sharing: false,
        shareAvailable: false,
        hasShareUrl: false,
        busy: false,
        onAddressChange: setAddress,
        onRestoreAddress: () => setAddress(committedUrl),
        onNavigate: handleNavigate,
        onBack: () => void getPublicBrowserBridge()?.back(browserId),
        onForward: () => void getPublicBrowserBridge()?.forward(browserId),
        onReload: () => {
          setError(null);
          if (publicState?.url) {
            void getPublicBrowserBridge()?.reload(browserId);
          } else {
            setNavigationRequest({ id: ++seqRef.current, url: committedUrl });
          }
        },
        onStop: () => void getPublicBrowserBridge()?.stop(browserId),
        onToggleAnnotation: noop,
        onShare: noop,
        onStopSharing: noop,
      }}
    >
      <PublicBrowserSurface
        browserId={browserId}
        navigationRequest={navigationRequest}
        active={active}
        onStateChange={handleStateChange}
        onNavigationRequestConsumed={handleNavigationRequestConsumed}
      />
    </SessionBrowserPanelView>
  );
}

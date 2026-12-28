import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getIpcServices } from '@/lib/electron-ipc-client';

const styles = stylex.create({
  frame: {
    display: 'block',
    width: '100%',
    height: '100%',
    minHeight: 0,
    borderWidth: 0,
    backgroundColor: 'white',
  },
});

/**
 * Desktop-only, same-machine HTML preview. The page is served by Electron main
 * from its own `lody-html-preview://<token>/` origin, so relative CSS, scripts
 * and images resolve next to the file, while the page can never reach the
 * renderer (different origin, no preload, no popups, no top navigation).
 */
export function LocalHtmlPreviewFrame({
  url,
  allowScripts = true,
  title,
}: {
  readonly url: string;
  readonly allowScripts?: boolean;
  readonly title: string;
}) {
  return (
    <iframe
      {...stylex.props(styles.frame)}
      title={title}
      src={url}
      // Keep the page on its own origin so storage, fetch and module scripts
      // behave as they would when opened directly. Modal dialogs stay off so a
      // page cannot block Lody's window with alert loops.
      sandbox={allowScripts ? 'allow-scripts allow-same-origin allow-forms' : ''}
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'"
    />
  );
}

export type LocalHtmlPreviewState =
  | { readonly status: 'idle' }
  | { readonly status: 'opening' }
  | { readonly status: 'ready'; readonly url: string; readonly allowScripts: boolean }
  | { readonly status: 'error'; readonly message: string };

/**
 * Drives the desktop direct preview for one file: opens a fresh preview origin
 * from Electron main with JavaScript enabled whenever rendered mode is entered.
 * `hostPath` null disables it; the caller keeps the inline `srcdoc` preview. A
 * null IPC answer (file not on this machine) also falls back to that path
 * through `onUnavailable`.
 */
export function useLocalHtmlPreview({
  active,
  machineId,
  hostPath,
  onUnavailable,
}: {
  readonly active: boolean;
  readonly machineId: string;
  readonly hostPath: string | null;
  readonly onUnavailable: () => void;
}) {
  const [state, setState] = useState<LocalHtmlPreviewState>({ status: 'idle' });
  const [reloadKey, setReloadKey] = useState(0);
  const [retrySeq, setRetrySeq] = useState(0);
  const requestRef = useRef(0);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const enabled = active && hostPath !== null;

  useEffect(() => {
    const request = ++requestRef.current;
    if (!enabled || hostPath === null) {
      setState({ status: 'idle' });
      return;
    }
    setState({ status: 'opening' });
    void (async () => {
      try {
        const services = getIpcServices();
        const result = services
          ? await services.machineRpc.openHtmlPreview({
              machineId,
              path: hostPath,
              allowScripts: true,
            })
          : null;
        if (request !== requestRef.current) return;
        if (result === null) {
          setState({ status: 'idle' });
          onUnavailableRef.current();
        } else if (result.status === 'ok') {
          setState({ status: 'ready', url: result.url, allowScripts: true });
        } else {
          setState({ status: 'error', message: result.message });
        }
      } catch (error) {
        if (request !== requestRef.current) return;
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return () => {
      requestRef.current += 1;
    };
  }, [enabled, hostPath, machineId, retrySeq]);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  const retry = useCallback(() => setRetrySeq((seq) => seq + 1), []);

  return { enabled, state, reloadKey, reload, retry };
}

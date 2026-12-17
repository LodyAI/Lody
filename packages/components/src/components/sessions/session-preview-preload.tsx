import { useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { usePlatformCapability } from '@lody/platform/react';
import * as S from '@lody/shared';
import { activeWorkspaceRuntimeAtom, userAtom } from '@/atoms';
import { isElectronRenderer } from '@/lib/electron';
import { verifyRemotePreviewStatus } from '@/lib/preview-health-probe';
import * as Url from '@/lib/session-browser-url';
import * as Cache from './managed-preview-frame-cache';
import { rememberSessionRemotePreview } from './session-browser-resume-state';

export function SessionPreviewPreload(p: {
  session: S.SessionMeta;
  preview?: S.SessionPreviewDocState;
}) {
  const rt = useAtomValue(activeWorkspaceRuntimeAtom);
  const uid = useAtomValue(userAtom)?.id;
  const enabled = usePlatformCapability('remotePreview');
  const title = useTranslation().t('sessions.browser.managedFrameTitle', 'Managed preview');
  const tgt = p.preview?.candidate?.status === 'available' ? p.preview.candidate.target : undefined;
  const candUrl = tgt ? S.formatPreviewTargetUrl(tgt) : null;
  const conn = Url.hasUsableManagedPreviewUrl(p.preview?.connection) ? p.preview.connection : null;
  const epId = p.preview?.connection?.status === 'active' ? p.preview.connection.endpointId : null;
  const { id, machineId: mid, isArchived } = p.session;

  useEffect(() => {
    const ro =
      rt?.contentMode === 'e2ee' &&
      rt.protectedCodeCollabRole &&
      rt.protectedCodeCollabRole.get() !== 'write';
    const ready = enabled && !isArchived && rt && !ro && uid && candUrl && epId;
    if (!ready || !Cache.canPrepareManagedPreviewFrame(id)) return;
    let dead = false;
    let started = false;
    let rel: (() => void) | undefined;
    const ac = new AbortController();

    const run = async () => {
      if (started || dead || document.hidden) return;
      started = true;
      try {
        if (isElectronRenderer() && (await rt.resolveMachineTargetPlane?.(mid)) !== 'cloud') return;
        const addr = S.parseBrowserAddress(candUrl);
        if (dead || addr.engine !== 'managed-preview' || !addr.target) return;
        const dc = conn && Url.samePreviewTargetOrigin(conn.target, addr.target) ? conn : undefined;
        const res = await verifyRemotePreviewStatus({
          directCandidate: dc,
          renewDirect: false,
          signal: ac.signal,
          stopOnDirectFailure: true,
          requestStatus: () => rt.requestSessionPreviewStatus(mid, id, uid),
        });
        if (dead || document.hidden || res.kind !== 'ok') return;
        const c = res.connection;
        if (!Url.hasUsableManagedPreviewUrl(c) || c.endpointId !== epId) return;
        if (!Url.samePreviewTargetOrigin(c.target, addr.target)) return;
        rememberSessionRemotePreview(id, c, res.expiresAt);
        rel = Cache.prepareManagedPreviewFrame(
          id,
          Url.buildManagedViewerUrl(c.publicUrl, addr.target),
          title
        );
      } catch {
        /* optional */
      }
    };

    const onVis = () =>
      document.hidden ? (started && (dead = true), ac.abort(), rel?.()) : void run();
    document.addEventListener('visibilitychange', onVis);
    void run();
    return () => (
      (dead = true),
      ac.abort(),
      document.removeEventListener('visibilitychange', onVis),
      rel?.()
    );
  }, [enabled, rt, uid, id, mid, isArchived, candUrl, epId, conn, title]);
  return null;
}

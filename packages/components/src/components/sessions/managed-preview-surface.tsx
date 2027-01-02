import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { SessionMeta, VisualAnnotationReferencePayload } from '@lody/shared';
import * as VA from '@lody/shared/visual-annotation-inspector';
import { createVisualAnnotationReferenceFromPreviewComment as toRef } from '@lody/shared/preview-comment-types';
import { userAtom } from '@/atoms';
import { toast } from '@/lib/toast';
import { VisualAnnotationDraftComposer } from '@/components/preview/visual-annotation-draft-composer';
import { VisualAnnotationCommentsOverlay } from '@/components/preview/visual-annotation-comments-overlay';
import { getVisiblePreviewVisualComments } from '@/components/preview/preview-visual-comments';
import {
  UnifiedAnnotationSurface,
  UnifiedAnnotationToolbar,
  createAnnotationId,
  formatUnifiedAnnotationComment,
  renderAnnotationsToCanvas,
  sanitizeExportMetadata,
  useUnifiedAnnotation,
  type AnnotationPoint,
  type ResolvedPinTarget,
} from '@/components/annotation';
import { encodeSelectionImage, type DocumentSelection } from '@/lib/document-selection';
import {
  EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS,
  getVisualAnnotationReferenceKey,
} from '@/components/chat/visual-annotation-reference-state';
import { usePreviewVisualCommentDoc } from '@/hooks/use-preview-visual-comment-doc';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import { resolveActiveAssistantTurnIdFromIndex } from '@/lib/conversation-view';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { getManagedPageKey } from '@/lib/session-browser-url';
import {
  useManagedPreviewFrame,
  type ManagedPreviewFrameOptions,
} from './use-managed-preview-frame';
import { useManagedPreviewFocus, type DockedPreviewFocusTarget } from './use-managed-preview-focus';

const s = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    flex: 1,
    overflow: 'hidden',
  },
  root: {
    position: 'relative',
    minHeight: 0,
    flex: 1,
    overflow: 'hidden',
    backgroundColor: '#fff',
  },
  host: { width: '100%', height: '100%' },
  spin: { position: 'absolute', top: 12, right: 12, zIndex: 10, pointerEvents: 'none' },
  muted: { color: colors.secondaryLabel },
  draft: { position: 'absolute', zIndex: 30, top: 12, left: 12 },
});

const DRAFT_ID = '__lody_visual_annotation_draft__';
type Anchor = VA.ResolveVisualAnnotationAnchorsMessage['payload']['anchors'][number];
// Percentages in translate() use the rendered composer size, including font scaling.
const draftOffset = (position: number, extent: number) =>
  `clamp(0px, ${Math.round(position - 12)}px, ${extent - 24}px - 100%)`;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isFin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const errToast = (msg: string, e: unknown) =>
  toast.error(msg, { description: e instanceof Error ? e.message : String(e) });
const isTargetMsg = (
  d: unknown
): d is { requestId?: string; payload: VA.VisualAnnotationInspectPayload } => {
  if (!isRec(d) || d.type !== VA.VISUAL_ANNOTATION_TARGET_MESSAGE_TYPE || !isRec(d.payload))
    return false;
  const { page: pg, target: t, click, ancestors, nearbyText, style } = d.payload;
  const vp = isRec(pg) && isStr(pg.url) && isRec(pg.viewport) ? pg.viewport : null;
  const tOk = isRec(t) && [t.tag, t.selector].every(isStr) && isRec(t.rect) && isFin(t.rect.left);
  return Boolean(
    vp &&
    [vp.width, vp.height].every(isFin) &&
    tOk &&
    [click, nearbyText, style].every(isRec) &&
    Array.isArray(ancestors)
  );
};
const isViewportMsg = (d: unknown): d is { payload: VA.ManagedBrowserViewportMessage['payload'] } =>
  isRec(d) &&
  d.type === VA.MANAGED_BROWSER_VIEWPORT_MESSAGE_TYPE &&
  isRec(d.payload) &&
  isFin(d.payload.scrollX) &&
  isFin(d.payload.scrollY);
const isResolvedMsg = (
  d: unknown
): d is { payload: { results: VA.VisualAnnotationResolvedAnchor[] } } =>
  isRec(d) &&
  d.type === VA.VISUAL_ANNOTATION_ANCHORS_RESOLVED_MESSAGE_TYPE &&
  isRec(d.payload) &&
  Array.isArray(d.payload.results) &&
  d.payload.results.every((r) => isRec(r) && isStr(r.commentId) && typeof r.resolved === 'boolean');
const draftPos = (
  dp: VA.VisualAnnotationInspectPayload,
  vp: { width: number; height: number },
  da?: VA.VisualAnnotationResolvedAnchor
) => {
  const r = da?.resolved ? da.rectRatio : undefined;
  const sx = dp.page.viewport.width > 0 ? vp.width / dp.page.viewport.width : 1;
  const sy = dp.page.viewport.height > 0 ? vp.height / dp.page.viewport.height : 1;
  const [l, w, b] = r
    ? [r.x * vp.width, r.width * vp.width, (r.y + r.height) * vp.height]
    : [dp.target.rect.left * sx, dp.target.rect.width * sx, dp.target.rect.bottom * sy];
  const x = draftOffset(l + Math.min(w, 24), vp.width);
  const y = draftOffset(b + 12, vp.height);
  return { transform: `translate(${x}, ${y})` };
};

type Props = Omit<
  ManagedPreviewFrameOptions,
  | 'hostRef'
  | 'sessionId'
  | 'title'
  | 'invalidRuntimeUrlMessage'
  | 'onRuntimeMessage'
  | 'captureEscape'
  | 'onFrameFocus'
  | 'onFrameExitFocus'
> & {
  session: SessionMeta;
  cacheKey?: string;
  className?: string;
  visualAnnotationReferenceKeys?: readonly string[];
  onAddVisualAnnotationToChat?: (r: VisualAnnotationReferencePayload) => boolean | void;
  onToggleVisualAnnotationInChat?: (r: VisualAnnotationReferencePayload) => boolean | void;
  onAddSelectionToChat?: (selection: DocumentSelection) => boolean;
  onCloseAnnotation?: () => void;
  focusCapture?: DockedPreviewFocusTarget;
};

export function ManagedPreviewSurface(p: Props) {
  const { t } = useTranslation();
  const user = useAtomValue(userAtom);
  const { history: convView } = useSessionDoc(p.session.id);
  useConversationVersion(convView);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const surfRef = useRef<HTMLDivElement | null>(null);
  const trackedRef = useRef<ReadonlySet<string>>(new Set());
  const [vp, setVp] = useState({ width: 0, height: 0 });
  const [draft, setDraft] = useState<{
    target: VA.VisualAnnotationInspectPayload;
    body: string;
    busy: boolean;
  } | null>(null);
  const [cUi, setCUi] = useState<{ activeId: string | null; collapsed: string[] }>({
    activeId: null,
    collapsed: [],
  });
  const [anchors, setAnchors] = useState<Record<string, VA.VisualAnnotationResolvedAnchor>>({});
  const [pageScroll, setPageScroll] = useState<AnnotationPoint>({ x: 0, y: 0 });
  const [exporting, setExporting] = useState(false);
  const pendingInspectResolvers = useRef(
    new Map<string, (payload: VA.VisualAnnotationInspectPayload | null) => void>()
  );
  const annotationSurfaceKey = useMemo(
    () => `web:${p.session.id}:${getManagedPageKey(p.logicalUrl, p.logicalUrl)}`,
    [p.logicalUrl, p.session.id]
  );
  const annotationController = useUnifiedAnnotation(annotationSurfaceKey);
  const commentUser = useMemo(
    () => (user?.id ? { id: user.id, name: user.name ?? user.email ?? undefined } : null),
    [user?.email, user?.id, user?.name]
  );
  const commentDoc = usePreviewVisualCommentDoc(p.session.id, {
    enabled: true,
    currentUser: commentUser,
  });
  const comments = useMemo(() => {
    const key = getManagedPageKey(p.logicalUrl, p.logicalUrl);
    return getVisiblePreviewVisualComments(commentDoc.comments).filter(
      (c) => getManagedPageKey(c.anchor.page.url, p.logicalUrl) === key
    );
  }, [commentDoc.comments, p.logicalUrl]);
  const tracked = useMemo<Anchor[]>(
    () => [
      ...comments.map((c) => ({ commentId: c.id, anchor: c.anchor })),
      ...(draft
        ? [{ commentId: DRAFT_ID, anchor: VA.createMinimalVisualAnnotationAnchor(draft.target) }]
        : []),
    ],
    [comments, draft?.target]
  );
  const invalidUrlMsg = t(
    'sessions.browser.errors.invalidRuntimePageUrl',
    'The managed preview runtime reported an invalid page URL.'
  );
  const sendAnchors = (anchorsList: readonly Anchor[]) => (
    (trackedRef.current = new Set(anchorsList.map((a) => a.commentId))),
    postToPreview({
      type: VA.RESOLVE_VISUAL_ANNOTATION_ANCHORS_MESSAGE_TYPE,
      payload: { anchors: anchorsList },
    })
  );
  const tx = React.startTransition;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { captureEscape, onFrameFocus, onFrameExitFocus } = useManagedPreviewFocus(
    frameRef,
    p.focusCapture
  );
  const { iframeRef, iframeLoaded, postToPreview, mapRuntimeUrl } = useManagedPreviewFrame({
    ...p,
    hostRef,
    sessionId: p.cacheKey ?? p.session.id,
    title: t('sessions.browser.managedFrameTitle', 'Managed preview'),
    captureEscape,
    invalidRuntimeUrlMessage: invalidUrlMsg,
    onFrameFocus,
    onFrameExitFocus,
    onBrowserStateChange: (st) => (p.onBrowserStateChange?.(st), sendAnchors(tracked)),
    onRuntimeMessage: (data) => {
      if (isViewportMsg(data)) {
        const nextX = data.payload.scrollX;
        const nextY = data.payload.scrollY;
        setPageScroll((prev) =>
          prev.x === nextX && prev.y === nextY ? prev : { x: nextX, y: nextY }
        );
        return;
      }
      if (isResolvedMsg(data)) {
        const res = data.payload.results.filter((r) => trackedRef.current.has(r.commentId));
        return tx(() => setAnchors(Object.fromEntries(res.map((r) => [r.commentId, r]))));
      }
      if (!isTargetMsg(data)) return;
      try {
        const url = mapRuntimeUrl(data.payload.page.url);
        const page = { ...data.payload.page, url, pathname: new URL(url).pathname };
        const mappedPayload: VA.VisualAnnotationInspectPayload = { ...data.payload, page };
        if (data.requestId && pendingInspectResolvers.current.has(data.requestId)) {
          const resolve = pendingInspectResolvers.current.get(data.requestId)!;
          pendingInspectResolvers.current.delete(data.requestId);
          resolve(mappedPayload);
          return;
        }
        tx(() => setDraft({ target: mappedPayload, body: '', busy: false }));
      } catch {
        if (data.requestId && pendingInspectResolvers.current.has(data.requestId)) {
          const resolve = pendingInspectResolvers.current.get(data.requestId)!;
          pendingInspectResolvers.current.delete(data.requestId);
          resolve(null);
        }
        p.onRuntimeError?.(invalidUrlMsg);
      }
    },
  });
  useLayoutEffect(() => {
    frameRef.current = iframeRef.current;
  });

  useLayoutEffect(() => {
    const el = surfRef.current;
    if (!el) return;
    const measure = () => setVp({ width: el.clientWidth, height: el.clientHeight });
    return (measure(), observeResizeOnAnimationFrame(el, measure));
  }, []);
  useEffect(() => (setDraft(null), setAnchors({})), [p.documentHtml, p.session.id, p.viewerUrl]);
  useEffect(() => {
    if (!iframeLoaded || tracked.length === 0) setAnchors({});
    if (iframeLoaded) sendAnchors(tracked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iframeLoaded, postToPreview, tracked]);
  const createFail = t('sessions.preview.annotation.createFailed', 'Failed to add preview comment');
  const resFail = t(
    'sessions.preview.annotation.resolveFailed',
    'Failed to update preview comment'
  );
  const submitDraft = async () => {
    if (!draft || !draft.body.trim() || draft.busy) return;
    setDraft((d) => d && { ...d, busy: true });
    try {
      const turnId =
        (convView && resolveActiveAssistantTurnIdFromIndex(convView)) ||
        p.session.latestUserMsgId ||
        p.session.id;
      const c = await commentDoc.createComment({
        turnId,
        body: draft.body,
        anchor: VA.createMinimalVisualAnnotationAnchor(draft.target),
      });
      p.onAddVisualAnnotationToChat?.(toRef(c));
      const rest = comments
        .filter((x) => x.id !== c.id)
        .map((x) => ({ commentId: x.id, anchor: x.anchor }));
      sendAnchors([...rest, { commentId: c.id, anchor: c.anchor }]);
      (setCUi((cur) => ({ activeId: c.id, collapsed: cur.collapsed.filter((id) => id !== c.id) })),
        setDraft(null));
    } catch (e) {
      (setDraft((d) => d && { ...d, busy: false }), errToast(createFail, e));
    }
  };
  const onToggleCol = (id: string) =>
    setCUi((c) => ({
      ...c,
      collapsed: c.collapsed.includes(id)
        ? c.collapsed.filter((x) => x !== id)
        : [...c.collapsed, id],
    }));
  const onToggleRes = (arg: Parameters<typeof commentDoc.toggleResolved>[0]) =>
    void commentDoc.toggleResolved(arg).catch((e) => errToast(resFail, e));
  const ids = new Set(comments.map((c) => c.id));
  const refKeys = new Set(
    p.visualAnnotationReferenceKeys ?? EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS
  );
  const stagedIds = comments
    .filter((c) => refKeys.has(getVisualAnnotationReferenceKey(toRef(c))))
    .map((c) => c.id);
  const resolveWebPinTarget = useCallback(
    async (
      _logicalPoint: AnnotationPoint,
      clientPoint: AnnotationPoint
    ): Promise<ResolvedPinTarget | null> => {
      const box = surfRef.current?.getBoundingClientRect();
      if (!box || !iframeLoaded) return null;
      const clientX = clientPoint.x - box.left;
      const clientY = clientPoint.y - box.top;
      const requestId = createAnnotationId('inspect');
      const payload = await new Promise<VA.VisualAnnotationInspectPayload | null>((resolve) => {
        const timer = window.setTimeout(() => {
          pendingInspectResolvers.current.delete(requestId);
          resolve(null);
        }, 450);
        pendingInspectResolvers.current.set(requestId, (result) => {
          window.clearTimeout(timer);
          resolve(result);
        });
        postToPreview({
          type: VA.VISUAL_ANNOTATION_INSPECT_POINT_MESSAGE_TYPE,
          requestId,
          clientX,
          clientY,
        });
      });
      if (!payload) return null;
      const tEl = payload.target;
      const sx = payload.page.viewport.scrollX;
      const sy = payload.page.viewport.scrollY;
      const targetLabel = `${tEl.tag.toLowerCase()}${tEl.id ? `#${tEl.id}` : ''}`;
      return {
        rect: {
          x: tEl.rect.left + sx,
          y: tEl.rect.top + sy,
          width: tEl.rect.width,
          height: tEl.rect.height,
        },
        targetLabel,
        targetText: tEl.text?.trim() || undefined,
        targetSelector: tEl.selector,
        pageUrl: payload.page.url,
      };
    },
    [iframeLoaded, postToPreview]
  );

  const exportWebAnnotationsToChat = useCallback(async () => {
    if (exporting || !annotationController.hasUnsentChanges) return;
    setExporting(true);
    try {
      const { marks, pins } = annotationController.state;
      const sanitized = sanitizeExportMetadata({
        pageUrl: p.logicalUrl,
        marks,
        pins,
      });
      const width = Math.max(1, Math.round(vp.width || 960));
      const height = Math.max(1, Math.round(vp.height || 640));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // Best-effort same-origin DOM rasterization (static HTML preview & local fixtures).
        try {
          const iframeDoc = iframeRef.current?.contentDocument;
          if (iframeDoc?.documentElement) {
            const { snapdom } = await import('@zumer/snapdom');
            const snap = await snapdom.toCanvas(iframeDoc.documentElement, {
              clip: { x: pageScroll.x, y: pageScroll.y, width, height },
              scale: 1,
              dpr,
              compress: false,
              cache: 'disabled',
            });
            ctx.drawImage(snap, 0, 0, canvas.width, canvas.height);
          }
        } catch {
          // Cross-origin preview iframe: keep clean annotated canvas without failing export.
        }
        renderAnnotationsToCanvas(ctx, marks, sanitized.pins, {
          scaleX: dpr,
          scaleY: dpr,
          offsetX: pageScroll.x,
          offsetY: pageScroll.y,
        });
      }
      const image = await encodeSelectionImage(canvas, sanitized.pageUrl || 'webpage', 'image/png');
      const comment = formatUnifiedAnnotationComment({
        pageUrl: p.logicalUrl,
        marks,
        pins,
      });
      const selection: DocumentSelection = {
        path: sanitized.pageUrl || p.logicalUrl,
        location: t('sessions.annotation.webPageLocation', 'Web page'),
        comment,
        image,
      };
      if (p.onAddSelectionToChat) {
        const accepted = p.onAddSelectionToChat(selection);
        if (!accepted) {
          toast.error(t('sessions.annotation.exportRejected', 'Could not add annotations to chat'));
          return;
        }
      }
      annotationController.markExported();
      toast.success(t('sessions.annotation.addedToChat', 'Annotations added to chat'));
    } catch (error) {
      errToast(t('sessions.annotation.exportFailed', 'Could not export annotations'), error);
    } finally {
      setExporting(false);
    }
  }, [
    annotationController,
    exporting,
    iframeRef,
    p,
    pageScroll.x,
    pageScroll.y,
    t,
    vp.height,
    vp.width,
  ]);

  const rootStyle = stylex.props(s.root);
  const shellStyle = stylex.props(s.shell);
  const da = anchors[DRAFT_ID];
  const r = da?.rect;
  const inVp = !r || (r.right > 0 && r.bottom > 0 && r.left < vp.width && r.top < vp.height);
  const draftVis = !da || (da.resolved && inVp);
  const dt = draft?.target.target;
  const label = dt
    ? `${dt.tag.toLowerCase()}${dt.id ? `#${dt.id}` : ''}${dt.text?.trim() ? ` "${dt.text.trim().slice(0, 80)}"` : ''}`
    : '';
  const onSend = p.onToggleVisualAnnotationInChat
    ? (c: (typeof comments)[number]) => p.onToggleVisualAnnotationInChat!(toRef(c))
    : undefined;

  return (
    <div {...shellStyle} className={[shellStyle.className, p.className].filter(Boolean).join(' ')}>
      {p.annotationEnabled ? (
        <UnifiedAnnotationToolbar
          controller={annotationController}
          onSubmit={p.onAddSelectionToChat ? exportWebAnnotationsToChat : undefined}
          submitting={exporting}
          onClose={() => p.onCloseAnnotation?.()}
        />
      ) : null}
      <div
        ref={surfRef}
        {...rootStyle}
        onWheel={
          p.annotationEnabled
            ? (event) => {
                postToPreview({
                  type: VA.MANAGED_BROWSER_SCROLL_MESSAGE_TYPE,
                  deltaX: event.deltaX,
                  deltaY: event.deltaY,
                });
              }
            : undefined
        }
      >
        {!iframeLoaded && (
          <div {...stylex.props(s.spin, s.muted)}>
            <Spinner size="medium" />
          </div>
        )}
        <div ref={hostRef} {...stylex.props(s.host)} />
        {vp.width > 0 && vp.height > 0 ? (
          <UnifiedAnnotationSurface
            controller={annotationController}
            active={p.annotationEnabled}
            showWhenInactive
            logicalWidth={vp.width}
            logicalHeight={vp.height}
            scrollOffset={pageScroll}
            onResolveClickTarget={resolveWebPinTarget}
          />
        ) : null}
        <VisualAnnotationCommentsOverlay
          comments={comments}
          viewport={vp}
          collapsedCommentIds={cUi.collapsed.filter((id) => ids.has(id))}
          activeCommentId={cUi.activeId && ids.has(cUi.activeId) ? cUi.activeId : null}
          onSelectComment={(activeId) => setCUi((c) => ({ ...c, activeId }))}
          onToggleCollapsed={onToggleCol}
          onToggleResolved={onToggleRes}
          onSendToChat={onSend}
          stagedCommentIds={stagedIds}
          resolvedAnchors={anchors}
        />
        {p.annotationEnabled && draft && draftVis && (
          <VisualAnnotationDraftComposer
            className={stylex.props(s.draft).className}
            style={draftPos(draft.target, vp, da)}
            targetLabel={label}
            value={draft.body}
            submitting={draft.busy}
            onChange={(body) => setDraft((d) => d && { ...d, body })}
            onCancel={() => setDraft(null)}
            onSubmit={() => void submitDraft()}
            autoFocus
          />
        )}
      </div>
    </div>
  );
}

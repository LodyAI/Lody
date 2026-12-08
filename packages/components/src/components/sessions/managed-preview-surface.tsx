import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Send, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { field as fieldTokens } from '@lody/ui/field/field.tokens.stylex';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { SessionMeta, VisualAnnotationReferencePayload } from '@lody/shared';
import * as VA from '@lody/shared/visual-annotation-inspector';
import { createVisualAnnotationReferenceFromPreviewComment as toRef } from '@lody/shared/preview-comment-types';
import { userAtom } from '@/atoms';
import { toast } from '@/lib/toast';
import { VisualAnnotationCommentsOverlay } from '@/components/preview/visual-annotation-comments-overlay';
import { getVisiblePreviewVisualComments } from '@/components/preview/preview-visual-comments';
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
import {
  useManagedPreviewFocus,
  type DockedPreviewFocusTarget,
} from './use-managed-preview-focus';

const s = stylex.create({
  ta: {
    [fieldTokens.textareaMinHeight]: 'calc(var(--spacing) * 20)',
    [fieldTokens.background]: 'hsl(var(--background) / 1)',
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
  draft: { position: 'absolute', zIndex: 30, width: 280, padding: 12, borderRadius: 6 },
  draftMax: { maxWidth: 'calc(100% - 24px)' },
  draftBox: { borderWidth: 1, borderStyle: 'solid', borderColor: colors.separator },
  draftBg: { backgroundColor: 'hsl(var(--popover))', color: 'hsl(var(--popover-foreground))' },
  shadow: { boxShadow: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)' },
  head: { display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 8 },
  hCol: { minWidth: 0, flex: 1 },
  title: { fontSize: 12, lineHeight: '16px', fontWeight: 600 },
  tgt: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 10 },
  mono: { fontFamily: 'monospace' },
  sub: { display: 'flex', justifyContent: 'flex-end', marginTop: 8 },
});

const DRAFT_ID = '__lody_visual_annotation_draft__';
type Anchor = VA.ResolveVisualAnnotationAnchorsMessage['payload']['anchors'][number];
const clamp = (v: number, m: number) =>
  Math.round(Math.min(Math.max(v, 12), Math.max(12, m)) * 100) / 100;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isFin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const errToast = (msg: string, e: unknown) =>
  toast.error(msg, { description: e instanceof Error ? e.message : String(e) });
const isTargetMsg = (d: unknown): d is { payload: VA.VisualAnnotationInspectPayload } => {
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
  return { left: clamp(l + Math.min(w, 24), vp.width - 292), top: clamp(b + 12, vp.height - 220) };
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
      if (isResolvedMsg(data)) {
        const res = data.payload.results.filter((r) => trackedRef.current.has(r.commentId));
        return tx(() => setAnchors(Object.fromEntries(res.map((r) => [r.commentId, r]))));
      }
      if (!isTargetMsg(data)) return;
      try {
        const url = mapRuntimeUrl(data.payload.page.url);
        const page = { ...data.payload.page, url, pathname: new URL(url).pathname };
        tx(() => setDraft({ target: { ...data.payload, page }, body: '', busy: false }));
      } catch {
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
  const rootStyle = stylex.props(s.root);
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
    <div
      ref={surfRef}
      {...rootStyle}
      className={[rootStyle.className, p.className].filter(Boolean).join(' ')}
    >
      {!iframeLoaded && (
        <div {...stylex.props(s.spin, s.muted)}>
          <Spinner size="medium" />
        </div>
      )}
      <div ref={hostRef} {...stylex.props(s.host)} />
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
        <div
          data-lody-visual-comment-draft="true"
          {...stylex.props(s.draft, s.draftMax, s.draftBox, s.draftBg, s.shadow)}
          style={draftPos(draft.target, vp, da)}
        >
          <div {...stylex.props(s.head)}>
            <div {...stylex.props(s.hCol)}>
              <div {...stylex.props(s.title)}>
                {t('sessions.preview.annotation.addComment', 'Add comment')}
              </div>
              <div {...stylex.props(s.tgt, s.mono, s.muted)}>{label}</div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={t('common.cancel', 'Cancel')}
              onClick={() => setDraft(null)}
            >
              <X size={14} />
            </Button>
          </div>
          <Textarea
            value={draft.body}
            onChange={(e) => setDraft((d) => d && { ...d, body: e.target.value })}
            placeholder={t('sessions.preview.annotation.placeholder', 'Describe the change...')}
            {...stylex.props(s.ta)}
            resize="none"
            style={{ fontSize: 'var(--text-xs)', lineHeight: 'var(--text-xs--line-height)' }}
            autoFocus
          />
          <div {...stylex.props(s.sub)}>
            <Button
              type="button"
              size="small"
              disabled={!draft.body.trim() || draft.busy}
              onClick={() => void submitDraft()}
            >
              {draft.busy ? <Spinner diameter="calc(var(--spacing) * 3.5)" /> : <Send size={14} />}
              {t('sessions.preview.annotation.send', 'Send')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

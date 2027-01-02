import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText, X } from 'lucide-react';
import { DocumentSelectionTooltip as Tooltip } from './document-selection-tooltip';
import { Button } from '@lody/ui/button';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { WINDOW_CAPTION_CLEAR_TOP } from '@/ui/window-drag-region';
import { encodeSelectionImage, type DocumentSelection } from '@/lib/document-selection';
import {
  UnifiedAnnotationSurface,
  UnifiedAnnotationToolbar,
  formatUnifiedAnnotationComment,
  renderAnnotationsToCanvas,
  sanitizeExportMetadata,
  useUnifiedAnnotation,
} from '@/components/annotation';

const SAFE_AREA_LEFT = 'max(16px, var(--safe-area-left, env(safe-area-inset-left, 0px)))';
const SAFE_AREA_RIGHT = 'max(16px, var(--safe-area-right, env(safe-area-inset-right, 0px)))';
const SAFE_AREA_BOTTOM = 'max(20px, var(--safe-area-bottom, env(safe-area-inset-bottom, 0px)))';
// Matches the 80px macOS traffic-light clearance used by ZoomableImageViewer.
const MAC_TRAFFIC_LIGHT_CLEAR_LEFT =
  'max(80px, var(--safe-area-left, env(safe-area-inset-left, 0px)))';

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', minHeight: 0, color: colors.label },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    padding: space[3],
    paddingBottom: space[2],
    minWidth: 0,
  },
  source: {
    display: 'flex',
    flex: '1 1 auto',
    gap: space[1],
    minWidth: 0,
    alignItems: 'center',
    fontSize: '0.75rem',
    color: colors.secondaryLabel,
  },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  location: { flexShrink: 0 },
  markupHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBottom: space[2],
    minWidth: 0,
  },
  markupSource: {
    display: 'flex',
    flex: '1 1 auto',
    minWidth: 0,
    alignItems: 'center',
    fontSize: '0.8125rem',
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  markupPill: {
    alignItems: 'center',
    gap: space[1],
    padding: space[1],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: `${shadow.popover}, inset 0 0 0 1px ${colors.separator}`,
  },
  markupActions: {
    display: 'inline-flex',
    flexShrink: 0,
  },
  preview: { paddingInline: space[3], maxHeight: 'min(32dvh, 280px)', overflow: 'auto' },
  markupPreview: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
    boxSizing: 'border-box',
    overflow: 'hidden',
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  markupRoot: { position: 'relative', width: '100%', height: '100%', minHeight: 0 },
  canvasWrap: {
    position: 'relative',
    width: 'fit-content',
    maxWidth: '100%',
    marginInline: 'auto',
  },
  markupCanvasWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    maxHeight: '100%',
  },
  canvas: {
    display: 'block',
    maxWidth: '100%',
    height: 'auto',
    touchAction: 'none',
    cursor: 'default',
    marginInline: 'auto',
    borderRadius: radius.mini,
  },
  markupCanvas: {
    maxHeight: 'calc(100dvh - 196px)',
    maxWidth: '100%',
    width: 'auto',
    height: 'auto',
    objectFit: 'contain',
    boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.14)',
  },
  excerpt: {
    margin: 0,
    paddingLeft: space[2],
    borderLeftWidth: 2,
    borderLeftStyle: 'solid',
    borderLeftColor: colors.accent,
    fontFamily: 'inherit',
    fontSize: '0.75rem',
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
    maxHeight: '4.5em',
    overflow: 'auto',
  },
  comment: { padding: space[3] },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    paddingInline: space[3],
    paddingBottom: space[3],
  },
  markupDock: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    flexShrink: 0,
    gap: space[2],
    paddingTop: space[2],
    paddingLeft: SAFE_AREA_LEFT,
    paddingRight: SAFE_AREA_RIGHT,
    paddingBottom: SAFE_AREA_BOTTOM,
    width: '100%',
    boxSizing: 'border-box',
  },
  toolDivider: {
    width: '1px',
    height: '18px',
    marginInline: '2px',
    backgroundColor: colors.separator,
    flexShrink: 0,
  },
  spacer: { flex: '1 1 auto' },
  error: {
    paddingInline: space[3],
    paddingBottom: space[3],
    fontSize: '0.75rem',
    color: colors.destructive,
  },
  markupError: {
    paddingBottom: 0,
    textAlign: 'center',
  },
});

export function DocumentSelectionEditor({
  selection,
  image,
  onCancel,
  onAdd,
  autoFocus = true,
  allowMarkup = false,
  onDirtyChange,
}: {
  readonly selection: DocumentSelection;
  readonly image?: HTMLCanvasElement;
  readonly autoFocus?: boolean;
  readonly allowMarkup?: boolean;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onCancel: () => void;
  readonly onAdd: (selection: DocumentSelection) => boolean;
}) {
  const { t } = useTranslation();
  const fullscreen = useElectronFullscreen();
  const clearMacTrafficLights = isMacOSElectronRenderer() && !fullscreen;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);

  const surfaceKey = useMemo(
    () => `image-markup:${selection.path}:${image?.width ?? 0}x${image?.height ?? 0}`,
    [image?.height, image?.width, selection.path]
  );
  const annotationController = useUnifiedAnnotation(surfaceKey);

  useEffect(() => {
    alive.current = true;
    if (autoFocus && !allowMarkup) commentRef.current?.focus({ preventScroll: true });
    return () => {
      alive.current = false;
    };
  }, [allowMarkup, autoFocus]);

  const dirtyRef = useRef(onDirtyChange);
  dirtyRef.current = onDirtyChange;
  useEffect(() => {
    dirtyRef.current?.(comment.length > 0 || (allowMarkup && annotationController.hasContent));
  }, [allowMarkup, annotationController.hasContent, comment]);

  const paintBase = useCallback(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context || !image) return;
    canvas.width = image.width;
    canvas.height = image.height;
    context.drawImage(image, 0, 0);
  }, [image]);

  useEffect(() => {
    paintBase();
  }, [paintBase]);

  const add = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let file: File | undefined;
      let resolvedComment = comment;
      if (allowMarkup && image) {
        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = image.width;
        exportCanvas.height = image.height;
        const ctx = exportCanvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(image, 0, 0);
          const { marks, pins } = annotationController.state;
          const sanitized = sanitizeExportMetadata({ marks, pins });
          renderAnnotationsToCanvas(ctx, marks, sanitized.pins, { scaleX: 1, scaleY: 1 });
        }
        file = await encodeSelectionImage(exportCanvas, selection.path, 'image/jpeg');
        resolvedComment = annotationController.hasContent
          ? formatUnifiedAnnotationComment({
              marks: annotationController.state.marks,
              pins: annotationController.state.pins,
            })
          : '';
      } else if (canvasRef.current) {
        file = await encodeSelectionImage(canvasRef.current, selection.path, 'image/png');
      }
      if (!alive.current) return;
      if (
        !onAdd({
          ...selection,
          comment: resolvedComment,
          ...(file ? { image: file } : {}),
        })
      ) {
        throw new Error('Composer unavailable');
      }
      if (allowMarkup) {
        annotationController.markExported();
      }
    } catch {
      if (alive.current)
        setError(
          t(
            'sessions.fileViewer.selection.addFailed',
            'Could not add the selection. Check the open chat and attachment limits, then retry.'
          )
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const fileName = selection.path.split(/[\\/]/).pop() || selection.path;
  return (
    <section
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key === 'Enter' &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          void add();
        }
        if (event.key === 'Escape' && !busy) {
          if (
            allowMarkup &&
            (annotationController.activePinId ||
              annotationController.editingTextId ||
              annotationController.selectedMarkId)
          ) {
            return;
          }
          event.stopPropagation();
          event.preventDefault();
          onCancel();
        }
      }}
      {...stylex.props(styles.root, allowMarkup && styles.markupRoot)}
      aria-label={t('sessions.fileViewer.selection.editor', 'Selection annotation')}
    >
      {allowMarkup ? (
        <div
          {...stylex.props(styles.markupHeader)}
          style={{
            paddingTop: clearMacTrafficLights ? '5px' : WINDOW_CAPTION_CLEAR_TOP,
            paddingLeft: clearMacTrafficLights ? MAC_TRAFFIC_LIGHT_CLEAR_LEFT : SAFE_AREA_LEFT,
            paddingRight: SAFE_AREA_RIGHT,
          }}
        >
          <div {...stylex.props(styles.markupSource)} title={selection.path}>
            <span {...stylex.props(styles.name)}>{fileName}</span>
          </div>
          <div {...stylex.props(styles.markupPill, styles.markupActions)}>
            <Button size="mini" variant="ghost" onClick={onCancel} disabled={busy}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button size="mini" onClick={() => void add()} disabled={busy}>
              {t('common.done', 'Done')}
            </Button>
            <span aria-hidden="true" {...stylex.props(styles.toolDivider)} />
            <Tooltip content={t('common.close', 'Close')}>
              <Button
                size="mini"
                variant="ghost"
                icon
                aria-label={t('common.close', 'Close')}
                onClick={onCancel}
                disabled={busy}
              >
                <X size={14} aria-hidden />
              </Button>
            </Tooltip>
          </div>
        </div>
      ) : (
        <div {...stylex.props(styles.header)}>
          <div {...stylex.props(styles.source)} title={selection.path}>
            <FileText size={14} aria-hidden />
            <span {...stylex.props(styles.name)}>{fileName}</span>
            <span {...stylex.props(styles.location)}>· {selection.location}</span>
          </div>
          <Tooltip content={t('common.cancel', 'Cancel')}>
            <Button
              size="mini"
              variant="ghost"
              icon
              aria-label={t('common.cancel', 'Cancel')}
              onClick={onCancel}
              disabled={busy}
            >
              <X size={14} aria-hidden />
            </Button>
          </Tooltip>
        </div>
      )}
      <div {...stylex.props(allowMarkup ? styles.markupPreview : styles.preview)}>
        {image ? (
          <div {...stylex.props(styles.canvasWrap, allowMarkup && styles.markupCanvasWrap)}>
            <canvas
              ref={canvasRef}
              style={allowMarkup ? undefined : { width: image.style.width || image.width }}
              {...stylex.props(styles.canvas, allowMarkup && styles.markupCanvas)}
              role={allowMarkup ? undefined : 'img'}
              aria-label={
                allowMarkup
                  ? t('sessions.fileViewer.selection.markupCanvas', 'Draw on selected screenshot')
                  : t('sessions.fileViewer.selection.screenshotPreview', 'Selected screenshot')
              }
            />
            {allowMarkup ? (
              <UnifiedAnnotationSurface
                controller={annotationController}
                active={!busy}
                showWhenInactive
                logicalWidth={image.width}
                logicalHeight={image.height}
              />
            ) : null}
          </div>
        ) : null}
        {(selection.text?.length ?? 0) > 0 ? (
          <pre {...stylex.props(styles.excerpt)}>{selection.text}</pre>
        ) : null}
      </div>
      {allowMarkup && (image || error) ? (
        <div {...stylex.props(styles.markupDock)}>
          {error ? (
            <div role="alert" {...stylex.props(styles.error, styles.markupError)}>
              {error}
            </div>
          ) : null}
          {image ? (
            <UnifiedAnnotationToolbar
              variant="floating"
              controller={annotationController}
              onClose={onCancel}
            />
          ) : null}
        </div>
      ) : null}
      {!allowMarkup && (
        <>
          <div {...stylex.props(styles.comment)}>
            <Textarea
              appearance="bare"
              resize="none"
              rows={2}
              ref={commentRef}
              aria-label={t('sessions.fileViewer.selection.comment', 'Selection comment')}
              placeholder={t(
                'sessions.fileViewer.selection.commentPlaceholder',
                'Add an optional comment…'
              )}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              maxLength={10_000}
              disabled={busy}
            />
          </div>
          <div {...stylex.props(styles.footer)}>
            <span {...stylex.props(styles.spacer)} />
            <Button size="mini" onClick={() => void add()} disabled={busy}>
              {t('sessions.fileViewer.selection.add', 'Add to chat')}
            </Button>
          </div>
          {error ? (
            <div role="alert" {...stylex.props(styles.error)}>
              {error}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Pencil } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { getImageMimeTypeForPath } from '@/lib/image-file-preview';
import { encodeSelectionImage, type DocumentSelection } from '@/lib/document-selection';
import { toast } from '@/lib/toast';
import {
  ZoomableImageViewer,
  useImageExportContextMenu,
} from '@/components/shared/zoomable-image-viewer';
import { PendingImageMarkupDialog } from './pending-image-markup-dialog';
import {
  UnifiedAnnotationSurface,
  UnifiedAnnotationToolbar,
  formatUnifiedAnnotationComment,
  renderAnnotationsToCanvas,
  sanitizeExportMetadata,
  useUnifiedAnnotation,
} from '@/components/annotation';
import { MessageSelectionContext } from '@/components/ai-gui/message-selection';
import { SessionReadonlyContext } from '@/components/ai-gui/session-readonly-context';

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },
  container: {
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minHeight: 'calc(var(--spacing) * 0)',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'auto',
    padding: 'calc(var(--spacing) * 3)',
  },
  trigger: {
    display: 'flex',
    height: '100%',
    width: '100%',
    cursor: 'zoom-in',
    alignItems: 'center',
    justifyContent: 'center',
  },
  triggerInSelection: { cursor: 'default' },
  imageStage: {
    position: 'relative',
    display: 'inline-flex',
    maxHeight: '100%',
    maxWidth: '100%',
    lineHeight: 0,
  },
  image: { maxHeight: '100%', maxWidth: '100%', objectFit: 'contain', display: 'block' },
  floatingAnnotate: {
    position: 'absolute',
    top: space[2],
    right: space[2],
    zIndex: 10,
    borderRadius: radius.small,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
  },
});

interface SessionFileImagePreviewProps {
  readonly path: string;
  /** Raw bytes for binary images (png/jpeg/gif/webp/…). */
  readonly bytes?: Uint8Array;
  readonly url?: string;
  /** Source text for SVG files (which are classified as text, not binary). */
  readonly svgText?: string;
  readonly onAddSelectionToChat?: (selection: DocumentSelection) => boolean;
}

/**
 * Inline image preview backed by an object URL. Returns null when the path is
 * not a previewable image or no source is available, so callers can fall back
 * to other rendering (e.g. a binary notice or the code viewer).
 *
 * Uses <img src=blob:> rather than inlining SVG markup: it keeps the same code
 * path for raster and vector images and sandboxes SVGs (no script/external
 * resource execution).
 *
 * Tapping the fitted image opens the shared `ZoomableImageViewer`, the SAME
 * full-screen surface chat image blocks use, so pinch-to-zoom, double-tap,
 * drag-to-pan, and the top-right close button behave identically in both.
 */
export const SessionFileImagePreview = memo(function SessionFileImagePreview({
  path,
  bytes,
  svgText,
  url,
  onAddSelectionToChat,
}: SessionFileImagePreviewProps) {
  const { t } = useTranslation();
  const inMessageSelection = useContext(MessageSelectionContext) !== null;
  const readonly = useContext(SessionReadonlyContext) !== null;
  const mimeType = getImageMimeTypeForPath(path);
  const [objectUrl, setObjectUrl] = useState<string | undefined>(undefined);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [annotateInline, setAnnotateInline] = useState(false);
  const [markupFile, setMarkupFile] = useState<File | null>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [exporting, setExporting] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const annotationController = useUnifiedAnnotation(`image:${path}`);

  useEffect(() => {
    if (!mimeType) {
      setObjectUrl(undefined);
      return undefined;
    }
    let blob: Blob | undefined;
    if (svgText !== undefined) {
      blob = new Blob([svgText], { type: 'image/svg+xml' });
    } else if (bytes && bytes.byteLength > 0) {
      blob = new Blob([Uint8Array.from(bytes)], { type: mimeType });
    }
    if (!blob) {
      setObjectUrl(undefined);
      return undefined;
    }
    const blobUrl = URL.createObjectURL(blob);
    setObjectUrl(blobUrl);
    setViewerOpen(false);
    return () => URL.revokeObjectURL(blobUrl);
  }, [bytes, svgText, mimeType]);

  const imageUrl = url ?? objectUrl;
  useEffect(() => {
    setViewerOpen(false);
  }, [imageUrl]);
  const images = useMemo(
    () => (imageUrl ? [{ key: path, src: imageUrl, fileName: path }] : []),
    [imageUrl, path]
  );
  const handleClose = useCallback(() => setViewerOpen(false), []);
  const handleContextMenu = useImageExportContextMenu({
    src: imageUrl,
    fileName: path,
    allowExport: !readonly,
    disabled: inMessageSelection,
  });

  const exportInlineAnnotations = useCallback(async () => {
    const img = imgRef.current;
    if (!img || !onAddSelectionToChat || exporting || !annotationController.hasUnsentChanges)
      return;
    setExporting(true);
    try {
      const w = img.naturalWidth || naturalSize.width || img.clientWidth || 800;
      const h = img.naturalHeight || naturalSize.height || img.clientHeight || 600;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, w, h);
        const { marks, pins } = annotationController.state;
        const sanitized = sanitizeExportMetadata({ marks, pins });
        renderAnnotationsToCanvas(ctx, marks, sanitized.pins, { scaleX: 1, scaleY: 1 });
      }
      const file = await encodeSelectionImage(canvas, path, 'image/png');
      const comment = formatUnifiedAnnotationComment({
        marks: annotationController.state.marks,
        pins: annotationController.state.pins,
      });
      const accepted = onAddSelectionToChat({
        path,
        location: t('sessions.fileViewer.selection.image', 'Image'),
        comment,
        image: file,
      });
      if (!accepted) {
        toast.error(t('sessions.annotation.exportRejected', 'Could not add annotations to chat'));
        return;
      }
      annotationController.markExported();
      toast.success(t('sessions.annotation.addedToChat', 'Annotations added to chat'));
    } catch (error) {
      toast.error(t('sessions.annotation.exportFailed', 'Could not export annotations'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setExporting(false);
    }
  }, [
    annotationController,
    exporting,
    naturalSize.height,
    naturalSize.width,
    onAddSelectionToChat,
    path,
    t,
  ]);

  if (!mimeType || !imageUrl) return null;
  const canAnnotate = !readonly && !inMessageSelection;

  return (
    <div {...stylex.props(styles.shell)}>
      {annotateInline ? (
        <UnifiedAnnotationToolbar
          controller={annotationController}
          onSubmit={onAddSelectionToChat ? exportInlineAnnotations : undefined}
          submitting={exporting}
          onClose={() => setAnnotateInline(false)}
        />
      ) : null}
      <div ref={containerRef} {...stylex.props(styles.container)}>
        {canAnnotate && !annotateInline ? (
          <div {...stylex.props(styles.floatingAnnotate)}>
            <Button
              type="button"
              size="mini"
              variant={annotationController.hasContent ? 'secondary' : 'ghost'}
              icon
              aria-label={t('sessions.annotation.annotateImage', 'Draw and comment on image')}
              title={t('sessions.annotation.annotateImage', 'Draw and comment on image')}
              onClick={() => setAnnotateInline(true)}
            >
              <Pencil size={15} aria-hidden />
            </Button>
          </div>
        ) : null}
        {annotateInline ? (
          <div {...stylex.props(styles.imageStage)}>
            <img
              ref={imgRef}
              src={imageUrl}
              alt={path}
              draggable={false}
              onLoad={(event) =>
                setNaturalSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
              }
              {...stylex.props(styles.image)}
            />
            {naturalSize.width > 0 && naturalSize.height > 0 ? (
              <UnifiedAnnotationSurface
                controller={annotationController}
                active={annotateInline}
                showWhenInactive
                logicalWidth={naturalSize.width}
                logicalHeight={naturalSize.height}
              />
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            data-message-selection-pass={inMessageSelection ? '' : undefined}
            {...stylex.props(styles.trigger, inMessageSelection && styles.triggerInSelection)}
            onClick={(event) => {
              if (inMessageSelection) return;
              event.stopPropagation();
              setViewerOpen(true);
            }}
            onContextMenu={handleContextMenu}
            aria-label={t('sessions.imagePreview.zoom', 'Open image in full screen')}
          >
            <span {...stylex.props(styles.imageStage)}>
              <img
                ref={imgRef}
                src={imageUrl}
                alt={path}
                draggable={false}
                onLoad={(event) =>
                  setNaturalSize({
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  })
                }
                {...stylex.props(styles.image)}
              />
              {naturalSize.width > 0 &&
              naturalSize.height > 0 &&
              annotationController.hasContent ? (
                <UnifiedAnnotationSurface
                  controller={annotationController}
                  active={false}
                  showWhenInactive
                  logicalWidth={naturalSize.width}
                  logicalHeight={naturalSize.height}
                />
              ) : null}
            </span>
          </button>
        )}
        <ZoomableImageViewer
          open={viewerOpen && !markupFile}
          onClose={handleClose}
          images={images}
          index={0}
          portalAnchorRef={containerRef}
          allowExport={!readonly}
          onAnnotate={
            canAnnotate && onAddSelectionToChat
              ? (item) => {
                  if (!item.src) return;
                  void fetch(item.src)
                    .then((res) => res.blob())
                    .then((blob) => {
                      setMarkupFile(
                        new File([blob], item.fileName || path || 'image.png', {
                          type: blob.type || mimeType,
                        })
                      );
                    })
                    .catch(() => {
                      toast.error(
                        t(
                          'sessions.fileViewer.selection.imageFailed',
                          'Could not open this image for markup. Your attachment is unchanged.'
                        )
                      );
                    });
                }
              : undefined
          }
        />
        {markupFile && onAddSelectionToChat ? (
          <PendingImageMarkupDialog
            file={markupFile}
            portalAnchorRef={containerRef}
            onClose={() => setMarkupFile(null)}
            onAdd={(selection) => {
              if (!onAddSelectionToChat(selection)) return false;
              setMarkupFile(null);
              setViewerOpen(false);
              return true;
            }}
          />
        ) : null}
      </div>
    </div>
  );
});

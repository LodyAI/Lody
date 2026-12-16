import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { getImageMimeTypeForPath } from '@/lib/image-file-preview';
import {
  ZoomableImageViewer,
  useImageExportContextMenu,
} from '@/components/shared/zoomable-image-viewer';
import { MessageSelectionContext } from '@/components/ai-gui/message-selection';
import { SessionReadonlyContext } from '@/components/ai-gui/session-readonly-context';

const styles = stylex.create({
  container: {
    display: 'flex',
    height: '100%',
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
  image: { maxHeight: '100%', maxWidth: '100%', objectFit: 'contain' },
});

interface SessionFileImagePreviewProps {
  readonly path: string;
  /** Raw bytes for binary images (png/jpeg/gif/webp/…). */
  readonly bytes?: Uint8Array;
  readonly url?: string;
  /** Source text for SVG files (which are classified as text, not binary). */
  readonly svgText?: string;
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
 * drag-to-pan, and the top-right close button behave identically in both. The
 * inline surface deliberately stays a plain fitted <img>: `react-photo-view`
 * has no inline mode, and a hand-rolled inline zoom would be a second gesture
 * implementation fighting the mobile drawer/edge-back gestures.
 */
export const SessionFileImagePreview = memo(function SessionFileImagePreview({
  path,
  bytes,
  svgText,
  url,
}: SessionFileImagePreviewProps) {
  const { t } = useTranslation();
  const inMessageSelection = useContext(MessageSelectionContext) !== null;
  const readonly = useContext(SessionReadonlyContext) !== null;
  const mimeType = getImageMimeTypeForPath(path);
  const [objectUrl, setObjectUrl] = useState<string | undefined>(undefined);
  const [viewerOpen, setViewerOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!mimeType) {
      setObjectUrl(undefined);
      return undefined;
    }
    let blob: Blob | undefined;
    if (svgText !== undefined) {
      blob = new Blob([svgText], { type: 'image/svg+xml' });
    } else if (bytes && bytes.byteLength > 0) {
      // Copy into a fresh ArrayBuffer-backed Uint8Array so Blob typing is happy
      // even if `bytes` is a view over a shared/transferable buffer.
      blob = new Blob([Uint8Array.from(bytes)], { type: mimeType });
    }
    if (!blob) {
      setObjectUrl(undefined);
      return undefined;
    }
    const blobUrl = URL.createObjectURL(blob);
    setObjectUrl(blobUrl);
    // The open viewer holds the previous object URL; close it before the URL is
    // revoked so it can never show a dead blob.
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

  if (!mimeType || !imageUrl) return null;
  return (
    <div ref={containerRef} {...stylex.props(styles.container)}>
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
        <img src={imageUrl} alt={path} {...stylex.props(styles.image)} />
      </button>
      <ZoomableImageViewer
        open={viewerOpen}
        onClose={handleClose}
        images={images}
        index={0}
        portalAnchorRef={containerRef}
        allowExport={!readonly}
      />
    </div>
  );
});

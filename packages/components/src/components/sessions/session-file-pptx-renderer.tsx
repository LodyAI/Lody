import * as stylex from '@stylexjs/stylex';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, PanelLeft, ZoomIn, ZoomOut } from 'lucide-react';
import { ReactPptxViewer, setWasmSource, type ViewerZoomLevel } from '@extend-ai/react-pptx';
// A CSS import in this lazy renderer also moves the app's extracted StyleX rules
// into the lazy CSS chunk. Keep only the PPTX vendor CSS here as deferred text.
import pptxStylesText from '@extend-ai/react-pptx/styles.css?raw';
import wasmUrl from '@extend-ai/react-pptx/pptx_wasm_bg.wasm?url';
import { Button } from '@lody/ui/button';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useOwnerDocument } from '@/lib/popup-window-portal';
import type { SessionFileErrorActions } from '@/lib/session-file-actions';
import { SessionFileNoticeCard } from './session-file-error-state';
import { OfficeViewerFrame, officeFrameStyles } from './session-file-office-frame';

setWasmSource(wasmUrl);

const styles = stylex.create({
  viewer: {
    width: '100%',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
    outlineStyle: 'none',
    containerType: 'inline-size',
    containerName: 'pptx-viewer',
  },
  loading: {
    display: 'flex',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    color: colors.secondaryLabel,
    fontSize: '0.875rem',
  },
});

const ZOOM_LEVELS = ['fit-page', 'fit-width', 'automatic', 50, 75, 100, 125, 150, 200] as const;
const NARROW_THUMBNAIL_BREAKPOINT_PX = 560;

const LODY_PPTX_THEME_OVERRIDES = `
[data-lody-pptx-viewer] .rpv-root {
  --rpv-ink: hsl(var(--foreground));
  --rpv-paper: hsl(var(--background));
  --rpv-panel: hsl(var(--secondary));
  --rpv-rule: hsl(var(--border));
  --rpv-accent: hsl(var(--ring));
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  border: 0;
  background: hsl(var(--secondary));
  color: hsl(var(--foreground));
  font-family: inherit;
}
[data-lody-pptx-viewer] .rpv-workspace {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  max-height: none;
}
[data-lody-pptx-viewer] .rpv-stage {
  height: 100%;
  min-height: 0;
  background: hsl(var(--secondary));
}
[data-lody-pptx-viewer] .rpv-viewport {
  height: 100%;
  padding: 20px;
}
[data-lody-pptx-viewer] .rpv-status {
  background: hsl(var(--secondary));
  color: hsl(var(--muted-foreground));
}
[data-lody-pptx-viewer] .rpv-status--error span {
  color: hsl(var(--muted-foreground));
}
[data-lody-pptx-viewer] .rpv-filmstrip {
  width: 168px;
  flex: 0 0 168px;
  padding: 12px 10px 24px;
  border-right: 1px solid hsl(var(--border));
  background: hsl(var(--background));
}
[data-lody-pptx-viewer] .rpv-thumbnail__number {
  color: hsl(var(--muted-foreground));
  font-variant-numeric: tabular-nums;
}
[data-lody-pptx-viewer] .rpv-thumbnail__canvas {
  border: 1px solid hsl(var(--border));
  border-radius: 6px;
  background: hsl(var(--background));
}
[data-lody-pptx-viewer] .rpv-thumbnail[data-active] .rpv-thumbnail__canvas {
  border: 2px solid hsl(var(--ring));
  box-shadow: 0 0 0 1px color-mix(in oklab, hsl(var(--ring)) 25%, transparent);
}
[data-lody-pptx-viewer] .rpv-thumbnail:focus-visible {
  outline: 2px solid hsl(var(--ring));
  outline-offset: 2px;
}
[data-lody-pptx-viewer] .rpv-slide-label {
  background: color-mix(in oklab, hsl(var(--foreground)) 78%, transparent);
  color: hsl(var(--background));
  border-radius: 4px;
  font-variant-numeric: tabular-nums;
}
@container pptx-viewer (width < 520px) {
  [data-lody-pptx-viewer] .rpv-filmstrip {
    width: 116px;
    flex-basis: 116px;
    padding: 10px 8px 20px;
  }
  [data-lody-pptx-viewer] .rpv-thumbnail {
    padding-left: 18px;
  }
  [data-lody-pptx-viewer] .rpv-viewport {
    padding: 14px;
  }
}
`;

const PPTX_STYLE_ID = 'pptx-viewer';
const pptxStyleRefs = new WeakMap<Document, { count: number; element: HTMLStyleElement }>();

function parseZoomLevel(value: string): ViewerZoomLevel | null {
  if (value === 'fit-page' || value === 'fit-width' || value === 'automatic') {
    return value;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function acquirePptxStylesheet(ownerDocument: Document): () => void {
  let entry = pptxStyleRefs.get(ownerDocument);
  if (!entry || !entry.element.isConnected) {
    const element = ownerDocument.createElement('style');
    element.setAttribute('data-lody-style-id', PPTX_STYLE_ID);
    element.textContent = `${pptxStylesText}\n${LODY_PPTX_THEME_OVERRIDES}`;
    ownerDocument.head.append(element);
    entry = { count: 0, element };
    pptxStyleRefs.set(ownerDocument, entry);
  }
  entry.count += 1;
  return () => {
    const current = pptxStyleRefs.get(ownerDocument);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      current.element.remove();
      pptxStyleRefs.delete(ownerDocument);
    }
  };
}

export function SessionFilePptxRenderer({
  buffer,
  fileActions,
}: {
  readonly buffer: ArrayBuffer;
  readonly path: string;
  readonly fileActions?: SessionFileErrorActions;
}) {
  const { t } = useTranslation();
  const ownerDocument = useOwnerDocument();
  const viewerRef = useRef<HTMLDivElement>(null);
  const userToggledThumbnailsRef = useRef(false);
  const [prevBuffer, setPrevBuffer] = useState(buffer);
  const [slide, setSlide] = useState(0);
  const [slideCount, setSlideCount] = useState(0);
  const [zoom, setZoom] = useState<ViewerZoomLevel>('fit-page');
  const [thumbnailsOpen, setThumbnailsOpen] = useState(true);
  const [failed, setFailed] = useState(false);
  const [stylesReady, setStylesReady] = useState(false);

  if (prevBuffer !== buffer) {
    setPrevBuffer(buffer);
    setSlide(0);
    setSlideCount(0);
    setFailed(false);
  }

  useEffect(() => {
    if (!ownerDocument) return undefined;
    const release = acquirePptxStylesheet(ownerDocument);
    setStylesReady(true);
    return release;
  }, [ownerDocument]);

  useLayoutEffect(() => {
    if (failed) return undefined;
    const viewer = viewerRef.current;
    if (!viewer) return undefined;
    const syncNarrowDefault = () => {
      if (userToggledThumbnailsRef.current) return;
      const width = viewer.clientWidth;
      if (width > 0) {
        setThumbnailsOpen(width >= NARROW_THUMBNAIL_BREAKPOINT_PX);
      }
    };
    syncNarrowDefault();
    const ResizeObserverCtor =
      viewer.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof ResizeObserverCtor !== 'function') return undefined;
    const observer = new ResizeObserverCtor(syncNarrowDefault);
    observer.observe(viewer);
    return () => observer.disconnect();
  }, [failed]);

  if (failed) {
    return (
      <SessionFileNoticeCard
        presentation={{
          title: t('sessions.fileViewer.office.failedTitle', 'Document preview unavailable'),
          description: t(
            'sessions.fileViewer.office.failedMessage',
            'This document could not be opened. Try opening it in the default app.'
          ),
        }}
        fileActions={fileActions}
      />
    );
  }

  const baseZoomOptions = ZOOM_LEVELS.map((level) => ({
    value: String(level),
    label:
      level === 'fit-page'
        ? t('sessions.fileViewer.pdf.fitPage', 'Fit page')
        : level === 'fit-width'
          ? t('sessions.fileViewer.pdf.fitWidth', 'Fit width')
          : level === 'automatic'
            ? t('sessions.fileViewer.pdf.automaticZoom', 'Automatic')
            : `${level}%`,
  }));
  const zoomOptions =
    typeof zoom === 'number' && !ZOOM_LEVELS.some((level) => level === zoom)
      ? [...baseZoomOptions, { value: String(zoom), label: `${zoom}%` }]
      : baseZoomOptions;

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      slideCount === 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
    const target = event.target;
    const ownerWindow = ownerDocument?.defaultView;
    const targetElement =
      target instanceof HTMLElement ||
      (ownerWindow != null && target instanceof ownerWindow.HTMLElement)
        ? target
        : null;
    if (
      targetElement &&
      (targetElement.isContentEditable ||
        targetElement.closest('input, textarea, select, [role="combobox"], [role="listbox"]'))
    ) {
      return;
    }
    if (event.key === 'ArrowLeft' && slide > 0) {
      event.preventDefault();
      setSlide((current) => Math.max(0, current - 1));
    } else if (event.key === 'ArrowRight' && slide < slideCount - 1) {
      event.preventDefault();
      setSlide((current) => Math.min(slideCount - 1, current + 1));
    }
  };

  const slidesSidebarLabel = t('sessions.fileViewer.office.slidesSidebar', 'Slides sidebar');
  const previousSlideLabel = t('sessions.fileViewer.office.previousSlide', 'Previous slide');
  const nextSlideLabel = t('sessions.fileViewer.office.nextSlide', 'Next slide');
  const zoomOutLabel = t('sessions.fileViewer.pdf.zoomOut', 'Zoom out');
  const zoomInLabel = t('sessions.fileViewer.pdf.zoomIn', 'Zoom in');
  const loadingFallback = (
    <div {...stylex.props(styles.loading)} role="status">
      <Spinner label={null} />
      {t('sessions.fileViewer.office.loading', 'Loading document…')}
    </div>
  );

  return (
    <OfficeViewerFrame
      label={t('sessions.fileViewer.office.pptxViewer', 'PowerPoint viewer')}
      onKeyDown={handleKeyDown}
      toolbar={
        <>
          <Button
            type="button"
            variant={thumbnailsOpen ? 'secondary' : 'ghost'}
            size="mini"
            icon
            aria-label={slidesSidebarLabel}
            title={slidesSidebarLabel}
            aria-pressed={thumbnailsOpen}
            disabled={slideCount === 0}
            onClick={() => {
              userToggledThumbnailsRef.current = true;
              setThumbnailsOpen((open) => !open);
            }}
          >
            <PanelLeft size={16} aria-hidden />
          </Button>
          <span {...stylex.props(officeFrameStyles.divider)} aria-hidden="true" />
          <div {...stylex.props(officeFrameStyles.group)}>
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={previousSlideLabel}
              title={previousSlideLabel}
              disabled={slideCount === 0 || slide <= 0}
              onClick={() => setSlide((current) => Math.max(0, current - 1))}
            >
              <ChevronLeft size={16} aria-hidden />
            </Button>
            <span
              {...stylex.props(officeFrameStyles.label, officeFrameStyles.tabularLabel)}
              aria-live="polite"
            >
              {slideCount === 0
                ? '—'
                : t('sessions.fileViewer.office.slideCount', '{{current}} of {{count}}', {
                    current: slide + 1,
                    count: slideCount,
                  })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={nextSlideLabel}
              title={nextSlideLabel}
              disabled={slideCount === 0 || slide >= slideCount - 1}
              onClick={() => setSlide((current) => Math.min(slideCount - 1, current + 1))}
            >
              <ChevronRight size={16} aria-hidden />
            </Button>
          </div>
        </>
      }
      trailing={
        <div {...stylex.props(officeFrameStyles.group)}>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={zoomOutLabel}
            title={zoomOutLabel}
            disabled={slideCount === 0 || (typeof zoom === 'number' && zoom <= 25)}
            onClick={() =>
              setZoom((current) => Math.max(25, (typeof current === 'number' ? current : 100) - 25))
            }
          >
            <ZoomOut size={16} aria-hidden />
          </Button>
          <span {...stylex.props(officeFrameStyles.zoom)}>
            <Select.Root
              items={zoomOptions}
              value={String(zoom)}
              disabled={slideCount === 0}
              onValueChange={(value) => {
                if (!value) return;
                const parsed = parseZoomLevel(value);
                if (parsed !== null) setZoom(parsed);
              }}
            >
              <Select.Trigger
                size="small"
                aria-label={t('sessions.fileViewer.pdf.zoomLevel', 'Zoom level')}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {zoomOptions.map((option) => (
                  <Select.Item key={option.value} value={option.value}>
                    {option.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={zoomInLabel}
            title={zoomInLabel}
            disabled={slideCount === 0 || (typeof zoom === 'number' && zoom >= 200)}
            onClick={() =>
              setZoom((current) =>
                Math.min(200, (typeof current === 'number' ? current : 100) + 25)
              )
            }
          >
            <ZoomIn size={16} aria-hidden />
          </Button>
        </div>
      }
    >
      <div ref={viewerRef} data-lody-pptx-viewer="" tabIndex={-1} {...stylex.props(styles.viewer)}>
        {stylesReady ? (
          <ReactPptxViewer
            source={buffer}
            mode="continuous"
            slideIndex={slide}
            zoom={zoom}
            height="100%"
            showToolbar={false}
            showThumbnails={thumbnailsOpen}
            virtualization
            onLoad={(presentation) => {
              const nextCount = presentation.document.slides.length;
              setSlideCount(nextCount);
              setSlide((current) => (nextCount > 0 ? Math.min(current, nextCount - 1) : 0));
            }}
            onSlideChange={setSlide}
            onSlideRendered={(index, element) => {
              element.dataset.lodySlide = String(index);
            }}
            onError={() => setFailed(true)}
            renderLoading={() => loadingFallback}
          />
        ) : (
          loadingFallback
        )}
      </div>
    </OfficeViewerFrame>
  );
}

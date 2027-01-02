import '@/lib/pdfjs-viewer-global';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  EventBus,
  LinkTarget,
  PDFFindController,
  PDFLinkService,
  PDFViewer,
} from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from './session-file-pdf.worker.js?worker&url';
import 'pdfjs-dist/legacy/web/pdf_viewer.css';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  PanelLeft,
  MoreHorizontal,
  RotateCcw,
  RotateCw,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Menu } from '@lody/ui/menu';
import { DocumentCaptureButton } from './document-selection-surface';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '@/lib/stylex';
import type { SessionFileErrorActions } from '@/lib/session-file-actions';
import { createLocalPdfRangeTransport, PDF_RANGE_CHUNK_BYTES } from '@/lib/pdf-file-preview';
import {
  pdfDocumentCache,
  type PdfDocumentLease,
  type PdfDocumentResource,
} from '@/lib/pdf-document-cache';
import type { LocalPdfRangeTransport } from '@/lib/pdf-range-transport';
import { SessionFileNoticeCard } from './session-file-error-state';
import { SessionFilePdfThumbnails } from './session-file-pdf-thumbnails';

const MAX_CANVAS_PIXELS = 8 * 1024 * 1024;
// PDF.js `FindState.NOT_FOUND` (numeric value in pdf_viewer.mjs; omitted from shipped .d.mts).
const FIND_STATE_NOT_FOUND = 1;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.1;
const ZOOM_PRESETS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;
const FIT_MODES = ['page-fit', 'page-width', 'auto'] as const;

function isFitMode(value: string): value is (typeof FIT_MODES)[number] {
  return FIT_MODES.some((mode) => mode === value);
}

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    containerType: 'inline-size',
    containerName: 'pdf-reader',
    position: 'relative',
    color: colors.label,
    backgroundColor: colors.background,
  },
  toolbar: {
    display: 'flex',
    flex: '0 0 auto',
    flexWrap: 'nowrap',
    alignItems: 'center',
    minHeight: '38px',
    boxSizing: 'border-box',
    gap: space[1.5],
    paddingInline: space[2],
    paddingBlock: space[1],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.background,
  },
  group: { display: 'inline-flex', alignItems: 'center', gap: space[1], flexShrink: 0 },
  divider: {
    width: '1px',
    height: '14px',
    backgroundColor: colors.separator,
    flexShrink: 0,
  },
  spacer: { flex: '1 1 auto' },
  pageInputWell: { width: '2.75rem' },
  pageInput: {
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
    paddingInline: space[1],
    appearance: 'textfield',
    '::-webkit-inner-spin-button': { appearance: 'none', margin: 0 },
    '::-webkit-outer-spin-button': { appearance: 'none', margin: 0 },
  },
  zoomSelect: { width: '6.25rem', fontVariantNumeric: 'tabular-nums' },
  zoomStep: {
    display: { default: 'inline-flex', '@container pdf-reader (width < 480px)': 'none' },
  },
  pageCount: {
    flexShrink: 0,
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  findGroup: {
    display: 'flex',
    position: 'absolute',
    zIndex: 5,
    top: space[2],
    right: space[2],
    width: 'min(380px, calc(100% - 16px))',
    minHeight: '28px',
    padding: space[1],
    borderRadius: radius.small,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.popover,
    minWidth: 0,
    alignItems: 'center',
    gap: space[1],
  },
  findInputWell: { minWidth: '8rem', flex: '1 1 auto' },
  matches: {
    minWidth: '2.25rem',
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
    whiteSpace: 'nowrap',
  },
  matchesEmpty: {
    color: colors.warning,
  },
  body: { display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0 },
  documentArea: { position: 'relative', flex: '1 1 auto', minHeight: 0, minWidth: 0 },
  canvas: {
    position: 'absolute',
    inset: 0,
    overflow: 'auto',
    backgroundColor: colors.secondaryBackground,
  },
  viewer: { minHeight: '100%' },
  loading: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    color: colors.secondaryLabel,
    fontSize: '0.875rem',
    backgroundColor: colors.secondaryBackground,
  },
  spinner: { width: '1rem', height: '1rem' },
});

interface SessionFilePdfPreviewProps {
  readonly bytes?: Uint8Array;
  readonly url?: string;
  readonly fileActions?: SessionFileErrorActions;
}

interface PageChangingEvent {
  readonly pageNumber: number;
}

interface ScaleChangingEvent {
  readonly scale: number;
  readonly presetValue?: string;
}

interface RotationChangingEvent {
  readonly pagesRotation: number;
}

interface FindMatchesCountEvent {
  readonly matchesCount: { readonly current: number; readonly total: number };
}

interface FindControlStateEvent extends FindMatchesCountEvent {
  readonly state: number;
}

export function SessionFilePdfPreview({ bytes, url, fileActions }: SessionFilePdfPreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerElementRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PDFViewer | null>(null);
  const eventBusRef = useRef<EventBus | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [pageCount, setPageCount] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [zoomValue, setZoomValue] = useState('page-width');
  const [rotation, setRotation] = useState(0);
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchNotFound, setSearchNotFound] = useState(false);
  const [matchesCount, setMatchesCount] = useState({ current: 0, total: 0 });
  const [loading, setLoading] = useState(true);
  const source = bytes ?? url;
  const [failedSource, setFailedSource] = useState<Uint8Array | string>();
  const loadError = source !== undefined && failedSource === source;

  useEffect(() => {
    const container = containerRef.current;
    const viewerElement = viewerElementRef.current;
    if (!container || !viewerElement || source === undefined || loadError) return undefined;

    let disposed = false;
    let loadingTask: Pick<PDFDocumentLoadingTask, 'promise' | 'destroy'> | undefined;
    let documentLease: PdfDocumentLease | undefined;
    let loadAbortController: AbortController | undefined;
    const abortController = new AbortController();
    const eventBus = new EventBus();
    const linkService = new PDFLinkService({
      eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: 'noopener noreferrer nofollow',
    });
    const findController = new PDFFindController({ eventBus, linkService });
    // PDF.js 6.3 implements abortSignal but omits it from its shipped options type.
    const viewerOptions: ConstructorParameters<typeof PDFViewer>[0] & {
      abortSignal: AbortSignal;
    } = {
      container,
      viewer: viewerElement,
      eventBus,
      linkService,
      findController,
      maxCanvasPixels: MAX_CANVAS_PIXELS,
      textLayerMode: 1,
      abortSignal: abortController.signal,
    };
    const pdfViewer = new PDFViewer(viewerOptions);
    linkService.setViewer(pdfViewer);
    viewerRef.current = pdfViewer;
    eventBusRef.current = eventBus;

    const handlePageChanging = (event: PageChangingEvent) => {
      setPageNumber(event.pageNumber);
      setPageInput(String(event.pageNumber));
    };
    const handleScaleChanging = (event: ScaleChangingEvent) => {
      setZoom(event.scale);
      setZoomValue(
        event.presetValue !== undefined && isFitMode(event.presetValue)
          ? event.presetValue
          : String(Math.round(event.scale * 100))
      );
    };
    const handleRotationChanging = (event: RotationChangingEvent) =>
      setRotation(event.pagesRotation);
    // PDF.js does not re-fit preset scales when the panel opens or resizes.
    // Wait for a usable scrollport, then keep the selected fit mode in sync.
    const fitToContainer = () => {
      if (!pdfViewer.pdfDocument || container.clientWidth === 0 || container.clientHeight === 0) {
        return;
      }
      const scaleValue = pdfViewer.currentScaleValue;
      if (scaleValue === null) {
        pdfViewer.currentScaleValue = 'page-width';
      } else if (isFitMode(scaleValue)) {
        pdfViewer.currentScaleValue = scaleValue;
      } else {
        pdfViewer.update();
      }
    };
    const resizeObserver = new ResizeObserver(fitToContainer);
    resizeObserver.observe(container);

    const handlePagesInit = () => {
      setPageCount(pdfViewer.pagesCount);
      fitToContainer();
    };
    const handleFindMatchesCount = (event: FindMatchesCountEvent) => {
      setMatchesCount(event.matchesCount);
      if (event.matchesCount.total > 0) setSearchNotFound(false);
    };
    const handleFindControlState = (event: FindControlStateEvent) => {
      setMatchesCount(event.matchesCount);
      setSearchNotFound(event.state === FIND_STATE_NOT_FOUND && event.matchesCount.total === 0);
    };

    eventBus.on('pagechanging', handlePageChanging);
    eventBus.on('scalechanging', handleScaleChanging);
    eventBus.on('rotationchanging', handleRotationChanging);
    eventBus.on('pagesinit', handlePagesInit);
    eventBus.on('updatefindmatchescount', handleFindMatchesCount);
    eventBus.on('updatefindcontrolstate', handleFindControlState);

    setFailedSource(undefined);
    setLoading(true);
    setPageNumber(1);
    setPageInput('1');
    setPageCount(0);
    setZoom(null);
    setZoomValue('page-width');
    setRotation(0);
    setPdfDocument(null);
    setSearchQuery('');
    setSearchNotFound(false);
    setMatchesCount({ current: 0, total: 0 });

    const attachDocument = (document: PDFDocumentProxy) => {
      linkService.setDocument(document);
      pdfViewer.setDocument(document);
      setPdfDocument(document);
      setLoading(false);
    };
    const failSource = () => {
      if (disposed) return;
      setLoading(false);
      setFailedSource(source);
    };
    const localPdfKey =
      typeof source === 'string' && source.startsWith('lody-resource://') ? source : undefined;
    const cachedLease = localPdfKey ? pdfDocumentCache.acquire(localPdfKey) : undefined;
    if (cachedLease) {
      documentLease = cachedLease;
      cachedLease.setErrorHandler(failSource);
      attachDocument(cachedLease.document);
    } else {
      void (async () => {
        try {
          let rangeTransport: LocalPdfRangeTransport | undefined;
          if (localPdfKey) {
            loadAbortController = new AbortController();
            rangeTransport = await createLocalPdfRangeTransport({
              url: localPdfKey,
              signal: loadAbortController.signal,
              onError: failSource,
            });
            if (disposed) {
              rangeTransport.abort();
              return;
            }
            loadingTask = rangeTransport.open(PDF_RANGE_CHUNK_BYTES);
          } else {
            loadingTask = getDocument({
              ...(typeof source === 'string' ? { url: source } : { data: source.slice() }),
              disableStream: true,
              disableAutoFetch: true,
              rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
            });
          }
          const loadedDocument = await loadingTask.promise;
          if (disposed) {
            return;
          }
          if (localPdfKey && rangeTransport) {
            const task = loadingTask;
            const resource: PdfDocumentResource = {
              document: loadedDocument,
              setErrorHandler: (handler) => rangeTransport.setErrorHandler(handler),
              dispose: () => task.destroy(),
            };
            const lease = pdfDocumentCache.register(localPdfKey, resource);
            documentLease = lease;
            lease.setErrorHandler(failSource);
          }
          attachDocument(loadedDocument);
        } catch {
          failSource();
        }
      })();
    }

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      eventBus.off('pagechanging', handlePageChanging);
      eventBus.off('scalechanging', handleScaleChanging);
      eventBus.off('rotationchanging', handleRotationChanging);
      eventBus.off('pagesinit', handlePagesInit);
      eventBus.off('updatefindmatchescount', handleFindMatchesCount);
      eventBus.off('updatefindcontrolstate', handleFindControlState);
      // cleanup() only trims unfinished page renders. Clearing the document
      // also retires its event/annotation owners before the viewer lifetime ends.
      // Its runtime accepts null to detach; the shipped declaration omits null.
      (
        pdfViewer as PDFViewer & { setDocument(document: PDFDocumentProxy | null): void }
      ).setDocument(null);
      linkService.setDocument(null);
      abortController.abort();
      viewerElement.replaceChildren();
      viewerRef.current = null;
      eventBusRef.current = null;
      if (documentLease) {
        const lease = documentLease;
        documentLease = undefined;
        lease.setErrorHandler(null);
        lease.release();
      } else {
        loadAbortController?.abort();
        if (loadingTask) void loadingTask.destroy().catch(() => {});
      }
    };
  }, [source, loadError]);

  useLayoutEffect(() => {
    const viewer = viewerRef.current;
    if (viewer && isFitMode(zoomValue)) {
      viewer.currentScaleValue = zoomValue;
    }
  }, [pagesOpen, zoomValue]);

  useEffect(() => {
    if (searchOpen) findInputRef.current?.focus();
  }, [searchOpen]);

  const commitPageInput = () => {
    const nextPage = Number.parseInt(pageInput, 10);
    if (!Number.isFinite(nextPage) || pageCount === 0) {
      setPageInput(String(pageNumber));
      return;
    }
    const boundedPage = Math.min(pageCount, Math.max(1, nextPage));
    if (viewerRef.current) viewerRef.current.currentPageNumber = boundedPage;
    setPageInput(String(boundedPage));
  };

  const changeZoom = (amount: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.currentScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, viewer.currentScale + amount));
  };

  const selectZoom = (value: string) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.currentScaleValue = isFitMode(value) ? value : String(Number(value) / 100);
  };

  const rotate = (degrees: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const currentPage = viewer.currentPageNumber;
    viewer.pagesRotation = (viewer.pagesRotation + degrees + 360) % 360;
    viewer.currentPageNumber = currentPage;
  };

  const dispatchFind = (type: 'find' | 'again', findPrevious = false, explicitQuery?: string) => {
    const query = (explicitQuery ?? searchQuery).trim();
    if (type === 'find') {
      setSearchNotFound(false);
      if (query.length === 0) setMatchesCount({ current: 0, total: 0 });
    }
    const eventBus = eventBusRef.current;
    if (!eventBus || (type === 'again' && query.length === 0)) return;
    eventBus.dispatch('find', {
      source: findInputRef.current,
      type,
      query,
      phraseSearch: true,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious,
    });
  };

  const closeSearch = () => {
    setSearchQuery('');
    setSearchNotFound(false);
    dispatchFind('find', false, '');
    setMatchesCount({ current: 0, total: 0 });
    setSearchOpen(false);
  };

  if (source === undefined || loadError) {
    return (
      <SessionFileNoticeCard
        presentation={{
          title: t('sessions.fileViewer.pdf.failedTitle', 'PDF preview unavailable'),
          description: t(
            'sessions.fileViewer.pdf.failedMessage',
            'This PDF could not be opened. Try opening it in the default app.'
          ),
        }}
        fileActions={fileActions}
      />
    );
  }

  const zoomOptions = [
    { value: 'page-fit', label: t('sessions.fileViewer.pdf.fitPage', 'Fit page') },
    { value: 'page-width', label: t('sessions.fileViewer.pdf.fitWidth', 'Fit width') },
    { value: 'auto', label: t('sessions.fileViewer.pdf.automaticZoom', 'Automatic') },
    ...ZOOM_PRESETS.map((value) => ({ value: String(value * 100), label: `${value * 100}%` })),
  ];
  if (zoom !== null && !zoomOptions.some((option) => option.value === zoomValue)) {
    zoomOptions.push({ value: zoomValue, label: `${zoomValue}%` });
  }

  const hasEmptySearchResult =
    searchQuery.trim().length > 0 && searchNotFound && matchesCount.total === 0;
  const moreControlsLabel = t('sessions.fileViewer.pdf.more', 'More document controls');
  const previousMatchLabel = t('sessions.fileViewer.pdf.previousMatch', 'Previous match');
  const nextMatchLabel = t('sessions.fileViewer.pdf.nextMatch', 'Next match');
  const closeSearchLabel = t('sessions.fileViewer.pdf.closeSearch', 'Close search');

  return (
    <section
      {...stylex.props(styles.root)}
      aria-label={t('sessions.fileViewer.pdf.viewer', 'PDF viewer')}
      onKeyDownCapture={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          setSearchOpen(true);
          findInputRef.current?.focus();
        }
      }}
    >
      <div {...stylex.props(styles.toolbar)} data-document-toolbar>
        <Button
          type="button"
          variant={pagesOpen ? 'secondary' : 'ghost'}
          size="mini"
          icon
          aria-label={t('sessions.fileViewer.pdf.pagesSidebar', 'Pages sidebar')}
          title={t('sessions.fileViewer.pdf.pagesSidebar', 'Pages sidebar')}
          aria-pressed={pagesOpen}
          disabled={pageCount === 0}
          onClick={() => setPagesOpen((open) => !open)}
        >
          <PanelLeft size={16} aria-hidden />
        </Button>
        <span {...stylex.props(styles.divider)} aria-hidden="true" />
        <div {...stylex.props(styles.group)}>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={t('sessions.fileViewer.pdf.previousPage', 'Previous page')}
            title={t('sessions.fileViewer.pdf.previousPage', 'Previous page')}
            disabled={pageCount === 0 || pageNumber <= 1}
            onClick={() => {
              if (viewerRef.current) viewerRef.current.currentPageNumber = pageNumber - 1;
            }}
          >
            <ChevronLeft size={16} aria-hidden />
          </Button>
          <span {...stylex.props(styles.pageInputWell)}>
            <Input
              type="number"
              size="small"
              min={1}
              max={pageCount || undefined}
              xstyle={styles.pageInput}
              value={pageInput}
              disabled={pageCount === 0}
              aria-label={t('sessions.fileViewer.pdf.pageNumber', 'Page number')}
              onChange={(event) => setPageInput(event.currentTarget.value)}
              onBlur={commitPageInput}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitPageInput();
              }}
            />
          </span>
          <span {...stylex.props(styles.pageCount)} aria-live="polite">
            {pageCount === 0
              ? t('sessions.fileViewer.pdf.pageCountUnknown', 'of —')
              : t('sessions.fileViewer.pdf.pageCount', 'of {{count}}', { count: pageCount })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={t('sessions.fileViewer.pdf.nextPage', 'Next page')}
            title={t('sessions.fileViewer.pdf.nextPage', 'Next page')}
            disabled={pageCount === 0 || pageNumber >= pageCount}
            onClick={() => {
              if (viewerRef.current) viewerRef.current.currentPageNumber = pageNumber + 1;
            }}
          >
            <ChevronRight size={16} aria-hidden />
          </Button>
        </div>
        <span {...stylex.props(styles.divider)} aria-hidden="true" />
        <div {...stylex.props(styles.group)}>
          <span {...stylex.props(styles.zoomStep)}>
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={t('sessions.fileViewer.pdf.zoomOut', 'Zoom out')}
              title={t('sessions.fileViewer.pdf.zoomOut', 'Zoom out')}
              disabled={zoom === null || zoom <= MIN_ZOOM}
              onClick={() => changeZoom(-ZOOM_STEP)}
            >
              <ZoomOut size={16} aria-hidden />
            </Button>
          </span>
          <span {...stylex.props(styles.zoomSelect)}>
            <Select.Root
              items={zoomOptions}
              value={zoomValue}
              disabled={zoom === null}
              onValueChange={(value) => {
                if (value != null) selectZoom(value);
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
          <span {...stylex.props(styles.zoomStep)}>
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              aria-label={t('sessions.fileViewer.pdf.zoomIn', 'Zoom in')}
              title={t('sessions.fileViewer.pdf.zoomIn', 'Zoom in')}
              disabled={zoom === null || zoom >= MAX_ZOOM}
              onClick={() => changeZoom(ZOOM_STEP)}
            >
              <ZoomIn size={16} aria-hidden />
            </Button>
          </span>
        </div>
        <span {...stylex.props(styles.spacer)} />
        <div {...stylex.props(styles.group)}>
          <DocumentCaptureButton />
          <Button
            type="button"
            variant={searchOpen ? 'secondary' : 'ghost'}
            size="mini"
            icon
            aria-label={t('sessions.fileViewer.pdf.search', 'Search document')}
            title={t('sessions.fileViewer.pdf.search', 'Search document')}
            aria-expanded={searchOpen}
            disabled={pageCount === 0}
            onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
          >
            <Search size={16} aria-hidden />
          </Button>
          <Menu.Root>
            <Menu.Trigger
              render={
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  aria-label={moreControlsLabel}
                  title={moreControlsLabel}
                />
              }
            >
              <MoreHorizontal size={16} aria-hidden />
            </Menu.Trigger>
            <Menu.Content align="end">
              <Menu.Item icon={RotateCcw} disabled={pageCount === 0} onClick={() => rotate(-90)}>
                {t('sessions.fileViewer.pdf.rotateLeft', 'Rotate counterclockwise')}
              </Menu.Item>
              <Menu.Item icon={RotateCw} disabled={pageCount === 0} onClick={() => rotate(90)}>
                {t('sessions.fileViewer.pdf.rotateRight', 'Rotate clockwise')}
              </Menu.Item>
              <Menu.Separator />
              <Menu.Item
                icon={ZoomOut}
                disabled={zoom === null || zoom <= MIN_ZOOM}
                onClick={() => changeZoom(-ZOOM_STEP)}
              >
                {t('sessions.fileViewer.pdf.zoomOut', 'Zoom out')}
              </Menu.Item>
              <Menu.Item
                icon={ZoomIn}
                disabled={zoom === null || zoom >= MAX_ZOOM}
                onClick={() => changeZoom(ZOOM_STEP)}
              >
                {t('sessions.fileViewer.pdf.zoomIn', 'Zoom in')}
              </Menu.Item>
            </Menu.Content>
          </Menu.Root>
        </div>
      </div>
      <div {...stylex.props(styles.body)}>
        {pagesOpen && pdfDocument && pageCount > 0 ? (
          <SessionFilePdfThumbnails
            document={pdfDocument}
            pageCount={pageCount}
            currentPage={pageNumber}
            rotation={rotation}
            onSelectPage={(page) => {
              if (viewerRef.current) viewerRef.current.currentPageNumber = page;
            }}
          />
        ) : null}
        <div {...stylex.props(styles.documentArea)}>
          <div ref={containerRef} {...stylex.props(styles.canvas)}>
            <div
              ref={viewerElementRef}
              {...withClassName(stylex.props(styles.viewer), 'pdfViewer')}
              data-text-selectable
            />
          </div>
          {searchOpen ? (
            <form
              {...stylex.props(styles.findGroup)}
              onSubmit={(event) => {
                event.preventDefault();
                dispatchFind('again');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeSearch();
                }
              }}
            >
              <span {...stylex.props(styles.findInputWell)}>
                <Input
                  ref={findInputRef}
                  type="text"
                  role="searchbox"
                  size="small"
                  value={searchQuery}
                  placeholder={t('sessions.fileViewer.pdf.find', 'Find in document')}
                  aria-label={t('sessions.fileViewer.pdf.find', 'Find in document')}
                  disabled={pageCount === 0}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setSearchQuery(next);
                    dispatchFind('find', false, next);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      dispatchFind('again', event.shiftKey);
                    }
                  }}
                />
              </span>
              <span
                {...stylex.props(styles.matches, hasEmptySearchResult && styles.matchesEmpty)}
                aria-live="polite"
              >
                {matchesCount.total > 0
                  ? `${matchesCount.current}/${matchesCount.total}`
                  : hasEmptySearchResult
                    ? '0/0'
                    : ''}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={previousMatchLabel}
                title={previousMatchLabel}
                disabled={matchesCount.total === 0}
                onClick={() => dispatchFind('again', true)}
              >
                <ArrowUp size={16} aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={nextMatchLabel}
                title={nextMatchLabel}
                disabled={matchesCount.total === 0}
                onClick={() => dispatchFind('again')}
              >
                <ArrowDown size={16} aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={closeSearchLabel}
                title={closeSearchLabel}
                onClick={closeSearch}
              >
                <X size={16} aria-hidden />
              </Button>
            </form>
          ) : null}
          {loading ? (
            <div {...stylex.props(styles.loading)} role="status">
              <span {...stylex.props(styles.spinner)}>
                <Spinner label={null} />
              </span>
              <span>{t('sessions.fileViewer.pdf.loading', 'Loading PDF…')}</span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

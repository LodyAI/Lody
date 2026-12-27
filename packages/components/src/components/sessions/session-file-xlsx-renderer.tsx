import { isDomElement } from '@lody/ui/dom-realm';
import { useOwnerDocument } from '@/lib/popup-window-context';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, List, MessageSquarePlus, ZoomIn, ZoomOut } from 'lucide-react';
import {
  setWasmSource,
  useXlsxViewerController,
  XlsxViewer,
  type XlsxViewerController,
} from '@extend-ai/react-xlsx';
import wasmUrl from '@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url';
import { DocumentSelectionTooltip as Tooltip } from './document-selection-tooltip';
import { Button } from '@lody/ui/button';
import { Menu } from '@lody/ui/menu';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { useResolvedTheme } from '@/theme-provider';
import type { SessionFileErrorActions } from '@/lib/session-file-actions';
import { SessionFileNoticeCard } from './session-file-error-state';
import { OfficeViewerFrame, officeFrameStyles } from './session-file-office-frame';
import { writeSpreadsheetClipboard } from './session-file-spreadsheet-clipboard';
import {
  readXlsxSelectionClipboard,
  getXlsxSelectionLocation,
} from './session-file-xlsx-clipboard';
import { DocumentCaptureButton, useDocumentSelection } from './document-selection-surface';

setWasmSource(wasmUrl);

const styles = stylex.create({
  viewer: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  gridHost: {
    flex: '1 1 auto',
    minHeight: 0,
    minWidth: 0,
  },
  loading: {
    display: 'flex',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    color: colors.secondaryLabel,
  },
  sheetBar: {
    display: 'flex',
    flex: '0 0 auto',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    paddingInline: space[2],
    paddingBlock: space[1],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.background,
  },
  sheetScroller: {
    flex: '1 1 auto',
    minWidth: 0,
    overflowX: 'auto',
    overflowY: 'hidden',
    paddingBlock: '2px',
    marginBlock: '-2px',
    scrollbarWidth: 'none',
  },
  sheetTabsRoot: {
    width: 'max-content',
    minWidth: 0,
  },
  sheetTabLabel: {
    display: 'block',
    maxWidth: '180px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  copyBadge: {
    paddingInline: space[1.5],
    paddingBlock: '2px',
    borderRadius: radius.mini,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
});

export function XlsxSheetBar({
  controller,
}: {
  readonly controller: Pick<XlsxViewerController, 'tabs' | 'activeTabIndex' | 'setActiveTabIndex'>;
}) {
  const { t } = useTranslation();
  const scrollerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const activeTab = scroller?.querySelector<HTMLElement>(
      `[data-xlsx-sheet-tab="${controller.activeTabIndex}"]`
    );
    if (!scroller || !activeTab) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    if (tabRect.width === 0 || scrollerRect.width === 0) return;
    if (tabRect.left < scrollerRect.left) {
      scroller.scrollLeft -= scrollerRect.left - tabRect.left + 8;
    } else if (tabRect.right > scrollerRect.right) {
      scroller.scrollLeft += tabRect.right - scrollerRect.right + 8;
    }
  }, [controller.activeTabIndex, controller.tabs.length]);

  if (controller.tabs.length === 0) return null;

  const selectTabValue = (value: string) => {
    const index = Number(value);
    if (Number.isInteger(index) && index >= 0 && index < controller.tabs.length) {
      controller.setActiveTabIndex(index);
    }
  };
  const allSheetsLabel = t('sessions.fileViewer.office.allSheets', 'All sheets');

  return (
    <div {...stylex.props(styles.sheetBar)} data-xlsx-sheet-bar>
      {controller.tabs.length > 1 ? (
        <Menu.Root>
          <Menu.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={allSheetsLabel}
                title={allSheetsLabel}
              />
            }
          >
            <List size={16} aria-hidden />
          </Menu.Trigger>
          <Menu.Content side="top" align="start" maxHeight="min(50vh, 20rem)">
            <Menu.RadioGroup
              value={String(controller.activeTabIndex)}
              onValueChange={selectTabValue}
            >
              {controller.tabs.map((tab, index) => (
                <Menu.RadioItem key={tab.id} value={String(index)} indicator="check" closeOnClick>
                  {tab.name}
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Content>
        </Menu.Root>
      ) : null}
      <div ref={scrollerRef} {...stylex.props(styles.sheetScroller)}>
        <Tabs.Root
          value={String(controller.activeTabIndex)}
          onValueChange={selectTabValue}
          orientation="horizontal"
          xstyle={styles.sheetTabsRoot}
        >
          <Tabs.List
            size="small"
            activateOnFocus
            aria-label={t('sessions.fileViewer.office.sheets', 'Worksheets')}
          >
            {controller.tabs.map((tab, index) => (
              <Tabs.Tab
                key={tab.id}
                value={String(index)}
                title={tab.name}
                data-xlsx-sheet-tab={index}
              >
                <span {...stylex.props(styles.sheetTabLabel)}>{tab.name}</span>
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.Root>
      </div>
    </div>
  );
}

function XlsxToolbar({
  controller,
  copyStatus,
  isCopying,
  onCopy,
  path,
}: {
  readonly controller: XlsxViewerController;
  readonly copyStatus: string;
  readonly isCopying: boolean;
  readonly onCopy: () => void;
  readonly path: string;
}) {
  const { t } = useTranslation();
  const select = useDocumentSelection();
  const zoomOutLabel = t('sessions.fileViewer.pdf.zoomOut', 'Zoom out');
  const zoomInLabel = t('sessions.fileViewer.pdf.zoomIn', 'Zoom in');
  const copySelectionLabel = t('sessions.fileViewer.spreadsheet.copySelection', 'Copy selection');
  const annotateLabel = t('sessions.fileViewer.selection.annotateCells', 'Annotate selected cells');
  const canReadSelection =
    !controller.isLoading &&
    Boolean(controller.activeSheet) &&
    Boolean(controller.selection || controller.activeCell);
  return (
    <div {...stylex.props(officeFrameStyles.toolbar)} data-document-toolbar>
      <span {...stylex.props(officeFrameStyles.label, officeFrameStyles.tabularLabel)}>
        {controller.tabs.length > 0
          ? controller.tabs.length === 1
            ? t('sessions.fileViewer.office.oneSheet', '1 sheet')
            : t('sessions.fileViewer.office.sheetCount', '{{count}} sheets', {
                count: controller.tabs.length,
              })
          : ''}
      </span>
      <span {...stylex.props(officeFrameStyles.spacer)} />
      {copyStatus ? (
        <span {...stylex.props(styles.copyBadge)} role="status" aria-live="polite">
          {copyStatus}
        </span>
      ) : null}
      <div {...stylex.props(officeFrameStyles.group)}>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          aria-label={zoomOutLabel}
          title={zoomOutLabel}
          disabled={!controller.canZoomOut}
          onClick={controller.zoomOut}
        >
          <ZoomOut size={16} aria-hidden />
        </Button>
        <span
          {...stylex.props(officeFrameStyles.label, officeFrameStyles.tabularLabel)}
          aria-label={t('sessions.fileViewer.pdf.zoomLevel', 'Zoom level')}
        >
          {Math.round(controller.zoomScale)}%
        </span>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          aria-label={zoomInLabel}
          title={zoomInLabel}
          disabled={!controller.canZoomIn}
          onClick={controller.zoomIn}
        >
          <ZoomIn size={16} aria-hidden />
        </Button>
      </div>
      <span {...stylex.props(officeFrameStyles.divider)} aria-hidden="true" />
      <div {...stylex.props(officeFrameStyles.group)}>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          aria-label={copySelectionLabel}
          title={copySelectionLabel}
          disabled={isCopying || !canReadSelection}
          onClick={onCopy}
        >
          <Copy size={16} aria-hidden />
        </Button>
        {select ? (
          <Tooltip content={annotateLabel}>
            <Button
              type="button"
              icon
              aria-label={annotateLabel}
              size="mini"
              variant="ghost"
              disabled={!canReadSelection}
              onClick={(event) =>
                select(async (signal) => {
                  const location = getXlsxSelectionLocation(controller);
                  const data = await readXlsxSelectionClipboard(controller, signal);
                  return { path, location, text: data.text };
                }, event.currentTarget)
              }
            >
              <MessageSquarePlus size={16} aria-hidden />
            </Button>
          </Tooltip>
        ) : null}
        <DocumentCaptureButton />
      </div>
    </div>
  );
}

export function SessionFileXlsxRenderer({
  buffer,
  path,
  fileActions,
}: {
  readonly buffer: ArrayBuffer;
  readonly path: string;
  readonly fileActions?: SessionFileErrorActions;
}) {
  const { t } = useTranslation();
  const isDark = useResolvedTheme() === 'dark';
  const controller = useXlsxViewerController({
    file: buffer,
    fileName: path.split('/').pop(),
    readOnly: true,
    allowResizeInReadOnly: true,
    useWorker: true,
    maxFileSizeBytes: 25 * 1024 * 1024,
  });
  const copyingRef = useRef<AbortController | null>(null);
  const [isCopying, setIsCopying] = useState(false);
  const ownerWindow = useOwnerDocument()?.defaultView ?? undefined;
  const [copyStatus, setCopyStatus] = useState('');
  useEffect(() => {
    setCopyStatus('');
    setIsCopying(false);
    return () => {
      copyingRef.current?.abort();
      copyingRef.current = null;
    };
  }, [buffer, controller.activeTabIndex]);
  useEffect(() => {
    if (!copyStatus) return undefined;
    const timer = setTimeout(() => setCopyStatus(''), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);
  const copySelection = () => {
    if (copyingRef.current || controller.isLoading || !controller.activeSheet) return;
    const request = new AbortController();
    copyingRef.current = request;
    setIsCopying(true);
    setCopyStatus('');
    // Start the clipboard write during the gesture; its data can arrive from the worker later.
    void writeSpreadsheetClipboard(
      readXlsxSelectionClipboard(controller, request.signal),
      ownerWindow
    )
      .then(() => {
        if (!request.signal.aborted) {
          setCopyStatus(t('sessions.fileViewer.spreadsheet.copied', 'Selection copied'));
        }
      })
      .catch((error: unknown) => {
        if (request.signal.aborted) return;
        setCopyStatus(
          error instanceof RangeError
            ? t('sessions.fileViewer.spreadsheet.copyTooLarge', 'Select a smaller range to copy')
            : t('sessions.fileViewer.spreadsheet.copyFailed', 'Could not copy the selection')
        );
      })
      .finally(() => {
        if (copyingRef.current === request) {
          copyingRef.current = null;
          setIsCopying(false);
        }
      });
  };
  const isGridCopyTarget = (target: EventTarget | null) =>
    isDomElement(target) &&
    target.closest('[role="grid"]') !== null &&
    target.closest('input, textarea, [contenteditable="true"]') === null;
  const unavailable = (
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
  return (
    <OfficeViewerFrame
      label={t('sessions.fileViewer.office.xlsxViewer', 'XLSX viewer')}
      toolbar={null}
    >
      <div
        {...stylex.props(styles.viewer)}
        onKeyDownCapture={(event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            event.key.toLowerCase() === 'c' &&
            isGridCopyTarget(event.target)
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) copySelection();
          }
        }}
        onCopyCapture={(event) => {
          if (!isGridCopyTarget(event.target)) return;
          event.preventDefault();
          event.stopPropagation();
          copySelection();
        }}
      >
        <div {...stylex.props(styles.gridHost)}>
          <XlsxViewer
            controller={controller}
            height="100%"
            isDark={isDark}
            readOnly
            allowResizeInReadOnly
            rounded={false}
            showDefaultToolbar={false}
            toolbar={() => (
              <XlsxToolbar
                controller={controller}
                copyStatus={copyStatus}
                isCopying={isCopying}
                onCopy={copySelection}
                path={path}
              />
            )}
            loadingState={
              <div {...stylex.props(styles.loading)} role="status">
                <Spinner label={null} />
                {t('sessions.fileViewer.office.loading', 'Loading document…')}
              </div>
            }
            errorState={unavailable}
            fileTooLargeState={unavailable}
          />
        </div>
        {!controller.isLoading && !controller.error && controller.tabs.length > 0 ? (
          <XlsxSheetBar controller={controller} />
        ) : null}
      </div>
    </OfficeViewerFrame>
  );
}

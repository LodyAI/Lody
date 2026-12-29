import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { LRUCache } from '@/lib/lru-cache';
import { saveBytesAsFile } from '@/lib/download-file';
import { Menu } from '@/ui/armed-overlays';
import { CodeBlockCopyButton } from './markdown-code-block';
import { MARKDOWN_DOM } from './markdown-selection-copy';
import {
  renderMarkdownMermaidSvg,
  resolveMermaidColors,
  withMermaidColors,
} from './markdown-mermaid';

const SVG_CACHE_MAX_ENTRIES = 32;
const PNG_EXPORT_SCALE = 5;

// Keyed by source so a remount (the streaming renderer handing over to the
// static one, a virtualized row scrolling back in) paints the diagram in the
// same frame instead of flashing the empty frame while it re-renders. Colors
// come from the block's theme variables, so a theme switch reuses the entry.
const svgCache = new LRUCache<string, string>(SVG_CACHE_MAX_ENTRIES);

// Estimate a quiet placeholder height while Pele renders asynchronously so a
// freshly closed mermaid fence does not collapse to ~48px and jump open twice.
const estimateMermaidPlaceholderHeightPx = (code: string): number => {
  const lineCount = Math.max(1, code.split('\n').length);
  return Math.min(360, Math.max(120, lineCount * 22 + 48));
};

function useMermaidSvg(code: string): string | null {
  const [rendered, setRendered] = useState<{ code: string; svg: string } | null>(null);

  useEffect(() => {
    if (svgCache.has(code)) return undefined;
    let cancelled = false;
    void renderMarkdownMermaidSvg(code).then((svg) => {
      svgCache.set(code, svg);
      if (!cancelled) setRendered({ code, svg });
    });
    return () => {
      cancelled = true;
    };
  }, [code]);

  return svgCache.get(code) ?? (rendered?.code === code ? rendered.svg : null);
}

const encodeText = (text: string) => new TextEncoder().encode(text);

const svgToPngBytes = (svg: string): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = image.width * PNG_EXPORT_SCALE;
      canvas.height = image.height * PNG_EXPORT_SCALE;
      const context = canvas.getContext('2d');
      if (!context) {
        reject(new Error('Canvas 2D context unavailable'));
        return;
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('PNG encoding failed'));
          return;
        }
        void blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject);
      }, 'image/png');
    };
    image.onerror = () => reject(new Error('SVG failed to load'));
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });

function MermaidDownloadMenu({
  code,
  svg,
  hostRef,
}: {
  code: string;
  svg: string | null;
  hostRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const reportExportFailure = () =>
    toast.error(t('sessions.fileActions.downloadFailed', 'Could not download that file.'));
  const label = t('sessions.diagram.download', 'Download diagram');
  // A file leaves the themed block, so it carries the colors in effect now.
  const exportSvg = () =>
    svg && hostRef.current ? withMermaidColors(svg, resolveMermaidColors(hostRef.current)) : svg;

  return (
    <Menu.Root>
      <Menu.Trigger aria-label={label} title={label}>
        <Download size={14} />
      </Menu.Trigger>
      <Menu.Content align="end">
        <Menu.Item
          disabled={!svg}
          onClick={() => {
            const file = exportSvg();
            if (file)
              void saveBytesAsFile('diagram.svg', encodeText(file)).catch(reportExportFailure);
          }}
        >
          {t('sessions.diagram.downloadSvg', 'SVG')}
        </Menu.Item>
        <Menu.Item
          disabled={!svg}
          onClick={() => {
            const file = exportSvg();
            if (!file) return;
            void svgToPngBytes(file)
              .then((bytes) => saveBytesAsFile('diagram.png', bytes))
              .catch(reportExportFailure);
          }}
        >
          {t('sessions.diagram.downloadPng', 'PNG')}
        </Menu.Item>
        <Menu.Item
          onClick={() => {
            void saveBytesAsFile('diagram.mmd', encodeText(code)).catch(reportExportFailure);
          }}
        >
          {t('sessions.diagram.downloadSource', 'Mermaid source')}
        </Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

export const MarkdownMermaidBlock = memo(function MarkdownMermaidBlock({ code }: { code: string }) {
  const { t } = useTranslation();
  const svg = useMermaidSvg(code);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);

  useLayoutEffect(() => {
    const height = svgHostRef.current?.offsetHeight ?? 0;
    if (height > 0) lastHeightRef.current = height;
  }, [svg]);

  const pendingMinHeight =
    lastHeightRef.current > 0 ? lastHeightRef.current : estimateMermaidPlaceholderHeightPx(code);

  return (
    <div data-streamdown="mermaid-block">
      <div data-streamdown="mermaid-block-actions" {...{ [MARKDOWN_DOM.copyChromeAttr]: '' }}>
        <MermaidDownloadMenu code={code} svg={svg} hostRef={svgHostRef} />
        <CodeBlockCopyButton code={code} />
      </div>
      <div data-streamdown="mermaid">
        <div>
          {svg ? (
            <div
              ref={svgHostRef}
              data-streamdown="mermaid-svg"
              role="img"
              aria-label={t('sessions.diagramViewer.title', 'Diagram')}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : (
            <div
              data-streamdown="mermaid-pending"
              aria-busy="true"
              style={{ minHeight: `${pendingMinHeight}px` }}
            />
          )}
        </div>
      </div>
    </div>
  );
});

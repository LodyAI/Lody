import * as stylex from '@stylexjs/stylex';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { useStableCallback } from '@/hooks/use-stable-callback';
import {
  buildStaticHtmlPreviewDocument,
  getStaticHtmlPreviewLogicalUrl,
} from './static-html-preview-document';
import { useManagedPreviewFrame } from './use-managed-preview-frame';

const styles = stylex.create({
  host: { width: '100%', height: '100%', minHeight: 0, flex: '1 1 0%', backgroundColor: '#fff' },
});

/** Self-contained preview without annotation. Callers own engine support and any required opt-in. */
export function StaticHtmlScriptPreview({
  path,
  text,
  onNavigationRequest,
}: {
  readonly path: string;
  readonly text: string;
  readonly onNavigationRequest: (url: string) => void;
}) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const documentHtml = useMemo(() => buildStaticHtmlPreviewDocument(text), [text]);
  const logicalUrl = useMemo(() => getStaticHtmlPreviewLogicalUrl(path), [path]);
  const handleNavigationRequest = useStableCallback(onNavigationRequest);
  useManagedPreviewFrame({
    hostRef,
    sessionId: null,
    viewerUrl: logicalUrl,
    logicalUrl,
    documentHtml,
    scriptsOptedIn: true,
    title: t('sessions.fileViewer.htmlPreview.scriptFrameTitle', 'HTML preview (scripts running)'),
    annotationEnabled: false,
    onNavigationRequest: handleNavigationRequest,
  });
  return <div ref={hostRef} {...stylex.props(styles.host)} data-lody-static-html-script-preview />;
}

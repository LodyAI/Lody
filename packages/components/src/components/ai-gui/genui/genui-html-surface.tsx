/**
 * Inline sandboxed HTML escape hatch for `genui-html` fenced blocks.
 *
 * Executes self-contained `<canvas>`, WebGL, Web Audio, or physics HTML widgets
 * inside an opaque-origin `credentialless` zero-network iframe, inheriting
 * Lody's live `@lody/ui` design tokens and bounding active iframes via an LRU
 * registry so long conversations stay responsive.
 */
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Code2, Eye, Maximize2, Minimize2, Play, RotateCcw } from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  getExecutableHtmlPreviewSupport,
  type ExecutableHtmlPreviewSupport,
} from '../../sessions/managed-preview-frame-cache';
import { GenuiCapabilitiesContext } from './genui-capabilities-context';
import {
  GENUI_HTML_ALLOW,
  GENUI_HTML_CHANNEL,
  GENUI_HTML_DEFAULT_HEIGHT,
  GENUI_HTML_SANDBOX,
  buildGenuiHtmlDocument,
  clampGenuiHtmlHeight,
  defaultGenuiHtmlActiveRegistry,
  extractHtmlTitle,
  generateBridgeNonce,
  readHostThemeSnapshot,
  type GenuiHtmlActiveRegistry,
} from './genui-html-document';

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    minWidth: 0,
    marginBlock: space[2],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1.5],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, ${colors.label} 3%, transparent)`,
    minHeight: '32px',
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  title: {
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  actionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    borderWidth: 0,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, ${colors.label} 6%, transparent)`,
    },
    color: colors.secondaryLabel,
    cursor: 'pointer',
    fontSize: text.footnoteSize,
    paddingBlock: '3px',
    paddingInline: space[1.5],
    borderRadius: radius.small,
  },
  frameHost: {
    width: '100%',
    minWidth: 0,
    overflow: 'hidden',
    backgroundColor: 'transparent',
    transitionProperty: 'height',
    transitionDuration: '120ms',
  },
  frame: {
    display: 'block',
    width: '100%',
    height: '100%',
    borderWidth: 0,
    backgroundColor: 'transparent',
  },
  placeholder: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: space[4],
    paddingInline: space[4],
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
  },
  placeholderText: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  placeholderTitle: {
    color: colors.label,
    fontWeight: 500,
    fontSize: text.subheadlineSize,
  },
  placeholderHint: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  sourceWrap: {
    margin: 0,
    padding: space[3],
    overflowX: 'auto',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.84em',
    lineHeight: 1.5,
    color: colors.label,
    whiteSpace: 'pre',
    maxHeight: '360px',
    overflowY: 'auto',
  },
});

const ALLOWED_BRIDGE_ACTIONS = new Set(['copy', 'sendPrompt', 'fillPrompt', 'toast']);
const BRIDGE_COOLDOWN_MS = 400;
const PROMPT_BRIDGE_COOLDOWN_MS = 1000;

export interface GenuiHtmlSurfaceProps {
  readonly code: string;
  readonly streaming?: boolean;
  readonly surfaceId?: string;
  readonly fallback?: ReactNode;
  /** Testing seam: override browser capability detection. */
  readonly supportOverride?: ExecutableHtmlPreviewSupport;
  /** Testing seam: override active-iframe LRU registry. */
  readonly registry?: GenuiHtmlActiveRegistry;
}

export function GenuiHtmlSurface({
  code,
  streaming = false,
  surfaceId,
  fallback,
  supportOverride,
  registry = defaultGenuiHtmlActiveRegistry,
}: GenuiHtmlSurfaceProps) {
  const { t } = useTranslation();
  const capabilities = useContext(GenuiCapabilitiesContext);
  const reactId = useId();
  const instanceId = surfaceId ?? `genui-html:${reactId}`;

  const support = useMemo(
    () => supportOverride ?? getExecutableHtmlPreviewSupport(),
    [supportOverride]
  );

  const [optedIn, setOptedIn] = useState(false);
  const [sleeping, setSleeping] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  const [height, setHeight] = useState(GENUI_HTML_DEFAULT_HEIGHT);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const frameHostRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastActionAtRef = useRef(0);
  const lastPromptAtRef = useRef(0);
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const lastMeasuredHeightRef = useRef(GENUI_HTML_DEFAULT_HEIGHT);

  const title = useMemo(
    () => extractHtmlTitle(code) ?? t('sessions.genui.htmlTitle', 'Interactive HTML'),
    [code, t]
  );

  const lineCount = useMemo(() => (code ? code.split('\n').length : 0), [code]);

  const isAllowedToRun = support === 'automatic' || (support === 'opt-in' && optedIn);
  const canMountFrame = !streaming && isAllowedToRun && !sleeping && !showSource;

  // Register active iframe in the bounded LRU registry so older widgets sleep
  // instead of piling up unbounded WebGL/Canvas contexts.
  useEffect(() => {
    if (!canMountFrame) {
      registry.deactivate(instanceId);
      return;
    }
    registry.activate(instanceId, () => setSleeping(true));
    return () => {
      registry.deactivate(instanceId);
    };
  }, [canMountFrame, instanceId, registry]);

  const handleResume = useCallback(() => {
    setSleeping(false);
    setOptedIn(true);
    setShowSource(false);
  }, []);

  const handleReset = useCallback(() => {
    setSleeping(false);
    setOptedIn(true);
    setShowSource(false);
    setHeight(GENUI_HTML_DEFAULT_HEIGHT);
    setResetCount((c) => c + 1);
  }, []);

  // Mount sandboxed credentialless iframe imperatively so `credentialless` is
  // set before `srcdoc` loads, and wire the nonce-authenticated message bridge
  // plus live theme synchronization.
  useEffect(() => {
    if (!canMountFrame) return;
    const host = frameHostRef.current;
    if (!host || typeof DOMParser === 'undefined') return;

    const nonce = generateBridgeNonce();
    const initialTheme = readHostThemeSnapshot(cardRef.current ?? host);
    const documentHtml = buildGenuiHtmlDocument(code, { nonce, theme: initialTheme });

    const doc = host.ownerDocument ?? document;
    const iframe = doc.createElement('iframe');
    const frameSx = stylex.props(styles.frame);
    iframe.className = frameSx.className ?? '';
    iframe.title = title;
    iframe.setAttribute('data-lody-genui-html-frame', 'true');
    iframe.setAttribute('sandbox', GENUI_HTML_SANDBOX);
    iframe.setAttribute('credentialless', '');
    iframe.setAttribute('allow', GENUI_HTML_ALLOW);
    iframe.referrerPolicy = 'no-referrer';
    iframe.srcdoc = documentHtml;

    host.replaceChildren(iframe);
    iframeRef.current = iframe;

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.channel !== GENUI_HTML_CHANNEL || data.nonce !== nonce) return;

      if (data.type === 'resize' && typeof data.height === 'number') {
        lastMeasuredHeightRef.current = data.height;
        setHeight(clampGenuiHtmlHeight(data.height, expandedRef.current));
        return;
      }

      if (data.type === 'capability' && typeof data.action === 'string') {
        if (!ALLOWED_BRIDGE_ACTIONS.has(data.action)) return;
        if (data.userActivated === false) return;
        const nav =
          typeof navigator !== 'undefined'
            ? (navigator as Navigator & { userActivation?: { isActive: boolean } })
            : undefined;
        if (nav?.userActivation && !nav.userActivation.isActive) return;

        const now = Date.now();
        const isPrompt = data.action === 'sendPrompt' || data.action === 'fillPrompt';
        if (now - lastActionAtRef.current < BRIDGE_COOLDOWN_MS) return;
        if (isPrompt && now - lastPromptAtRef.current < PROMPT_BRIDGE_COOLDOWN_MS) return;

        const member = capabilitiesRef.current[data.action];
        if (typeof member !== 'function') return;
        const rawArgs = Array.isArray(data.args) ? data.args : [];
        const first = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!first) return;
        const capped = first.slice(0, isPrompt ? 2000 : 4000);

        lastActionAtRef.current = now;
        if (isPrompt) lastPromptAtRef.current = now;

        if (data.action === 'toast') {
          const tone = typeof rawArgs[1] === 'string' ? rawArgs[1] : undefined;
          (member as (msg: string, tone?: string) => void)(capped, tone);
        } else {
          (member as (value: string) => void)(capped);
        }
      }
    };

    const win = doc.defaultView ?? window;
    win.addEventListener('message', handleMessage);

    const postTheme = () => {
      const nextTheme = readHostThemeSnapshot(cardRef.current ?? host);
      iframe.contentWindow?.postMessage(
        {
          channel: GENUI_HTML_CHANNEL,
          nonce,
          type: 'theme',
          colorScheme: nextTheme.colorScheme,
          vars: nextTheme.vars,
        },
        '*'
      );
    };

    const observer =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(postTheme) : null;
    observer?.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });

    const mediaQuery =
      typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : null;
    mediaQuery?.addEventListener?.('change', postTheme);

    return () => {
      win.removeEventListener('message', handleMessage);
      observer?.disconnect();
      mediaQuery?.removeEventListener?.('change', postTheme);
      iframeRef.current = null;
      iframe.remove();
    };
  }, [canMountFrame, code, resetCount, title]);

  if (support === 'unsupported') {
    return fallback ? <>{fallback}</> : <pre {...stylex.props(styles.sourceWrap)}>{code}</pre>;
  }

  return (
    <div ref={cardRef} {...stylex.props(styles.card)} data-lody-genui-html-surface="">
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.titleGroup)}>
          <span {...stylex.props(styles.title)}>{title}</span>
        </div>
        <div {...stylex.props(styles.actions)}>
          {!streaming && canMountFrame ? (
            <>
              <button
                type="button"
                {...stylex.props(styles.actionBtn)}
                onClick={handleReset}
                aria-label={t('sessions.genui.htmlReset', 'Reset')}
              >
                <RotateCcw size={13} aria-hidden />
                <span>{t('sessions.genui.htmlReset', 'Reset')}</span>
              </button>
              <button
                type="button"
                {...stylex.props(styles.actionBtn)}
                onClick={() =>
                  setExpanded((prev) => {
                    const next = !prev;
                    setHeight(clampGenuiHtmlHeight(lastMeasuredHeightRef.current, next));
                    return next;
                  })
                }
                aria-label={
                  expanded
                    ? t('sessions.genui.htmlCollapse', 'Collapse')
                    : t('sessions.genui.htmlExpand', 'Expand')
                }
              >
                {expanded ? (
                  <Minimize2 size={13} aria-hidden />
                ) : (
                  <Maximize2 size={13} aria-hidden />
                )}
              </button>
            </>
          ) : null}
          <button
            type="button"
            {...stylex.props(styles.actionBtn)}
            onClick={() => setShowSource((v) => !v)}
            aria-label={
              showSource
                ? t('sessions.genui.htmlPreview', 'Preview')
                : t('sessions.genui.htmlSource', 'Source')
            }
          >
            {showSource ? <Eye size={13} aria-hidden /> : <Code2 size={13} aria-hidden />}
            <span>
              {showSource
                ? t('sessions.genui.htmlPreview', 'Preview')
                : t('sessions.genui.htmlSource', 'Source')}
            </span>
          </button>
        </div>
      </div>

      {showSource ? (
        fallback ? (
          <>{fallback}</>
        ) : (
          <pre {...stylex.props(styles.sourceWrap)}>{code}</pre>
        )
      ) : streaming ? (
        <div {...stylex.props(styles.placeholder)} data-lody-genui-html-streaming="">
          <div {...stylex.props(styles.placeholderText)}>
            <span {...stylex.props(styles.placeholderTitle)}>
              {t('sessions.genui.htmlStreamingTitle', 'Generating interactive HTML…')}
            </span>
            <span {...stylex.props(styles.placeholderHint)}>
              {t(
                'sessions.genui.htmlStreamingHint',
                '{{count}} lines received — mounts when complete.',
                {
                  count: lineCount,
                }
              )}
            </span>
          </div>
        </div>
      ) : !isAllowedToRun ? (
        <div {...stylex.props(styles.placeholder)} data-lody-genui-html-optin="">
          <div {...stylex.props(styles.placeholderText)}>
            <span {...stylex.props(styles.placeholderTitle)}>
              {t('sessions.genui.htmlOptInTitle', 'Sandboxed interactive HTML')}
            </span>
            <span {...stylex.props(styles.placeholderHint)}>
              {t(
                'sessions.genui.htmlOptInHint',
                'Runs offline in an isolated sandbox with no network access.'
              )}
            </span>
          </div>
          <Button variant="secondary" size="small" onClick={handleResume}>
            <Play size={13} aria-hidden />
            {t('sessions.genui.htmlRun', 'Run')}
          </Button>
        </div>
      ) : sleeping ? (
        <div {...stylex.props(styles.placeholder)} data-lody-genui-html-paused="">
          <div {...stylex.props(styles.placeholderText)}>
            <span {...stylex.props(styles.placeholderTitle)}>
              {t('sessions.genui.htmlPausedTitle', 'Paused to save memory')}
            </span>
            <span {...stylex.props(styles.placeholderHint)}>
              {t('sessions.genui.htmlPausedHint', 'Resume to re-mount this interactive canvas.')}
            </span>
          </div>
          <Button variant="secondary" size="small" onClick={handleResume}>
            <Play size={13} aria-hidden />
            {t('sessions.genui.htmlResume', 'Resume')}
          </Button>
        </div>
      ) : (
        <div
          ref={frameHostRef}
          {...stylex.props(styles.frameHost)}
          style={{ height: `${height}px` }}
        />
      )}
    </div>
  );
}

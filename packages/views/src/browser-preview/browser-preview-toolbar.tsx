import type { ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  MessageSquarePlus,
  RotateCw,
  Share2,
  X,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';
import { themeColors } from '../tokens/theme-colors.stylex';

export { browserPreviewSurface } from './browser-preview-surface';

const styles = stylex.create({
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingInline: space[2],
    paddingBlock: space[1.5],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  navGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    flexShrink: 0,
  },
  addressBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    flexGrow: 1,
    height: '26px',
    borderRadius: radius.small,
    backgroundColor: colors.wellBackground,
    paddingInline: space[2],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  statusDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    flexShrink: 0,
    backgroundColor: themeColors.statusSuccess,
  },
  urlText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '11px',
    color: colors.label,
  },
  actions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  glyph14: { width: '14px', height: '14px' },
});

export interface BrowserPreviewToolbarProps {
  url: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  annotating?: boolean;
  annotateLabel?: string;
  annotateAriaLabel?: string;
  onBack?: () => void;
  onForward?: () => void;
  onReload?: () => void;
  onToggleAnnotate?: () => void;
  onShare?: () => void;
  onOpenExternal?: () => void;
  trailingSlot?: ReactNode;
  className?: string;
}

export function BrowserPreviewToolbar({
  url,
  canGoBack = false,
  canGoForward = false,
  loading = false,
  annotating = false,
  annotateLabel,
  annotateAriaLabel,
  onBack,
  onForward,
  onReload,
  onToggleAnnotate,
  onShare,
  onOpenExternal,
  trailingSlot,
  className,
}: BrowserPreviewToolbarProps) {
  const { t } = useTranslation();
  return (
    <div {...withClassName(stylex.props(styles.toolbar), className)}>
      <div {...stylex.props(styles.navGroup)}>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          disabled={!canGoBack}
          onClick={onBack}
          aria-label={t('sessions.browser.back', 'Back')}
        >
          <ArrowLeft {...stylex.props(styles.glyph14)} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          disabled={!canGoForward}
          onClick={onForward}
          aria-label={t('sessions.browser.forward', 'Forward')}
        >
          <ArrowRight {...stylex.props(styles.glyph14)} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          onClick={onReload}
          aria-label={
            loading
              ? t('sessions.browser.stop', 'Stop loading')
              : t('sessions.browser.reload', 'Reload')
          }
        >
          {loading ? (
            <X {...stylex.props(styles.glyph14)} />
          ) : (
            <RotateCw {...stylex.props(styles.glyph14)} />
          )}
        </Button>
      </div>

      <div {...stylex.props(styles.addressBar)}>
        <span {...stylex.props(styles.statusDot)} aria-hidden="true" />
        <span {...stylex.props(styles.urlText)} title={url}>
          {url}
        </span>
      </div>

      <div {...stylex.props(styles.actions)}>
        {onToggleAnnotate ? (
          <Button
            type="button"
            variant={annotating ? 'primary' : 'ghost'}
            size="mini"
            icon={!annotateLabel}
            aria-label={
              annotateAriaLabel ??
              (annotating
                ? t('sessions.browser.annotationDisable', 'Exit annotation mode')
                : t('sessions.browser.annotationEnable', 'Annotate page'))
            }
            aria-pressed={annotating}
            onClick={onToggleAnnotate}
          >
            <MessageSquarePlus {...stylex.props(styles.glyph14)} aria-hidden="true" />
            {annotateLabel ? <span>{annotateLabel}</span> : null}
          </Button>
        ) : null}
        {onShare ? (
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            onClick={onShare}
            aria-label={t('sessions.browser.share', 'Share preview')}
          >
            <Share2 {...stylex.props(styles.glyph14)} />
          </Button>
        ) : null}
        {onOpenExternal ? (
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            onClick={onOpenExternal}
            aria-label={t('sessions.browser.openExternal', 'Open in default browser')}
          >
            <ExternalLink {...stylex.props(styles.glyph14)} />
          </Button>
        ) : null}
        {trailingSlot}
      </div>
    </div>
  );
}

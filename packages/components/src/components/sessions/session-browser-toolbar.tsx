import { useEffect, useRef, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  MessageCircle,
  RefreshCw,
  Share2,
  X,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';

import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Toggle } from '@lody/ui/toggle';
import { Tooltip } from '@lody/ui/tooltip';
import {
  PreviewConnectionStatus,
  type PreviewConnectionStatusProps,
} from './preview-connection-status';
import { PreviewDisconnectButton } from './preview-disconnect-button';
import { PublicBrowserSessionMenu } from './public-browser-session-menu';

const styles = stylex.create({
  toolbarButton: { flexShrink: 0 },
  annotationMark: { color: colors.accent },
  toolbar: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: '2px',
    paddingInline: '6px',
    paddingBottom: '6px',
    paddingTop: 'calc(0.375rem + var(--safe-area-top))',
    transitionProperty: 'background-color',
    transitionDuration: {
      default: '160ms',
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: 'ease-out',
  },
  toolbarFocused: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--primary)) 6%, transparent)',
  },
  focusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    flexShrink: 0,
    height: '24px',
    paddingInline: '8px',
    marginInlineEnd: '2px',
    borderRadius: '9999px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--primary)) 24%, transparent)',
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--primary)) 10%, transparent)',
      ':hover': 'color-mix(in oklab, hsl(var(--primary)) 16%, transparent)',
    },
    color: colors.label,
    fontSize: text.captionSize,
    lineHeight: '14px',
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transitionProperty: 'background-color, border-color',
    transitionDuration: {
      default: '140ms',
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: 'ease-out',
  },
  focusDot: {
    width: '6px',
    height: '6px',
    borderRadius: '9999px',
    flexShrink: 0,
    backgroundColor: 'hsl(var(--primary))',
  },
  focusKbd: {
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: '12px',
    paddingInline: '4px',
    paddingBlock: '1px',
    borderRadius: '4px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--primary)) 26%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--background)) 75%, transparent)',
    color: colors.secondaryLabel,
  },
  form: { minWidth: 0, flex: '1 1 0%', paddingInline: '4px' },
  addressInput: { minWidth: 0, width: '100%' },
  statusSlot: { display: 'flex', flexShrink: 0, alignItems: 'center', marginInlineEnd: '2px' },
  icon: { width: '16px', height: '16px' },
});

type SessionBrowserToolbarProps = {
  leadingSlot?: ReactNode;
  focusAddress?: boolean;
  address: string;
  previewStatus?: PreviewConnectionStatusProps;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  annotationEnabled: boolean;
  annotationAvailable: boolean;
  sharing: boolean;
  shareAvailable: boolean;
  hasShareUrl: boolean;
  hasLocalPreview?: boolean;
  publicBrowserSession?: { browserId: string; url: string };
  onOpenExternal?: () => void;
  busy: boolean;
  previewFocused?: boolean;
  onExitPreviewFocus?: () => void;
  onAddressChange: (address: string) => void;
  onRestoreAddress: () => void;
  onNavigate: () => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onToggleAnnotation: () => void;
  onShare: () => void;
  onStopSharing: () => void;
  onStopPreviewAndProcess?: () => void;
};

const TOOLBAR_TOOLTIP_COLLISION_AVOIDANCE = {
  side: 'shift',
  align: 'shift',
  fallbackAxisSide: 'none',
} as const;

function ToolbarButton({
  label,
  children,
  className,
  xstyle,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            icon
            className={className}
            xstyle={[styles.toolbarButton, xstyle]}
            aria-label={label}
            {...props}
          >
            {children}
          </Button>
        }
      />
      <Tooltip.Content side="top" collisionAvoidance={TOOLBAR_TOOLTIP_COLLISION_AVOIDANCE}>
        {label}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

export function SessionBrowserToolbar({
  leadingSlot,
  focusAddress = false,
  address,
  previewStatus,
  canGoBack,
  canGoForward,
  loading,
  annotationEnabled,
  annotationAvailable,
  sharing,
  shareAvailable,
  hasShareUrl,
  hasLocalPreview = false,
  publicBrowserSession,
  onOpenExternal,
  busy,
  previewFocused = false,
  onExitPreviewFocus,
  onAddressChange,
  onRestoreAddress,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onStop,
  onToggleAnnotation,
  onShare,
  onStopSharing,
  onStopPreviewAndProcess,
}: SessionBrowserToolbarProps) {
  const { t } = useTranslation();
  const addressInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusAddress) addressInputRef.current?.focus();
  }, [focusAddress]);

  const annotationLabel = annotationAvailable
    ? annotationEnabled
      ? t('sessions.browser.annotationDisable', 'Exit annotation mode')
      : t('sessions.browser.annotationEnable', 'Annotate page')
    : t(
        'sessions.browser.annotationManagedOnly',
        'Annotation is available only for local and private-network pages'
      );

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onNavigate();
  };

  return (
    <Tooltip.Provider delay={350}>
      {/* Pad for the notch on mobile full-screen drawers; desktop keeps
         `--safe-area-top: 0` so the bar height is unchanged. */}
      <div {...stylex.props(styles.toolbar, previewFocused && styles.toolbarFocused)}>
        {leadingSlot}
        <ToolbarButton
          label={t('sessions.browser.back', 'Back')}
          disabled={!canGoBack || busy}
          onClick={onBack}
        >
          <ArrowLeft {...stylex.props(styles.icon)} />
        </ToolbarButton>
        <ToolbarButton
          label={t('sessions.browser.forward', 'Forward')}
          disabled={!canGoForward || busy}
          onClick={onForward}
        >
          <ArrowRight {...stylex.props(styles.icon)} />
        </ToolbarButton>
        <ToolbarButton
          label={
            loading
              ? t('sessions.browser.stop', 'Stop loading')
              : t('sessions.browser.reload', 'Reload')
          }
          disabled={busy}
          onClick={loading ? onStop : onReload}
        >
          {loading ? (
            <X {...stylex.props(styles.icon)} />
          ) : (
            <RefreshCw {...stylex.props(styles.icon)} />
          )}
        </ToolbarButton>

        <form {...stylex.props(styles.form)} onSubmit={submit}>
          <Input
            ref={addressInputRef}
            type="text"
            inputMode="url"
            value={address}
            onChange={(event) => onAddressChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onRestoreAddress();
                event.currentTarget.blur();
              }
            }}
            placeholder={t('sessions.browser.addressPlaceholder', 'Enter a URL')}
            aria-label={t('sessions.browser.address', 'Address')}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy}
            xstyle={styles.addressInput}
            trailing={
              previewStatus ? (
                <div {...stylex.props(styles.statusSlot)}>
                  <PreviewConnectionStatus {...previewStatus} />
                </div>
              ) : undefined
            }
          />
        </form>

        {previewFocused ? (
          <Tooltip.Root>
            <Tooltip.Trigger
              render={
                <button
                  type="button"
                  data-testid="preview-focus-indicator"
                  aria-label={t(
                    'sessions.browser.previewFocusedHint',
                    'Shortcuts are active in preview. Press Esc or click outside to return to Lody.'
                  )}
                  onClick={onExitPreviewFocus}
                  {...stylex.props(styles.focusPill)}
                >
                  <span {...stylex.props(styles.focusDot)} aria-hidden="true" />
                  <span>{t('sessions.browser.previewFocused', 'Preview active')}</span>
                  <kbd {...stylex.props(styles.focusKbd)}>Esc</kbd>
                </button>
              }
            />
            <Tooltip.Content side="top" collisionAvoidance={TOOLBAR_TOOLTIP_COLLISION_AVOIDANCE}>
              {t(
                'sessions.browser.previewFocusedHint',
                'Shortcuts are active in preview. Press Esc or click outside to return to Lody.'
              )}
            </Tooltip.Content>
          </Tooltip.Root>
        ) : null}

        {publicBrowserSession ? (
          <PublicBrowserSessionMenu
            browserId={publicBrowserSession.browserId}
            url={publicBrowserSession.url}
            disabled={busy}
          />
        ) : null}
        {onOpenExternal ? (
          <ToolbarButton
            label={t('sessions.browser.openExternal', 'Open in default browser')}
            disabled={busy}
            onClick={onOpenExternal}
          >
            <ExternalLink {...stylex.props(styles.icon)} />
          </ToolbarButton>
        ) : null}
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Toggle
                icon
                type="button"
                pressed={annotationEnabled}
                disabled={!annotationAvailable || busy}
                aria-label={annotationLabel}
                onPressedChange={onToggleAnnotation}
              >
                <MessageCircle
                  {...stylex.props(styles.icon, annotationEnabled && styles.annotationMark)}
                />
              </Toggle>
            }
          />
          <Tooltip.Content side="top" collisionAvoidance={TOOLBAR_TOOLTIP_COLLISION_AVOIDANCE}>
            {annotationLabel}
          </Tooltip.Content>
        </Tooltip.Root>
        <ToolbarButton
          label={
            hasShareUrl
              ? t('sessions.browser.copyShareUrl', 'Copy share URL')
              : t('sessions.browser.share', 'Share preview')
          }
          disabled={!shareAvailable || busy}
          onClick={onShare}
        >
          {sharing ? (
            <Spinner label={null} size="small" />
          ) : (
            <Share2 {...stylex.props(styles.icon)} />
          )}
        </ToolbarButton>
        {hasShareUrl || hasLocalPreview ? (
          <PreviewDisconnectButton
            size="icon"
            primaryLabel={
              hasShareUrl
                ? t('sessions.browser.stopSharing', 'Stop sharing')
                : t('sessions.browser.stopPreview', 'Close preview')
            }
            menuAriaLabel={t('sessions.browser.disconnectOptions', 'Preview disconnect options')}
            disconnectOnlyLabel={
              hasShareUrl
                ? t('sessions.browser.disconnectRemoteOnly', 'Stop remote preview only')
                : t('sessions.browser.disconnectPreviewOnly', 'Close preview only')
            }
            disconnectAndTerminateLabel={t(
              'sessions.browser.disconnectAndStopProcess',
              'Close preview and stop server'
            )}
            disabled={busy}
            onDisconnectOnly={onStopSharing}
            onDisconnectAndTerminate={onStopPreviewAndProcess}
            testId="browser-disconnect-button"
          />
        ) : null}
      </div>
    </Tooltip.Provider>
  );
}

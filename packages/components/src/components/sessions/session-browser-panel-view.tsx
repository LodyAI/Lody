import type { ComponentProps, ReactNode, Ref } from 'react';
import { Globe2, ShieldAlert } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { useIsMobile } from '@/hooks/use-mobile';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { SessionBrowserToolbar } from './session-browser-toolbar';
import * as Status from './preview-connection-status';

const s = stylex.create({
  ml: { marginLeft: 'auto' },
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    outlineStyle: 'none',
  },
  viewportFrame: {
    display: 'flex',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    flexDirection: 'column',
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: 'transparent',
    transitionProperty: 'border-color',
    transitionDuration: {
      default: '160ms',
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: 'ease-out',
  },
  viewportFrameFocused: {
    borderColor: 'color-mix(in oklab, hsl(var(--primary)) 48%, transparent)',
  },
  bg: { backgroundColor: colors.background },
  t12: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading },
  err: { display: 'flex', alignItems: 'flex-start', gap: 8, paddingInline: 12, paddingBlock: 8 },
  errB: { borderBottomWidth: 1, borderBottomStyle: 'solid', color: colors.destructive },
  errC: { borderBottomColor: `color-mix(in oklab, ${colors.destructive} 30%, transparent)` },
  errBg: { backgroundColor: `color-mix(in oklab, ${colors.destructive} 8%, transparent)` },
  errI: { flexShrink: 0, marginTop: 2 },
  errT: { minWidth: 0, overflowWrap: 'break-word' },
  note: { margin: 0, paddingInline: 12, paddingBlock: 8, color: colors.secondaryLabel },
  pane: { display: 'flex', flex: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center' },
  muted: { gap: 8, color: colors.secondaryLabel },
  prog: { fontSize: text.bodySize, lineHeight: text.bodyLeading },
  empty: {
    flexDirection: 'column',
    paddingInline: space[6],
    paddingBlock: space[8],
    textAlign: 'center',
  },
  emptyCard: {
    display: 'flex',
    width: '100%',
    maxWidth: '24rem',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
  },
  emptyIcon: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  emptyHeader: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1],
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
    textWrap: 'balance',
  },
  emptyT: {
    maxWidth: '22rem',
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    textWrap: 'balance',
    overflowWrap: 'anywhere',
  },
  emptyForm: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    gap: space[2],
    marginTop: space[1],
  },
  emptyInput: { minWidth: 0, flex: '1 1 0%' },
});

export type ManagedNavigationPhase = 'resolving-machine' | 'opening-local' | 'creating-tunnel';
const PHASES: Record<ManagedNavigationPhase, readonly [string, string]> = {
  'resolving-machine': ['sessions.browser.resolvingMachine', 'Resolving the session machine…'],
  'creating-tunnel': [
    'sessions.browser.creatingTunnel',
    'Establishing a secure preview connection…',
  ],
  'opening-local': ['sessions.browser.openingLocal', 'Opening the local preview…'],
};

export function SessionBrowserPanelView(p: {
  panelRootRef?: Ref<HTMLDivElement>;
  className?: string;
  toolbar: ComponentProps<typeof SessionBrowserToolbar>;
  previewStatus?: Status.PreviewConnectionStatusProps;
  previewFocused?: boolean;
  onExitPreviewFocus?: () => void;
  error?: string | null;
  onDismissError: () => void;
  navigationPhase?: ManagedNavigationPhase | null;
  suggestedAddress?: string;
  tunnelDisclosure?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const mob = useIsMobile();
  const has = Boolean(p.children);
  const ps = p.previewStatus;
  const showErr = Boolean(p.error) && !(ps && !has && Status.getPreviewDiagnostic(ps) === p.error);
  const root = stylex.props(s.root, s.bg);
  const phase = p.navigationPhase ? PHASES[p.navigationPhase] : null;
  const url = p.suggestedAddress;
  const emptySubmitDisabled = p.toolbar.busy || p.toolbar.address.trim().length === 0;
  const emptyText = !url
    ? t(
        'sessions.browser.emptyNoCandidate',
        'Enter a URL to preview, or ask the agent to report its dev server.'
      )
    : mob
      ? t('sessions.browser.emptyWithCandidateMobile', 'Tap Open to preview {{url}}', { url })
      : t('sessions.browser.emptyWithCandidate', 'Press Enter to open {{url}}', { url });
  const phaseMsg =
    phase &&
    (mob
      ? t('sessions.browser.connectingNetwork', 'Establishing network connection')
      : t(phase[0], phase[1]));
  const discMsg = t(
    'sessions.browser.tunnelDisclosure',
    'Page content passes through the tunnel service as plaintext; this preview is not end-to-end encrypted.'
  );
  return (
    <div
      ref={p.panelRootRef}
      tabIndex={-1}
      data-lody-preview-focused={p.previewFocused ? 'true' : undefined}
      {...root}
      className={[root.className, p.className].filter(Boolean).join(' ')}
    >
      {!(p.toolbar.annotationEnabled && has) ? (
        <SessionBrowserToolbar
          {...p.toolbar}
          previewFocused={p.previewFocused}
          onExitPreviewFocus={p.onExitPreviewFocus}
          previewStatus={ps ? { ...ps, hidePopoverActions: !has } : undefined}
        />
      ) : null}
      {p.tunnelDisclosure && <p {...stylex.props(s.t12, s.note)}>{discMsg}</p>}
      {showErr && (
        <div role="alert" {...stylex.props(s.t12, s.err, s.errB, s.errC, s.errBg)}>
          <ShieldAlert size={14} {...stylex.props(s.errI)} />
          <span data-text-selectable {...stylex.props(s.errT)}>
            {p.error}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            xstyle={s.ml}
            onClick={p.onDismissError}
          >
            {t('common.dismiss', 'Dismiss')}
          </Button>
        </div>
      )}
      {phaseMsg && !has ? (
        <div role="status" aria-live="polite" {...stylex.props(s.pane, s.muted, s.bg, s.prog)}>
          <Spinner label={null} size="small" />
          <span>{phaseMsg}</span>
        </div>
      ) : has ? (
        <div
          {...stylex.props(s.viewportFrame, p.previewFocused && s.viewportFrameFocused)}
          data-testid="preview-viewport-frame"
        >
          {p.children}
        </div>
      ) : ps ? (
        <Status.PreviewConnectionPlaceholder {...ps} />
      ) : (
        <div {...stylex.props(s.pane, s.bg, s.empty)} data-testid="browser-preview-empty-state">
          <div {...stylex.props(s.emptyCard)}>
            <Globe2 size={24} strokeWidth={1.5} {...stylex.props(s.emptyIcon)} aria-hidden />
            <div {...stylex.props(s.emptyHeader)}>
              <p {...stylex.props(s.emptyTitle)}>
                {t('sessions.browser.emptyTitle', 'Open a preview')}
              </p>
              <p {...stylex.props(s.emptyT)}>{emptyText}</p>
            </div>
            <form
              {...stylex.props(s.emptyForm)}
              onSubmit={(event) => {
                event.preventDefault();
                if (emptySubmitDisabled) return;
                p.toolbar.onNavigate();
              }}
            >
              <Input
                size="medium"
                type="text"
                inputMode="url"
                value={p.toolbar.address}
                onChange={(event) => p.toolbar.onAddressChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !isImeComposingKeyboardEvent(event)) {
                    event.preventDefault();
                    p.toolbar.onRestoreAddress();
                    event.currentTarget.blur();
                  }
                }}
                placeholder={t('sessions.browser.emptyAddressPlaceholder', 'http://localhost:3000')}
                aria-label={t('sessions.browser.emptyAddressLabel', 'Preview URL')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={p.toolbar.busy}
                xstyle={s.emptyInput}
              />
              <Button type="submit" variant="primary" size="medium" disabled={emptySubmitDisabled}>
                {t('common.open', 'Open')}
              </Button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

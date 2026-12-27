import { useEffect, useState, type ComponentType, type ReactElement } from 'react';
import type { PreviewConnection } from '@lody/shared';
import { Check, CloudOff, Copy, Link2Off, Monitor, RadioTower } from 'lucide-react';
import { RefreshCw, TimerOff, TriangleAlert } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { toast } from '@/lib/toast';
import { PreviewDisconnectButton } from './preview-disconnect-button';

const s = stylex.create({
  group: { display: 'flex', alignItems: 'center', gap: 2 },
  full: { width: '100%' },
  ctr: { display: 'flex', alignItems: 'center', justifyContent: 'center' },
  ctrBody: { maxWidth: '28rem', flexDirection: 'column', textAlign: 'center' },
  head: { display: 'flex', width: '100%', alignItems: 'flex-start', gap: 10 },
  headCtr: { flexDirection: 'column', alignItems: 'center' },
  mark: { width: 24, height: 24, flexShrink: 0, borderRadius: radius.full },
  muted: { backgroundColor: 'hsl(var(--muted))', color: colors.secondaryLabel },
  dBg: { backgroundColor: `color-mix(in oklab, ${colors.destructive} 10%, transparent)` },
  dFg: { color: colors.destructive },
  iFill: { width: '100%', height: '100%', flexShrink: 0 },
  min0: { minWidth: 0 },
  title: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
  },
  t11: { fontSize: uiText.captionSize, lineHeight: 1.375 },
  detail: { margin: 0, marginTop: 2, color: colors.secondaryLabel },
  diag: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 4,
    marginTop: 8,
    paddingInlineStart: 8,
    paddingInlineEnd: 4,
    paddingBlock: 4,
    borderRadius: 6,
    textAlign: 'left',
  },
  diagText: {
    margin: 0,
    flex: 1,
    minWidth: 0,
    paddingBlock: 4,
    maxHeight: 160,
    overflowY: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  copyIcon: { width: 14, height: 14, flexShrink: 0 },
  copySuccess: { color: colors.success },
  copyErr: { margin: 0, marginTop: 4, textAlign: 'left' },
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
    pointerEvents: 'none',
  },
  div: { marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopStyle: 'solid' },
  divC: { borderTopColor: colors.separator },
  facts: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  fRow: { marginBottom: space[1] },
  acts: { display: 'flex', gap: 6, justifyContent: 'flex-end' },
  actsC: { justifyContent: 'center' },
  ph: { flex: 1, minHeight: 0, paddingInline: 24, paddingBlock: 32 },
});

export type PreviewConnectionStatusProps = {
  local: boolean;
  connection?: PreviewConnection;
  checking?: boolean;
  unconfirmed?: boolean;
  busy?: boolean;
  unavailableReason?: string;
  error?: string | null;
  remoteMachineName?: string;
  hasShareUrl?: boolean;
  hidePopoverActions?: boolean;
  onRestore?: () => void;
  onStopSharing?: () => void;
  onStopAndKillProcess?: () => void;
};

type Icon = ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;
type Entry = readonly [Icon | null, string, string];
const CFG = {
  local: [Monitor, 'Local direct', 'Direct preview on this machine.'],
  active: [RadioTower, 'Preview connected', 'Connected through a remote share link.'],
  connecting: [
    null,
    'Creating preview link…',
    'Opening a remote share link for this localhost target.',
  ],
  checking: [null, 'Checking preview link…', 'Verifying the preview link in the background.'],
  unconfirmed: [
    TriangleAlert,
    'Unable to confirm connection right now',
    'Connection check timed out. Keeping the current page open.',
  ],
  expired: [
    TimerOff,
    'Preview link expired',
    'Closed after 1 hour idle. The address is preserved.',
  ],
  closed: [Link2Off, 'Preview stopped', 'Remote sharing was stopped.'],
  failed: [TriangleAlert, 'Preview unavailable', 'Remote sharing is unavailable.'],
  unavailable: [TriangleAlert, 'Preview unavailable', 'Remote sharing is unavailable.'],
  inactive: [CloudOff, 'Not shared', 'Remote sharing is not open.'],
} satisfies Record<string, Entry>;
type Kind = keyof typeof CFG;
const IB = { type: 'button', variant: 'ghost', size: 'mini', icon: true } as const;
const COPIED_RESET_MS = 2000;

export const getPreviewDiagnostic = (
  p?: Pick<PreviewConnectionStatusProps, 'unavailableReason' | 'error' | 'connection'>
): string | null => p?.unavailableReason ?? p?.error ?? p?.connection?.error?.message ?? null;
function resolveKind(p: PreviewConnectionStatusProps): Kind {
  if (p.busy || p.connection?.status === 'creating') return 'connecting';
  if (p.checking) return 'checking';
  if (p.unavailableReason) return 'unavailable';
  const st = p.connection?.status;
  if (st === 'closed' && p.connection?.closedReason === 'idle_timeout') return 'expired';
  if (st === 'failed' || (Boolean(p.error) && !p.unconfirmed)) return 'failed';
  if (p.unconfirmed) return 'unconfirmed';
  return st === 'closed' || st === 'active' ? st : p.local ? 'local' : 'inactive';
}
const glyph = (kind: Kind, fill = false) => {
  const I = CFG[kind][0];
  return I ? (
    <I {...(fill ? stylex.props(s.iFill) : { size: 14 })} aria-hidden />
  ) : (
    <Spinner label={null} diameter={fill ? '100%' : 'calc(var(--spacing) * 3.5)'} />
  );
};
const TOOLTIP_COLLISION_AVOIDANCE = {
  side: 'shift',
  align: 'shift',
  fallbackAxisSide: 'none',
} as const;
const Tip = ({
  label,
  render,
  side = 'top',
}: {
  label: string;
  render: ReactElement;
  side?: 'top' | 'bottom';
}) => (
  <Tooltip.Root>
    <Tooltip.Trigger render={render} />
    <Tooltip.Content side={side} collisionAvoidance={TOOLTIP_COLLISION_AVOIDANCE}>
      {label}
    </Tooltip.Content>
  </Tooltip.Root>
);
const isRebuild = (k: Kind) =>
  k === 'expired' || k === 'closed' || k === 'failed' || k === 'inactive';

function StatusBody(p: PreviewConnectionStatusProps & { centered?: boolean; hideFacts?: boolean }) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { centered, hideFacts, hidePopoverActions: hideActions } = p;
  const { t } = useTranslation();
  const [copyFeedback, setCopyFeedback] = useState<{
    diag: string;
    status: 'copied' | 'failed';
  } | null>(null);
  const kind = resolveKind(p);
  const danger = kind === 'failed' || kind === 'unavailable';
  const [, titleFb, defFb] = CFG[kind] as Entry;
  const defKey =
    kind === 'connecting'
      ? 'creatingDetail'
      : kind === 'unavailable'
        ? 'failedDetail'
        : `${kind}Detail`;
  const [dKey, dFb] = !p.local
    ? [defKey, defFb]
    : kind === 'active'
      ? ['localSharingDetail', 'Direct locally; remote sharing is on.']
      : kind === 'inactive'
        ? ['localDetail', CFG.local[2]]
        : kind === 'expired' || kind === 'closed' || danger
          ? ['localUnavailableDetail', 'Local viewing continues; remote sharing is unavailable.']
          : [defKey, defFb];
  const diag = getPreviewDiagnostic(p);
  useEffect(() => {
    if (copyFeedback?.status !== 'copied') return undefined;
    const timer = setTimeout(() => setCopyFeedback(null), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [copyFeedback]);
  const copyStatus = copyFeedback && copyFeedback.diag === diag ? copyFeedback.status : 'idle';
  const copiedLabel = t('common.copied', 'Copied');
  const copyErrorLabel = t('sessions.browser.connection.copyError', 'Copy error');
  const copyFailedLabel = t('sessions.browser.connection.copyErrorFailed', 'Failed to copy error');
  const copyLabel = copyStatus === 'copied' ? copiedLabel : copyErrorLabel;
  const handleCopyDiag = () => {
    if (!diag) return;
    const text = diag;
    void writeTextToClipboard(text).then((ok) => {
      setCopyFeedback({ diag: text, status: ok ? 'copied' : 'failed' });
      if (!ok) toast.error(copyFailedLabel);
    });
  };
  const facts: string[] = [];
  if (!hideFacts) {
    if (p.remoteMachineName) {
      facts.push(
        t('sessions.browser.connection.machineRelation', 'Remote machine: {{machine}}', {
          machine: p.remoteMachineName,
        }),
        t(
          'sessions.browser.connection.enterConsent',
          'Enter authorizes this localhost target. Anyone with the link can access it.'
        )
      );
    } else if (p.hasShareUrl) {
      facts.push(
        t('sessions.browser.connection.linkAccess', 'Anyone with the link can access this preview.')
      );
    }
    if (p.remoteMachineName || p.hasShareUrl)
      facts.push(t('sessions.browser.connection.idlePolicy', 'Closes after 1 hour idle.'));
  }
  const showRestore =
    !hideActions &&
    Boolean(p.onRestore && (isRebuild(kind) || kind === 'unavailable' || kind === 'unconfirmed'));
  const showStop =
    !hideActions &&
    Boolean(
      p.onStopSharing && ((p.hasShareUrl && kind === 'active') || (p.local && kind === 'local'))
    );
  const pStop = p.hasShareUrl
    ? t('sessions.browser.stopSharing', 'Stop sharing')
    : t('sessions.browser.stopPreview', 'Close preview');
  const oStop = p.hasShareUrl
    ? t('sessions.browser.disconnectRemoteOnly', 'Stop remote preview only')
    : t('sessions.browser.disconnectPreviewOnly', 'Close preview only');
  const tStop = t('sessions.browser.disconnectAndStopProcess', 'Close preview and stop server');
  const mAria = t('sessions.browser.disconnectOptions', 'Preview disconnect options');
  const rLabel =
    p.connection?.closedReason === 'revoked'
      ? t('sessions.browser.connection.reopen', 'Reopen preview')
      : t('sessions.browser.connection.restore', 'Restore preview');
  return (
    <div {...stylex.props(s.full, centered && s.ctr, centered && s.ctrBody)}>
      <div {...stylex.props(s.head, centered && s.headCtr)}>
        <span {...stylex.props(s.ctr, s.mark, danger ? [s.dBg, s.dFg] : s.muted)}>
          {glyph(kind)}
        </span>
        <div {...stylex.props(s.min0)}>
          <p {...stylex.props(s.title)}>{t(`sessions.browser.connection.${kind}`, titleFb)}</p>
          <p {...stylex.props(s.t11, s.detail)}>{t(`sessions.browser.connection.${dKey}`, dFb)}</p>
        </div>
      </div>
      {diag && (
        <>
          <div {...stylex.props(s.full, s.dBg, s.dFg, s.diag)}>
            <p
              data-text-selectable
              data-testid="preview-diagnostic-text"
              {...stylex.props(s.t11, s.diagText)}
            >
              {diag}
            </p>
            <Tip
              label={copyLabel}
              side="top"
              render={
                <Button
                  {...IB}
                  tone={copyStatus === 'copied' ? 'neutral' : 'destructive'}
                  data-testid="preview-diagnostic-copy"
                  data-copied={copyStatus === 'copied' ? 'true' : undefined}
                  aria-label={copyLabel}
                  onClick={handleCopyDiag}
                >
                  {copyStatus === 'copied' ? (
                    <Check {...stylex.props(s.copyIcon, s.copySuccess)} aria-hidden />
                  ) : (
                    <Copy {...stylex.props(s.copyIcon)} aria-hidden />
                  )}
                </Button>
              }
            />
          </div>
          <span role="status" aria-live="polite" {...stylex.props(s.srOnly)}>
            {copyStatus === 'copied' ? copiedLabel : ''}
          </span>
          {copyStatus === 'failed' && (
            <p role="status" {...stylex.props(s.full, s.t11, s.dFg, s.copyErr)}>
              {copyFailedLabel}
            </p>
          )}
        </>
      )}
      {facts.length > 0 && (
        <ul {...stylex.props(s.full, s.div, s.divC, s.t11, s.facts)}>
          {facts.map((f, i) => (
            <li key={f} {...stylex.props(i < facts.length - 1 && s.fRow)}>
              {f}
            </li>
          ))}
        </ul>
      )}
      {(showRestore || showStop) && (
        <div {...stylex.props(s.full, s.div, s.divC, s.acts, centered && s.actsC)}>
          {showStop && p.onStopSharing && (
            <PreviewDisconnectButton
              size="mini"
              primaryLabel={pStop}
              menuAriaLabel={mAria}
              disconnectOnlyLabel={oStop}
              disconnectAndTerminateLabel={tStop}
              disabled={Boolean(p.busy)}
              onDisconnectOnly={p.onStopSharing}
              onDisconnectAndTerminate={p.onStopAndKillProcess}
            />
          )}
          {showRestore && (
            <Button
              type="button"
              variant="secondary"
              size="mini"
              disabled={Boolean(p.busy || p.checking || p.unavailableReason)}
              onClick={p.onRestore}
            >
              {rLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function PreviewConnectionStatus(p: PreviewConnectionStatusProps) {
  const { t } = useTranslation();
  const kind = resolveKind(p);
  const danger = kind === 'failed' || kind === 'unavailable';
  const title = t(`sessions.browser.connection.${kind}`, CFG[kind][1]);
  const statusLabel = t('sessions.browser.connection.statusLabel', 'Preview status: {{status}}', {
    status: title,
  });
  const regenLabel = t('sessions.browser.connection.regenerateLink', 'Regenerate preview link');
  const regenBtn = (
    <Button
      {...IB}
      disabled={Boolean(p.busy || p.unavailableReason)}
      data-testid="preview-regenerate-button"
      aria-label={regenLabel}
      onClick={p.onRestore}
    >
      <RefreshCw {...stylex.props(s.iFill)} aria-hidden />
    </Button>
  );
  const statusBtn = (
    <Button
      {...IB}
      tone={danger ? 'destructive' : 'neutral'}
      data-testid="preview-status-trigger"
      aria-label={statusLabel}
    >
      {glyph(kind, true)}
    </Button>
  );
  return (
    <Tooltip.Provider delay={250}>
      <div {...stylex.props(s.group)}>
        {!p.local && Boolean(p.onRestore) && isRebuild(kind) && (
          <Tip label={regenLabel} render={regenBtn} />
        )}
        <Popover.Root>
          <Tip label={title} render={<Popover.Trigger render={statusBtn} />} />
          <Popover.Content align="end" sideOffset={6} width="calc(var(--spacing) * 72)">
            <Popover.Title visuallyHidden>{statusLabel}</Popover.Title>
            <StatusBody {...p} />
          </Popover.Content>
        </Popover.Root>
      </div>
    </Tooltip.Provider>
  );
}

export const PreviewConnectionPlaceholder = (p: PreviewConnectionStatusProps) => (
  <div role="status" aria-live="polite" {...stylex.props(s.ctr, s.ph)}>
    <StatusBody {...p} hidePopoverActions={false} centered hideFacts />
  </div>
);

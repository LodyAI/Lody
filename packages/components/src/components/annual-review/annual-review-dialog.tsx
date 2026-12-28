import { useEffect, useRef, type ReactNode } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useRouter } from '@tanstack/react-router';
import { Volume2, VolumeX, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { dialog } from '@lody/ui/dialog/dialog.tokens.stylex';
import { duration, radius } from '@lody/ui/tokens/scales.stylex';
import { annualReviewOpenAtom, annualReviewOriginAtom } from '@/atoms/annual-review';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useIsMobile } from '@/hooks/use-mobile';
import { usePlaintextCopy } from '@/hooks/use-plaintext-copy';
import { useSinceYouCame } from '@/hooks/use-since-you-came';
import { useResolvedTheme } from '@/theme-provider';
import { Dialog } from '@/ui/dialog';
import type { Point } from './opening/dive';
import { useDive } from './opening/use-dive';
import { WayInContext } from './opening/way-in';
import { nightPaper, paper } from './paper.stylex';
import { BlankPaper, EmptyPaper, SinceYouCame } from './since-you-came';
import { useAnnualReviewAudio } from './use-annual-review-audio';

/** Further than an ordinary dialog: a sheet this large would seem not to move at all. */
const sheetMotion = stylex.createTheme(dialog, { rise: '28px' });

const styles = stylex.create({
  sheet: {
    /* Leaves the traffic lights and caption buttons of a desktop window uncovered. */
    width: 'calc(100vw - 88px)',
    maxWidth: '1560px',
    height: 'calc(100dvh - 88px)',
    overflow: 'hidden',
    transitionDuration: duration.slow,
  },
  /* A phone has no room to show the app behind it. */
  wholeScreen: {
    insetBlockStart: '50%',
    width: '100vw',
    maxWidth: '100vw',
    height: '100dvh',
    maxHeight: '100dvh',
    borderRadius: 0,
    transitionDuration: duration.slow,
    overflow: 'hidden',
  },
  /* The light brings the sheet and takes it away, so the sheet itself never moves. */
  carried: { transitionDuration: '0ms' },
  leaving: { pointerEvents: 'none' },
  /* What stays behind the sheet is the last of the water. The dive decides how much. */
  water: { position: 'absolute', inset: 0, backgroundColor: 'rgb(6 18 38/.62)', opacity: 0 },
  /* Each control is its own scrap of paper, so it stays readable over pale paper and deep water alike. */
  controls: {
    position: 'absolute',
    insetBlockStart: 'calc(14px + env(safe-area-inset-top, 0px))',
    insetInlineEnd: 'calc(14px + env(safe-area-inset-right, 0px))',
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  control: {
    display: 'flex',
    borderRadius: radius.full,
    backgroundColor: paper.sheet,
    boxShadow: paper.card,
    color: paper.ink,
  },
});

export function AnnualReviewSheet({
  open,
  origin = null,
  onClose,
  children,
}: {
  readonly open: boolean;
  /** Middle of what was pressed to open it. */
  readonly origin?: Point | null;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const sheetRef = useRef<HTMLDivElement>(null);
  const dark = useResolvedTheme() === 'dark';
  const dimRef = useRef<HTMLDivElement>(null);
  const { stage, wayIn } = useDive({ open, origin, dark, sheetRef, dimRef });
  const audio = useAnnualReviewAudio({ open });
  const dives = stage !== 'none';
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Content
        closeButton={false}
        padding="none"
        gap="none"
        ref={sheetRef}
        /* Held by the paper, the arrow keys and space scroll the film right away. */
        initialFocus={() =>
          sheetRef.current?.querySelector<HTMLElement>('[data-part="scroller"]') ?? true
        }
        className={dives ? undefined : stylex.props(sheetMotion).className}
        backdropXstyle={!open && styles.leaving}
        /* Fading by the clock, it could be gone before the water is there. */
        backdropStyle={
          dives
            ? { opacity: 1, transitionDuration: '0ms', backgroundColor: 'transparent' }
            : undefined
        }
        backdropContent={
          dives ? <div ref={dimRef} data-part="dim" {...stylex.props(styles.water)} /> : null
        }
        xstyle={[
          isMobile ? styles.wholeScreen : styles.sheet,
          dives && styles.carried,
          dives && !open && styles.leaving,
        ]}
        style={stage === 'unlit' ? { opacity: 0 } : undefined}
      >
        <Dialog.Title visuallyHidden>{t('annualReview.entry', 'Since you came')}</Dialog.Title>
        <WayInContext value={wayIn}>{children}</WayInContext>
        <div {...stylex.props(dark && nightPaper, styles.controls)}>
          <div {...stylex.props(styles.control)}>
            <Button
              variant="ghost"
              size="small"
              shape="pill"
              icon
              aria-label={
                audio.muted
                  ? t('annualReview.audio.unmute', 'Unmute sound')
                  : t('annualReview.audio.mute', 'Mute sound')
              }
              onClick={audio.toggleMuted}
            >
              {audio.muted ? (
                <VolumeX size={16} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Volume2 size={16} strokeWidth={1.75} aria-hidden="true" />
              )}
            </Button>
          </div>
          <div {...stylex.props(styles.control)}>
            <Dialog.Close
              render={
                <Button
                  variant="ghost"
                  size="small"
                  shape="pill"
                  icon
                  aria-label={t('common.close', 'Close')}
                />
              }
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </Dialog.Close>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Mounted once beside the workspace; whatever was on screen stays there behind it. */
export function AnnualReviewDialog() {
  const [open, setOpen] = useAtom(annualReviewOpenAtom);
  const origin = useAtomValue(annualReviewOriginAtom);
  const close = () => setOpen(false);

  /* Going back in the browser changes the page underneath, so it must not stay on top. */
  useEffect(() => {
    if (!open) return undefined;
    const onPopState = () => setOpen(false);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [open, setOpen]);

  return (
    <AnnualReviewSheet open={open} origin={origin} onClose={close}>
      <Story onClose={close} />
    </AnnualReviewSheet>
  );
}

function Story({ onClose }: { readonly onClose: () => void }) {
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const dark = useResolvedTheme() === 'dark';
  const state = useSinceYouCame();
  const { run: runExport } = usePlaintextCopy(
    runtime,
    state.status === 'ready' ? state.story : null
  );
  if (state.status === 'ready') {
    return (
      <SinceYouCame
        story={state.story}
        quotes={state.quotes}
        tokens={state.tokens}
        identity={state.identity}
        dark={dark}
        noteOwner={state.owner}
        runExport={runExport}
      />
    );
  }
  if (state.status === 'loading') return <BlankPaper dark={dark} />;
  const startChat = () => {
    onClose();
    if (!workspaceSlug) return;
    void router.navigate({ to: '/$workspaceName/chat', params: { workspaceName: workspaceSlug } });
  };
  return <EmptyPaper dark={dark} onStart={startChat} />;
}

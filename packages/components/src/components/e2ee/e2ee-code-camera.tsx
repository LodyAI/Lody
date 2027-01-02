import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import type { useCodeCamera } from './use-code-camera';

const styles = stylex.create({
  frame: {
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    overflow: 'hidden',
    width: '100%',
    aspectRatio: '1',
    maxHeight: '50dvh',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  desktop: { aspectRatio: '16 / 9', maxHeight: '40dvh' },
  video: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' },
  target: {
    position: 'absolute',
    height: '70%',
    fill: 'none',
    stroke: 'white',
    strokeWidth: 2,
    strokeLinecap: 'round',
    filter: 'drop-shadow(0 1px 2px rgb(0 0 0 / 40%))',
  },
  // A computer's camera faces the person, who aims the other screen as in a mirror.
  mirrored: { transform: 'scaleX(-1)', objectFit: 'contain' },
  // Stays mounted: the camera comes back into it once the person turned it on.
  off: { display: 'none' },
});

/** What `useCodeCamera` sees. */
export function E2eeCodeCamera({
  camera: { video, state, blocked },
  testId,
}: {
  camera: ReturnType<typeof useCodeCamera>;
  testId?: string;
}) {
  const handheld = useIsHandheldScanner();
  return (
    <div
      data-testid={testId}
      {...stylex.props(styles.frame, !handheld && styles.desktop, blocked && styles.off)}
    >
      {state !== 'scanning' && <Spinner />}
      <video
        ref={video}
        muted
        playsInline
        {...stylex.props(styles.video, !handheld && styles.mirrored)}
      />
      {state === 'scanning' && (
        <svg viewBox="0 0 128 128" aria-hidden="true" {...stylex.props(styles.target)}>
          <path d="M22 2H10a8 8 0 0 0-8 8v12 M106 2h12a8 8 0 0 1 8 8v12 M2 106v12a8 8 0 0 0 8 8h12 M126 106v12a8 8 0 0 1-8 8h-12" />
        </svg>
      )}
    </div>
  );
}

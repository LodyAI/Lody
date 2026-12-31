import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius } from '@lody/ui/tokens/scales.stylex';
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
  video: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' },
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
  return (
    <div data-testid={testId} {...stylex.props(styles.frame, blocked && styles.off)}>
      {state !== 'scanning' && <Spinner />}
      <video ref={video} muted playsInline {...stylex.props(styles.video)} />
    </div>
  );
}

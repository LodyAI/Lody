import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useMediaSource } from '../shared/use-media-source';
import { BinaryFileNotice } from './session-file-error-state';
import type { SessionFileErrorActions } from '@/lib/session-file-actions';
import { VideoPlayer } from '../shared/video-player';

interface SessionFileMediaPreviewProps {
  readonly path: string;
  readonly mimeType: string;
  readonly source: Uint8Array | string;
  readonly active?: boolean;
  readonly fileActions?: SessionFileErrorActions;
}

/** Only consumes provider-authorized sources; never resolves host file paths. */
export function SessionFileMediaPreview({
  path,
  mimeType,
  source,
  active = true,
  fileActions,
}: SessionFileMediaPreviewProps) {
  const [blob, setBlob] = useState<{ bytes: Uint8Array; mimeType: string; url: string }>();
  useEffect(() => {
    if (!active || typeof source === 'string') return;
    // Preserve subarray boundaries without copying a full recording first.
    const part =
      source.buffer instanceof ArrayBuffer
        ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
        : Uint8Array.from(source);
    const url = URL.createObjectURL(new Blob([part], { type: mimeType }));
    setBlob({ bytes: source, mimeType, url });
    return () => {
      setBlob(undefined);
      URL.revokeObjectURL(url);
    };
  }, [active, source, mimeType]);

  // Never play the previous blob while its replacement effect is pending.
  if (!active) return null;
  const src =
    typeof source === 'string'
      ? source
      : blob?.bytes === source && blob.mimeType === mimeType
        ? blob.url
        : undefined;
  if (!src) return null;
  if (mimeType.startsWith('audio/')) {
    return <AudioPreview key={src} path={path} src={src} fileActions={fileActions} />;
  }
  return <VideoPlayer key={src} src={src} fileActions={fileActions} />;
}

const styles = stylex.create({
  frame: {
    display: 'grid',
    alignItems: 'center',
    justifyItems: 'center',
    height: '100%',
    minHeight: '8rem',
  },
  audio: { width: '90%', maxWidth: '32rem' },
});

function AudioPreview({
  src,
  path,
  fileActions,
}: Pick<SessionFileMediaPreviewProps, 'path' | 'fileActions'> & { src: string }) {
  const [failed, setFailed] = useState(false);
  const ref = useMediaSource<HTMLAudioElement>(failed ? null : src);
  if (failed) return <BinaryFileNotice fileActions={fileActions} />;
  return (
    <div {...stylex.props(styles.frame)}>
      <audio
        {...stylex.props(styles.audio)}
        ref={ref}
        aria-label={path}
        controls
        preload="metadata"
        onError={() => setFailed(true)}
      />
    </div>
  );
}

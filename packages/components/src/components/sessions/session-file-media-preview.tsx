import { useEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { control, corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useResolvedTheme } from '@/theme-provider';
import { useMediaSource } from '../shared/use-media-source';
import { BinaryFileNotice } from './session-file-error-state';
import type { SessionFileErrorActions } from '@/lib/session-file-actions';
import type { DocumentSelection } from '@/lib/document-selection';
import { VideoPlayer } from '../shared/video-player';

interface SessionFileMediaPreviewProps {
  readonly path: string;
  readonly mimeType: string;
  readonly source: Uint8Array | string;
  readonly active?: boolean;
  readonly fileActions?: SessionFileErrorActions;
  readonly onAddSelectionToChat?: (selection: DocumentSelection) => boolean;
}

/** Only consumes provider-authorized sources; never resolves host file paths. */
export function SessionFileMediaPreview({
  path,
  mimeType,
  source,
  active = true,
  fileActions,
  onAddSelectionToChat,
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
  return (
    <VideoPlayer
      key={src}
      src={src}
      path={path}
      fileActions={fileActions}
      onAddSelectionToChat={onAddSelectionToChat}
    />
  );
}

const styles = stylex.create({
  frame: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    minHeight: 0,
    overflow: 'auto',
    padding: space[4],
    boxSizing: 'border-box',
    backgroundColor: colors.secondaryBackground,
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    width: '100%',
    maxWidth: '28rem',
    marginBlock: 'auto',
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  iconBox: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: control.small,
    height: control.small,
    flexShrink: 0,
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  fileName: {
    minWidth: 0,
    flex: '1 1 auto',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: text.bodyLeading,
  },
  audio: {
    display: 'block',
    width: '100%',
  },
  // Native audio controls read the OS scheme unless pinned to the active app theme.
  lightScheme: { colorScheme: 'light' },
  darkScheme: { colorScheme: 'dark' },
});

function AudioPreview({
  src,
  path,
  fileActions,
}: Pick<SessionFileMediaPreviewProps, 'path' | 'fileActions'> & { src: string }) {
  const resolvedTheme = useResolvedTheme();
  const [failed, setFailed] = useState(false);
  const ref = useMediaSource<HTMLAudioElement>(failed ? null : src);
  if (failed) return <BinaryFileNotice fileActions={fileActions} />;
  const fileName = path.split(/[\\/]/).pop() || path;
  return (
    <div {...stylex.props(styles.frame)}>
      <div {...stylex.props(styles.card)}>
        <div {...stylex.props(styles.header)}>
          <span {...stylex.props(styles.iconBox)} aria-hidden="true">
            <Volume2 size={16} aria-hidden="true" />
          </span>
          <span {...stylex.props(styles.fileName)} title={fileName}>
            {fileName}
          </span>
        </div>
        <audio
          {...stylex.props(
            styles.audio,
            resolvedTheme === 'dark' ? styles.darkScheme : styles.lightScheme
          )}
          ref={ref}
          aria-label={path}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
        />
      </div>
    </div>
  );
}

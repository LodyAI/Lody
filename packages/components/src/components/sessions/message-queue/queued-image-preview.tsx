import { cn } from '@lody/views/lib/cn';
import { runtimeAtom } from '@/atoms/runtime';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Image as ImageIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SessionId, SessionInputBlock, WorkspaceId } from '@lody/shared';
import { Tooltip } from '@lody/ui/tooltip';
import { currentWorkspaceIdAtom } from '@/atoms';
import { authTokenAtom } from '@/atoms/runtime';
import { getSessionImageBlobUrl } from '@/lib/session-image-cache';
import {
  ZoomableImageViewer,
  useImageExportContextMenu,
} from '@/components/shared/zoomable-image-viewer';
import * as stylex from '@stylexjs/stylex';
import { themeColors } from '../../../style/theme-colors.stylex';

const pulse = stylex.keyframes({ '50%': { opacity: 0.5 } });
const styles = stylex.create({
  trigger: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: '0.25rem',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.4)',
    backgroundColor: 'hsl(var(--background) / 0.6)',
    cursor: { default: 'zoom-in', ':disabled': 'default' },
    boxShadow: { default: null, ':focus-visible': 'none' },
    outline: {
      default: null,
      ':focus-visible': '2px solid transparent',
      '@media (forced-colors: active)': { ':focus-visible': 'auto' },
    },
    outlineOffset: { default: null, ':focus-visible': 2 },
  },
  thumbnail: { width: '100%', height: '100%', objectFit: 'cover' },
  failure: { color: themeColors.mutedForeground },
  loading: {
    width: '100%',
    height: '100%',
    backgroundColor: 'hsl(var(--muted) / 0.7)',
    animationName: pulse,
    animationDuration: '2s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'cubic-bezier(0.4, 0, 0.6, 1)',
  },
});

export type QueuedImageBlock = Extract<SessionInputBlock, { type: 'image' }>;

export function QueuedImagePreview({
  sessionId,
  image,
  size = 20,
  className,
}: {
  sessionId: SessionId;
  image: QueuedImageBlock;
  size?: number;
  className?: string;
}) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const authToken = useAtomValue(authTokenAtom);
  const runtime = useAtomValue(runtimeAtom);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [originalUrl, setOriginalUrl] = useState<string | undefined>(undefined);
  const label = image.fileName || t('sessions.uploadedImage', 'Uploaded image');

  useEffect(() => {
    setOriginalUrl(undefined);
    setPreviewOpen(false);
  }, [
    image.imageId,
    image.localImageId,
    image.storageSessionId,
    sessionId,
    workspaceId,
    retryNonce,
  ]);

  // The full-size image loads only once the preview opens (the row itself
  // needs just the thumbnail); the viewer shows its loading state until then.
  useEffect(() => {
    if (
      !previewOpen ||
      originalUrl ||
      !workspaceId ||
      (!authToken && image.transport !== 'local' && !image.localImageId)
    )
      return undefined;
    let active = true;
    void getSessionImageBlobUrl({
      ...image,
      workspaceId,
      sessionId: image.storageSessionId ?? sessionId,
      encryption: image.encryption,
      attachmentToken: runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
      imageId: image.imageId,
      transport: image.transport,
      machineId: image.machineId,
      token: authToken ?? '',
      variant: 'original',
    })
      .then((url) => {
        if (active) setOriginalUrl(url);
      })
      .catch(() => {
        // Keep the thumbnail as the preview rather than an endless spinner.
        if (active && thumbnailUrl) setOriginalUrl(thumbnailUrl);
      });
    return () => {
      active = false;
    };
  }, [
    authToken,
    runtime,
    image.localImageId,
    image.mimeType,
    image.sizeBytes,
    image.transport,
    image.machineId,
    image.storageSessionId,
    image.encryption,
    image.imageId,
    originalUrl,
    previewOpen,
    sessionId,
    thumbnailUrl,
    workspaceId,
  ]);

  const previewImages = useMemo(
    () => [{ key: image.imageId, src: originalUrl, fileName: image.fileName }],
    [image.fileName, image.imageId, originalUrl]
  );

  const resolveOriginalSrc = useCallback(async () => {
    if (!workspaceId || (!authToken && image.transport !== 'local' && !image.localImageId)) {
      throw new Error(t('sessions.imageLoadUnavailable', 'Unable to load image'));
    }
    return await getSessionImageBlobUrl({
      ...image,
      workspaceId,
      sessionId: image.storageSessionId ?? sessionId,
      encryption: image.encryption,
      attachmentToken: runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
      imageId: image.imageId,
      transport: image.transport,
      machineId: image.machineId,
      token: authToken ?? '',
      variant: 'original',
    });
  }, [authToken, image, runtime, sessionId, t, workspaceId]);

  const handleContextMenu = useImageExportContextMenu({
    resolveSrc: resolveOriginalSrc,
    fileName: image.fileName,
    disabled: loadFailed || !thumbnailUrl,
  });

  useEffect(() => {
    let active = true;
    setThumbnailUrl(null);
    setLoadFailed(false);

    if (!workspaceId || (!authToken && image.transport !== 'local' && !image.localImageId)) {
      setLoadFailed(true);
      return () => {
        active = false;
      };
    }

    void getSessionImageBlobUrl({
      ...image,
      workspaceId,
      sessionId: image.storageSessionId ?? sessionId,
      encryption: image.encryption,
      attachmentToken: runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
      imageId: image.imageId,
      transport: image.transport,
      machineId: image.machineId,
      token: authToken ?? '',
      variant: 'thumbnail',
      thumbnailWidth: size * 2,
      thumbnailHeight: size * 2,
      thumbnailFit: 'cover',
      thumbnailQuality: 80,
    })
      .then((url) => {
        if (active) {
          setThumbnailUrl(url);
        }
      })
      .catch(() => {
        if (active) {
          setLoadFailed(true);
        }
      });

    return () => {
      active = false;
    };
  }, [
    authToken,
    runtime,
    image.localImageId,
    image.mimeType,
    image.sizeBytes,
    image.transport,
    image.machineId,
    image.storageSessionId,
    image.encryption,
    image.imageId,
    sessionId,
    workspaceId,
    size,
    retryNonce,
  ]);

  return (
    <>
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={300}
          render={
            <button
              type="button"
              onClick={(event) => {
                // The row is draggable and editable; opening the preview or retrying
                // a failed load is all this click should do.
                event.stopPropagation();
                if (loadFailed) {
                  setRetryNonce((nonce) => nonce + 1);
                  return;
                }
                setPreviewOpen(true);
              }}
              onPointerDown={(event) => event.stopPropagation()}
              onContextMenu={handleContextMenu}
              className={cn(stylex.props(styles.trigger).className, className)}
              style={{ width: size, height: size, cursor: loadFailed ? 'pointer' : undefined }}
              aria-label={
                loadFailed
                  ? t('common.retry', 'Retry')
                  : t('sessions.messageQueue.previewImage', 'Preview {{name}}', {
                      name: label,
                    })
              }
            >
              {thumbnailUrl ? (
                <img src={thumbnailUrl} alt={label} {...stylex.props(styles.thumbnail)} />
              ) : loadFailed ? (
                <ImageIcon
                  {...stylex.props(styles.failure)}
                  style={{ width: size * 0.5, height: size * 0.5 }}
                />
              ) : (
                <div {...stylex.props(styles.loading)} />
              )}
            </button>
          }
        />
        <Tooltip.Content side="top">
          {loadFailed ? t('common.retry', 'Retry') : label}
        </Tooltip.Content>
      </Tooltip.Root>
      <ZoomableImageViewer
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        images={previewImages}
        index={0}
      />
    </>
  );
}

import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { ImageIcon, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MachineId, TodayImageRef } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import {
  isTodayImageElsewhere,
  peekTodayImage,
  resolveTodayImage,
  todayThumbHashDataUrl,
  type TodayImageEnvironment,
} from './today-image-assets';

/**
 * The images a "Convert to task" prompt carries, shown above it
 * (.agents/docs/today-rich-nodes.md §4): a thumbnail strip and a count. The
 * agent fetches them by their node links, so nothing is uploaded again. Images
 * the chosen machine cannot read (kept only in another machine's local store)
 * are named, with a switch to that machine.
 */

/** Thumbnails shown before the rest is summed up as "+N". */
const SHOWN = 8;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    marginTop: space[2],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  strip: { display: 'flex', alignItems: 'center', gap: space[1], flexWrap: 'wrap' },
  thumb: {
    width: 40,
    height: 40,
    flexShrink: 0,
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    objectFit: 'cover',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
    overflow: 'hidden',
  },
  thumbUnreadable: { borderColor: colors.warning },
  more: { paddingInline: space[1], color: colors.tertiaryLabel },
  warning: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
    color: colors.label,
  },
  warningIcon: { color: colors.warning, flexShrink: 0 },
});

export type TodayConvertImagesProps = {
  images: readonly TodayImageRef[];
  env: TodayImageEnvironment | null;
  /** The machine the task would run on; null while the landing has not chosen one. */
  machineId: MachineId | null;
  /** Switch the task to another machine (the landing's own machine switch). */
  onUseMachine: ((machineId: MachineId) => void) | null;
};

/** The machine other than `machineId` that alone holds some images, if any. */
export function todayConvertUnreadableMachine(
  images: readonly TodayImageRef[],
  machineId: MachineId | null
): { machineId: MachineId; count: number } | null {
  if (!machineId) return null;
  const byMachine = new Map<string, number>();
  for (const image of images) {
    if (image.transport !== 'local' || !image.machineId || image.machineId === machineId) continue;
    byMachine.set(image.machineId, (byMachine.get(image.machineId) ?? 0) + 1);
  }
  const [first] = byMachine;
  return first ? { machineId: first[0] as MachineId, count: first[1] } : null;
}

function Thumbnail(props: {
  image: TodayImageRef;
  env: TodayImageEnvironment | null;
  unreadable: boolean;
}) {
  const { image, env, unreadable } = props;
  const viewable = env !== null && !isTodayImageElsewhere(env, image);
  const [url, setUrl] = useState<string | null>(() =>
    viewable ? peekTodayImage(env, image) : null
  );
  useEffect(() => {
    if (!viewable || url) return undefined;
    let live = true;
    resolveTodayImage(env, image).then(
      (next) => {
        if (live) setUrl(next);
      },
      () => {}
    );
    return () => {
      live = false;
    };
  }, [env, image, url, viewable]);
  const placeholder = todayThumbHashDataUrl(image.thumbhash);
  const box = stylex.props(styles.thumb, unreadable && styles.thumbUnreadable);
  if (url) {
    return <img src={url} alt={image.alt ?? ''} data-today-convert-thumb {...box} />;
  }
  return (
    <span
      data-today-convert-thumb
      {...box}
      style={{ ...box.style, ...(placeholder ? { backgroundImage: `url(${placeholder})` } : {}) }}
    >
      {placeholder ? null : <ImageIcon size={16} />}
    </span>
  );
}

export function TodayConvertImages(props: TodayConvertImagesProps) {
  const { images, env, machineId, onUseMachine } = props;
  const { t } = useTranslation();
  const unreadable = todayConvertUnreadableMachine(images, machineId);
  const holder = useAtomValue(getMachineMetaByIdAtomFamily(unreadable?.machineId));
  if (images.length === 0) return null;
  const holderName = holder?.name || t('today.image.anotherMachine', 'another machine');
  return (
    <div {...stylex.props(styles.root)} data-today-convert-images>
      <div {...stylex.props(styles.strip)}>
        {images.slice(0, SHOWN).map((image, index) => (
          <Thumbnail
            key={`${image.assetId}:${index}`}
            image={image}
            env={env}
            unreadable={
              unreadable !== null &&
              image.transport === 'local' &&
              image.machineId === unreadable.machineId
            }
          />
        ))}
        {images.length > SHOWN ? (
          <span {...stylex.props(styles.more)}>+{images.length - SHOWN}</span>
        ) : null}
      </div>
      <span data-today-convert-images-count>
        {t('today.convertImages', '{{count}} images go to the agent with the task (no re-upload)', {
          count: images.length,
        })}
      </span>
      {unreadable ? (
        <div {...stylex.props(styles.warning)} role="alert" data-today-convert-images-warning>
          <TriangleAlert size={14} {...stylex.props(styles.warningIcon)} />
          <span>
            {t(
              'today.convertImagesElsewhere',
              '{{count}} images are stored only on {{machine}}; the selected machine cannot read them.',
              { count: unreadable.count, machine: holderName }
            )}
          </span>
          {onUseMachine ? (
            <Button
              size="small"
              variant="secondary"
              onClick={() => onUseMachine(unreadable.machineId)}
            >
              {t('today.convertUseMachine', 'Use {{machine}}', { machine: holderName })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

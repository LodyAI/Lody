import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';
import type { TodayCopyStatus, TodayEditorController } from './editor/today-editor-controller';

/** One toast follows a block copy with images, updated in place. */
const TOAST_ID = 'today-copy';

/** Show how a block copy with images went (.agents/docs/today-rich-nodes.md §5). */
export function reportTodayCopy(
  status: TodayCopyStatus,
  t: TFunction,
  controller: Pick<TodayEditorController, 'cancelCopyUpgrade'>
): void {
  switch (status.kind) {
    case 'preparing':
      toast.info(
        t('today.copy.preparing', 'Text copied. Adding {{count}} images…', {
          count: status.images,
        }),
        {
          id: TOAST_ID,
          duration: 0,
          action: {
            label: t('today.copy.skipImages', 'Skip images'),
            onClick: () => controller.cancelCopyUpgrade('skipped'),
          },
        }
      );
      return;
    case 'copied':
      if (status.linked > 0) {
        toast.info(
          t('today.copy.linked', 'Copied; {{count}} images as links', { count: status.linked }),
          { id: TOAST_ID }
        );
      } else {
        toast.success(t('today.copy.withImages', 'Copied with images'), { id: TOAST_ID });
      }
      return;
    case 'skipped':
      toast.info(t('today.copy.skipped', 'Copied (images as links)'), { id: TOAST_ID });
      return;
    case 'aborted':
      toast.warning(
        t('today.copy.aborted', 'Images were not added. Copy again to include them'),
        { id: TOAST_ID }
      );
      return;
    case 'superseded':
      toast.dismiss(TOAST_ID);
  }
}

import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { CircleAlert, Clock, Pencil, Trash2, X } from 'lucide-react';
import { Menu } from '@lody/ui/menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { toIntlLocale } from '@/lib/intl-locale';
import { formatUpcoming } from '../../schedules/schedule-format';
import { queuePreviewStyle, queueSurface } from './surface';
import { IconAction, MoreTrigger } from './message-queue-row';

const styles = stylex.create({ content: { minWidth: 0, flex: '1 1 0%', overflow: 'hidden' } });

export type ScheduledQueueItem = {
  scheduleId: string;
  /** The message's own text; its schedule title is not shown in the queue. */
  content: string;
  at: number;
  timeZone: string;
  state: 'pending' | 'failed';
};

/**
 * A reservation is not an executable queue item: no index, drag, steer or
 * reorder. Otherwise it is laid out like a queued row: its send time leads the
 * text inline (and opens the time editor), and actions end the row, folded into
 * More on phones and in a narrow sheet.
 */
export function ScheduledQueueRow({
  item,
  roomy,
  compact,
  touch,
  onOpen,
  onEditTime,
  onCancel,
}: {
  item: ScheduledQueueItem;
  roomy?: boolean | 'airy';
  compact?: boolean;
  touch?: boolean;
  onOpen?: (item: ScheduledQueueItem) => void;
  onEditTime?: (item: ScheduledQueueItem) => void;
  onCancel?: (item: ScheduledQueueItem) => void;
}) {
  const { t, i18n } = useTranslation();
  const mobile = useIsMobile();
  const failed = item.state === 'failed';
  // i18next may report `zh_CN`, which Intl rejects; normalize before any locale call.
  const locale = toIntlLocale(i18n.language);
  const upcoming = formatUpcoming(item.at, item.timeZone, Date.now(), locale);
  // It opens the line, so a relative label ("tomorrow 9:00 AM") starts capitalized.
  const time = upcoming.charAt(0).toLocaleUpperCase(locale) + upcoming.slice(1);
  const editTime = onEditTime ?? onOpen;
  const timeLabel = [
    time,
    failed ? t('sessions.messageQueue.scheduledFailed', 'Not sent') : null,
    t('sessions.messageQueue.editScheduledTime', 'Edit scheduled time'),
  ]
    .filter(Boolean)
    .join(' · ');
  const useTouchMenu = Boolean(touch) || (mobile && Boolean(roomy));
  const menu = useTouchMenu || Boolean(compact);
  const fine = !useTouchMenu && !roomy;
  const hasActions = !!onOpen || !!onCancel || (menu && !!onEditTime);

  return (
    <div
      data-queue-row=""
      data-scheduled-row=""
      title={item.content}
      {...stylex.props(
        stylex.defaultMarker(),
        queueSurface.row,
        roomy && queueSurface.roomyRow,
        touch && queueSurface.touchRow
      )}
    >
      {touch ? null : (
        <span {...stylex.props(roomy && queueSurface.leading)}>
          <span aria-hidden="true" {...stylex.props(queueSurface.gutter)} />
        </span>
      )}
      <div
        {...stylex.props(
          styles.content,
          queueSurface.text,
          roomy && queueSurface.roomyBody,
          touch && queueSurface.touchBody
        )}
        style={{
          ...queuePreviewStyle(!!(roomy || compact || touch)),
        }}
      >
        <button
          type="button"
          aria-label={timeLabel}
          onClick={() => editTime?.(item)}
          {...stylex.props(queueSurface.time, failed && queueSurface.failed)}
        >
          {failed ? <CircleAlert size={12} strokeWidth={2} aria-hidden="true" /> : null}
          {time}
        </button>{' '}
        {item.content}
      </div>
      {hasActions ? (
        <div
          {...stylex.props(
            queueSurface.actions,
            roomy && queueSurface.roomyActions,
            touch && queueSurface.touchActions,
            !menu && queueSurface.revealAction
          )}
        >
          {menu ? (
            <Menu.Root>
              <Menu.Trigger render={<MoreTrigger fine={fine} />} />
              <Menu.Content align="end" width="compact">
                {onEditTime ? (
                  <Menu.Item icon={Clock} onClick={() => onEditTime(item)}>
                    {t('sessions.messageQueue.editScheduledTime', 'Edit scheduled time')}
                  </Menu.Item>
                ) : null}
                {onOpen ? (
                  <Menu.Item icon={Pencil} onClick={() => onOpen(item)}>
                    {t('common.edit', 'Edit')}
                  </Menu.Item>
                ) : null}
                {onCancel ? (
                  <Menu.Item icon={Trash2} tone="destructive" onClick={() => onCancel(item)}>
                    {t('scheduledMessage.cancel')}
                  </Menu.Item>
                ) : null}
              </Menu.Content>
            </Menu.Root>
          ) : (
            <>
              {onOpen ? (
                <IconAction
                  roomy={roomy}
                  icon={Pencil}
                  label={t('common.edit', 'Edit')}
                  onClick={() => onOpen(item)}
                />
              ) : null}
              {onCancel ? (
                <IconAction
                  roomy={roomy}
                  icon={X}
                  label={t('scheduledMessage.cancel')}
                  destructive
                  onClick={() => onCancel(item)}
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

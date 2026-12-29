import type { HTMLAttributes } from 'react';
import {
  ConversationColumnView,
  ConversationStreamView,
  type ConversationMessage,
} from '@lody/views/conversation';
import { SITE_LOCALE_META } from '@site/src/site-pages/shared';
import { SiteViewsPreviewScope } from '../views-preview-scope';
import type {
  ReplicaChatUser,
  ReplicaLocale,
  ReplicaMessage,
  ReplicaVisualAnnotation,
} from './types';

type Variant = 'desktop' | 'mobile';

export function ConversationColumn({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <ConversationColumnView className={className} {...props} />;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const calendarDay = (date: Date) =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;

function formatConversationTimestamp(timestamp: string, locale: ReplicaLocale): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const intl = SITE_LOCALE_META[locale].bcp47;
  const now = new Date();
  const time = new Intl.DateTimeFormat(intl, { hour: '2-digit', minute: '2-digit' }).format(date);
  const daysAgo = calendarDay(now) - calendarDay(date);
  if (daysAgo === 0) return time;
  const withTime = (options: Intl.DateTimeFormatOptions) =>
    `${new Intl.DateTimeFormat(intl, options).format(date)} ${time}`;
  if (daysAgo > 0 && daysAgo < 7) return withTime({ weekday: 'long' });
  const lastDay = new Date(now.getFullYear() - 1, now.getMonth() + 1, 0).getDate();
  const cutoff =
    Date.UTC(now.getFullYear() - 1, now.getMonth(), Math.min(now.getDate(), lastDay)) / DAY_MS;
  if (calendarDay(date) <= cutoff) {
    return withTime({ year: 'numeric', month: 'numeric', day: 'numeric' });
  }
  return withTime({ month: 'numeric', day: 'numeric' });
}

function toAnnotationView(annotation: ReplicaVisualAnnotation) {
  return {
    body: annotation.body,
    anchor: {
      page: {
        pathname: annotation.pagePath ?? '/',
        url: annotation.pagePath ?? '/',
      },
      target: {
        tag: annotation.tag,
        selector: annotation.selector,
        text: annotation.targetText,
      },
    },
  };
}

function toConversationMessages(
  messages: readonly ReplicaMessage[],
  locale: ReplicaLocale
): ConversationMessage[] {
  return messages.map((message) => {
    if (message.role === 'user') {
      return {
        id: message.id,
        role: 'user',
        timestampLabel: formatConversationTimestamp(message.timestamp, locale),
        text: message.text,
        annotation: message.annotation ? toAnnotationView(message.annotation) : undefined,
        delivered: true,
      };
    }
    return {
      id: message.id,
      role: 'assistant',
      items: message.items,
      finished: message.finished,
      modelLabel: message.modelLabel,
    };
  });
}

/** Landing chat stream powered directly by `@lody/views/conversation`. */
export function ReplicaChatStream({
  messages,
  user,
  variant,
  locale,
  className,
}: {
  messages: readonly ReplicaMessage[];
  user: ReplicaChatUser;
  variant: Variant;
  locale: ReplicaLocale;
  className?: string;
}) {
  return (
    <SiteViewsPreviewScope locale={locale} className="h-full">
      <ConversationStreamView
        messages={toConversationMessages(messages, locale)}
        user={user}
        variant={variant}
        pinToBottom
        className={className}
      />
    </SiteViewsPreviewScope>
  );
}

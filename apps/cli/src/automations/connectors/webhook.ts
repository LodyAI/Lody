import type { NormalizedTriggerEvent, WebhookTriggerConfig } from '@lody/shared';
import type { ConnectorPluginRuntime } from './types';

export interface WebhookConnectorCursor {
  seededAt: number;
  seenKeys: string[];
}

const MAX_SEEN_KEYS = 240;

function matchesEventFilter(
  eventKind: string,
  eventFilter: readonly string[] | undefined
): boolean {
  if (!eventFilter || eventFilter.length === 0) return true;
  const normalizedKind = eventKind.trim().toLowerCase();
  return eventFilter.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.endsWith('*')) {
      return normalizedKind.startsWith(pattern.slice(0, -1));
    }
    return normalizedKind === pattern;
  });
}

export const webhookConnectorPlugin: ConnectorPluginRuntime<
  WebhookTriggerConfig,
  WebhookConnectorCursor
> = {
  pluginId: 'webhook',
  deliveryMode: 'push',

  async checkAuth() {
    return { status: 'builtin' };
  },

  seedCursor(_config, now) {
    return {
      seededAt: now,
      seenKeys: [],
    };
  },

  filterPushEvents(config, events, prevCursor, now) {
    const cursor: WebhookConnectorCursor = prevCursor
      ? {
          seededAt: prevCursor.seededAt || now,
          seenKeys: [...(prevCursor.seenKeys ?? [])],
        }
      : this.seedCursor(config, now);

    const seen = new Set(cursor.seenKeys);
    const accepted: NormalizedTriggerEvent[] = [];

    for (const ev of events) {
      if (!matchesEventFilter(ev.eventKind, config.eventFilter)) continue;
      if (seen.has(ev.dedupKey)) continue;
      seen.add(ev.dedupKey);
      cursor.seenKeys.push(ev.dedupKey);
      accepted.push(ev);
    }

    if (cursor.seenKeys.length > MAX_SEEN_KEYS) {
      cursor.seenKeys = cursor.seenKeys.slice(-MAX_SEEN_KEYS);
    }

    accepted.sort((a, b) => a.occurredAt - b.occurredAt);
    return { events: accepted, nextCursor: cursor };
  },
};

import { useCallback, useState } from 'react';
import type { SessionAutoDelivery, SessionId } from '@lody/shared';
import type { AutoDeliverOptions } from '@lody/shared/automations';

/** A choice the user made while `status` still described the previous one. */
type Intent = { sessionId: SessionId; enabled: boolean; statusUpdatedAt: number | null };

/** What stands in for the status line until the Host publishes the first real one. */
const STARTING_STATUS: SessionAutoDelivery = { state: 'pr', updatedAt: 0 };

/**
 * The Auto delivery status line follows the user's choice at once. The Host publishes
 * `SessionMeta.autoDelivery` only after it accepted the setting, over a separate sync
 * channel, so until that status changes this shows "starting" after turning delivery on
 * and nothing after turning it off. A rejected change restores the published status.
 */
export function useAutoDeliveryDisplay({
  sessionId,
  status,
  enabled,
  setAutoDeliver,
}: {
  sessionId: SessionId;
  status: SessionAutoDelivery | null;
  enabled: boolean;
  setAutoDeliver: (setting: AutoDeliverOptions | false) => Promise<boolean>;
}) {
  const [intent, setIntent] = useState<Intent | null>(null);
  const statusUpdatedAt = status?.updatedAt ?? null;
  const change = useCallback(
    (setting: AutoDeliverOptions | false) => {
      const next = setting !== false;
      const saved = setAutoDeliver(setting);
      // Retuning an active delivery keeps its published status.
      if (next && enabled) return;
      const chosen: Intent = { sessionId, enabled: next, statusUpdatedAt };
      setIntent(chosen);
      void saved.then((ok) => {
        if (!ok) setIntent((current) => (current === chosen ? null : current));
      });
    },
    [enabled, sessionId, setAutoDeliver, statusUpdatedAt]
  );
  const unpublished =
    intent !== null &&
    intent.sessionId === sessionId &&
    intent.statusUpdatedAt === statusUpdatedAt &&
    intent.enabled === enabled;
  const starting = unpublished && intent.enabled;
  return {
    status: starting ? STARTING_STATUS : unpublished ? null : status,
    starting,
    setAutoDeliver: change,
  };
}

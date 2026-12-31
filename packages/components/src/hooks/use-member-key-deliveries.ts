import { useEffect, useState } from 'react';
import type { E2eeMemberKeyDelivery, E2eeWorkspaceRuntime } from '@lody/platform';
import { KEY_SENDING_POLL_MS } from '@/lib/follow-member-key-delivery';

const IDLE_MS = 10_000;

/** Members this device let in whose workspace key has not arrived yet, or did not go out. */
export function useMemberKeyDeliveries({
  runtime,
  workspaceId,
}: {
  runtime: Partial<Pick<E2eeWorkspaceRuntime, 'memberKeyDeliveries'>>;
  workspaceId: string;
}) {
  const [items, setItems] = useState<E2eeMemberKeyDelivery[]>([]);
  const sending = items.some((item) => item.state === 'pending' || item.state === 'delivering');
  useEffect(() => {
    if (!runtime.memberKeyDeliveries) return undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delay = sending ? KEY_SENDING_POLL_MS : IDLE_MS;
    const read = async () => {
      try {
        const next = await runtime.memberKeyDeliveries!(workspaceId);
        if (!disposed) setItems(next.items);
      } catch {
        // The next read answers; what is known stays.
      }
      if (!disposed) timer = setTimeout(() => void read(), delay);
    };
    if (sending) timer = setTimeout(() => void read(), delay);
    else void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [runtime, workspaceId, sending]);
  return {
    deliveries: items.filter((item) => item.state !== 'delivered'),
    /** Shows one member's state at once, before the next read. */
    setDelivery: (next: E2eeMemberKeyDelivery) =>
      setItems((previous) => [
        ...previous.filter((item) => item.requestId !== next.requestId),
        next,
      ]),
  };
}

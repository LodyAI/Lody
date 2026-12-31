import { useEffect } from 'react'
import { observeWindowBadge, type BadgeWatchClient } from './notifications'

/** Local-only hook that observes the Rust badge tail row and clears on disconnect/unmount. */
export function useWindowBadge(client: BadgeWatchClient | null, workspaceId: string | null): void {
  useEffect(() => {
    if (!client || !workspaceId) return
    return observeWindowBadge(client, workspaceId)
  }, [client, workspaceId])
}

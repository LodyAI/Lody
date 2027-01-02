type Listener = (accountId?: string | null) => void;

const listeners = new Set<Listener>();

/** Notify mounted `useWorkspaceRecoveryReady` observers that recovery vault state changed. */
export function notifyWorkspaceRecoveryChanged(accountId?: string | null) {
  for (const listener of listeners) listener(accountId);
}

export function onWorkspaceRecoveryChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

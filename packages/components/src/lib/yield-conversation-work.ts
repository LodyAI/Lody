/** Give input and painting a turn during explicit full-prose operations. */
export function yieldConversationWork(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0));
}

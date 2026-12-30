export { GlobalInboxIsland, GlobalInboxIslandView } from './global-inbox-island';
export { InboxProvider, useInbox, useRegisterInboxSource } from './inbox-context';
export {
  INBOX_PEEK_DURATION_MS,
  filterInboxItems,
  resolveInboxItems,
  summarizeInboxItems,
} from './model';

export { WorkspaceInboxProvider } from './workspace-inbox-host';
export type { InboxItem } from './types';

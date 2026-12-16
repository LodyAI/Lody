import type { ReactNode } from 'react';

/**
 * Extensible category identifier for Inbox items.
 * Core built-in sources use 'bot' | 'collab' | 'session' | 'today', while
 * future plugins/domains can contribute custom string categories without
 * changing the Inbox core.
 */
export type InboxCategory = 'bot' | 'collab' | 'session' | 'today' | (string & {});

/**
 * Two-tier attention model:
 * - 'action': requires user decision, approval, or unblocking. Counts toward
 *   the Dynamic Island primary alert badge and triggers a temporary Peek pop-in
 *   when newly arriving.
 * - 'notice': informational updates or daily todos (completed unread sessions,
 *   open Today items). Shown inside the expanded Inbox list without interrupting
 *   via Peek pop-ins.
 */
export type InboxUrgency = 'action' | 'notice';

export type InboxIconKind =
  | 'sparkles'
  | 'shield'
  | 'hand'
  | 'alert'
  | 'message'
  | 'check_square'
  | 'bell'
  | 'inbox';

export type InboxTone = 'warning' | 'accent' | 'danger' | 'neutral' | 'success';

export type InboxVisual =
  | {
      readonly kind: 'avatar';
      readonly src: string;
      readonly cover?: boolean;
    }
  | {
      readonly kind: 'icon';
      readonly icon: InboxIconKind;
      readonly tone?: InboxTone;
    };

export interface InboxAction {
  readonly id: string;
  readonly label: string;
  readonly tone?: 'primary' | 'secondary' | 'ghost' | 'destructive';
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly onExecute: () => Promise<void> | void;
}

export interface InboxDetailRenderContext {
  readonly close: () => void;
  readonly backToList: () => void;
}

/**
 * Canonical source-agnostic Inbox item contract.
 * Every source adapter (Bot, Collab, Session, Today, or future plugins)
 * projects its own live domain state into InboxItems without coupling the
 * Inbox core to domain internals.
 */
export interface InboxItem {
  /** Stable unique identifier across sources. */
  readonly id: string;
  /** Source registration ID that emitted this item. */
  readonly sourceId: string;
  readonly category: InboxCategory;
  readonly urgency: InboxUrgency;
  /**
   * Optional cross-source deduplication key (e.g. `bot-decision:<botId>`).
   * Higher-priority or active-context sources can supersede coarser items
   * sharing the same key or listed in `replacesDedupeKeys`.
   */
  readonly dedupeKey?: string;
  /** Higher value wins when two items share the same `id` or `dedupeKey`. */
  readonly priority?: number;
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly timestamp: number;
  readonly visual: InboxVisual;
  /**
   * True when this item belongs to the currently active page/route context.
   * Actionable items in the current context float to the top of the Inbox.
   */
  readonly isCurrentContext?: boolean;
  /**
   * When true, newly arriving items do not trigger the floating Peek pop-in
   * (for example, when the user is already viewing the exact same session).
   */
  readonly suppressedFromPeek?: boolean;
  /** Optional label for the primary navigation action (e.g. "Jump to message"). */
  readonly openLabel?: string;
  readonly onOpen?: () => void;
  /** Inline quick actions rendered directly on the Inbox list row. */
  readonly actions?: readonly InboxAction[];
  /** Optional dismiss handler (source-owned dismissal or read acknowledgement). */
  readonly onDismiss?: () => Promise<void> | void;
  /**
   * Optional rich inline detail view rendered inside the expanded Dynamic Island
   * panel when the item is focused, enabling in-place resolution without leaving
   * the current page.
   */
  readonly renderDetail?: (ctx: InboxDetailRenderContext) => ReactNode;
  readonly detailTitle?: string;
  readonly detailEyebrow?: string;
}

export interface InboxSourceRegistration {
  readonly sourceId: string;
  readonly items: readonly InboxItem[];
  /**
   * When false, the source's data is still hydrating; its initial items will
   * establish a silent baseline once ready rather than firing Peek pop-ins.
   */
  readonly ready?: boolean;
  /**
   * Dedupe keys superseded by this source while mounted (for example, an active
   * Bot conversation's full-history decision cards superseding the coarser
   * metadata-level decision entry for that same Bot).
   */
  readonly replacesDedupeKeys?: readonly string[];
}

export type InboxFilter = 'all' | 'action' | InboxCategory;

export interface InboxSummary {
  readonly actionItems: readonly InboxItem[];
  readonly noticeItems: readonly InboxItem[];
  readonly actionCount: number;
  readonly noticeCount: number;
  readonly totalCount: number;
  readonly countsByCategory: Readonly<Record<string, number>>;
}

export interface InboxOpenOptions {
  readonly filter?: InboxFilter;
  readonly itemId?: string | null;
}

export interface InboxController extends InboxSummary {
  readonly items: readonly InboxItem[];
  readonly isOpen: boolean;
  readonly activeFilter: InboxFilter;
  readonly focusedItemId: string | null;
  readonly focusedItem: InboxItem | null;
  readonly peekItem: InboxItem | null;
  readonly open: (options?: InboxOpenOptions) => void;
  readonly close: () => void;
  readonly toggle: () => void;
  readonly setFilter: (filter: InboxFilter) => void;
  readonly focusItem: (itemId: string | null) => void;
  readonly dismissPeek: () => void;
  readonly setPeekHovered: (hovered: boolean) => void;
}

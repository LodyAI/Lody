import { anchorOfRow, deriveAnchor, resolveAnchor } from './anchor';
import { Geometry } from './geometry';
import {
  decideOriginShift,
  hasReaderEvidence,
  IDLE_INPUT,
  inputGesture,
  isTouchInput,
  recordInputBottom,
  shouldAbsorbPendingShift,
  stepPointerHeld,
  stepPointerScrollEnd,
  withInputGesture,
  type InputState,
  type MomentumStats,
  type ScrollGesture,
} from './input-state';
import {
  FIXED_ROW_KINDS,
  type CycleDiagnostic,
  type EngineRow,
  type EntryAnchorRequest,
  type Intent,
  type MovementClass,
  type ReadingAnchor,
  type SavedScrollState,
  type ScrollSnapshot,
  type StickyMode,
} from './types';

export type { InputState, MomentumStats } from './input-state';

/**
 * The conversation scroll engine's transaction logic, independent of React and
 * of the DOM. The adapter (`engine-conversation-scroller.tsx`) and the model
 * tests' simulator both drive it through {@link ScrollHost}.
 *
 * Design, invariants I1–I8 and the coverage lemma:
 * `.agents/notes/implemented/architecture/2026-09-27-conversation-scroll-engine.md`.
 */

/** Pixels of rows rendered beyond each edge of the viewport. */
export const ENGINE_OVERSCAN_PX = 800;
/**
 * The smallest height any row outside the fixed rows may have. Its only job is
 * to bound the worst-case window (coverage lemma); rows below it are reported
 * in development.
 */
export const ENGINE_MIN_ROW_PX = 20;
/** Supplementary commits per pass (coverage lemma). */
const MAX_SUPPLEMENTARY_COMMITS = 2;
/** Healthy transactions need at most six commits; bound repeated transaction restarts too. */
export const MAX_SYNCHRONOUS_SCROLL_COMMITS = 24;

export class ConversationScrollUpdateLoopError extends Error {
  constructor() {
    super(
      `Conversation scroll did not settle within ${MAX_SYNCHRONOUS_SCROLL_COMMITS} synchronous commits. Retry the message list to recover.`
    );
    this.name = 'ConversationScrollUpdateLoopError';
  }
}
/** A downward scroll that ends this close to the real bottom re-arms follow. */
const REARM_DISTANCE_PX = 20;
/** Scroll ranges remembered per scroll sequence (see {@link ScrollGesture}). */
const MAX_GESTURE_BOTTOMS = 32;
/** How long a send (or a smooth jump) takes to glide to its target. */
const GLIDE_MS = 360;
/** Keep the previous message's tail visible above a newly sent message. */
const SENT_CONTEXT_PX = 100;
/** Differences below this are sub-pixel rounding, not movement. */
const EPSILON_PX = 1;
/** Bound unconfirmed input while the browser starts compositor-driven motion. */
const INPUT_CONFIRMATION_MS = 100;

const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3;

/** Navigation writes are absolute; every other write compensates layout relatively. */
const NAVIGATION_REASONS = new Set([
  'scroll-to-bottom',
  'jump',
  'entry-anchor',
  'send',
  'glide-start',
  'glide',
  'glide-end',
  'glide-missing',
  'anchor-row-gone',
]);

export interface ScrollHost {
  readScrollTop(): number;
  readScrollHeight(): number;
  /** The viewport's height (`clientHeight`). */
  readViewportHeight(): number;
  /** The rows container's top in the viewport's scroll coordinates. */
  readContentTop(): number;
  readPaddingBottom(): number;
  /** Current heights of the given mounted rows; undefined for a row not in the DOM. */
  measure(keys: readonly string[]): ReadonlyArray<number | undefined>;
  /** Signed origin shift (up for growth, down for shrinkage); needs reliable native scrollend. */
  setContentShift?(px: number): void;
  setExtent(px: number): void;
  setReplyRoom(px: number, disclosureSpace?: boolean): void;
  writeScrollTop(value: number): void;
  scrollBy(delta: number): void;
  /**
   * Re-render the list from {@link ScrollController.plan}; the commit's layout
   * effect must call {@link ScrollController.afterCommit}. `sync` asks for a
   * commit before this task ends (callers outside React use `flushSync`).
   */
  requestCommit(sync: boolean): void;
  /** End-of-stack bookkeeping only; the callback must not request another render. */
  scheduleMicrotask(callback: () => void): void;
  /** Follow-output is suppressed by a deliberate reading-position change. */
  isSuppressed(): boolean;
  prefersReducedMotion(): boolean;
  requestFrame(callback: (time: number) => void): number;
  cancelFrame(handle: number): void;
}

export interface ControllerCallbacks {
  onStickyChange?(sticky: boolean): void;
  onFirstCycle?(): void;
  onScroll?(scrollTop: number): void;
  onDiagnostic?(diagnostic: CycleDiagnostic): void;
  /** A row outside the fixed rows measured below {@link ENGINE_MIN_ROW_PX}. */
  onMinRowViolation?(key: string, height: number): void;
  /** A momentum scroll ended; counts of compensation writes during it (P4 evidence). */
  onMomentumEnd?(stats: MomentumStats): void;
}

export interface RenderPlan {
  /** Row indexes to mount, ascending. */
  indices: number[];
  keys: string[];
  /** Item-space top of each mounted row. */
  offsets: number[];
  sizes: number[];
  geometryRevision: number;
}

interface Glide {
  rowKey: string;
  fromScreenY: number;
  toScreenY: number;
  startedAt: number | null;
  frame: number;
  /** The intent to settle into when the glide ends. */
  settle: Intent;
}

interface Transaction {
  reason: string;
  pass: 1 | 2;
  supplementary: number;
  worstCase: boolean;
  /** Keys mounted by the first supplementary commit; the window never shrinks after it. */
  frozen: string[] | null;
  freezeNextPlan: boolean;
  /** The DOM offset this transaction started from. */
  sampled: number;
  /** The same offset bounded to the scroll range, for logical compensation. */
  logicalSampled: number;
  movement: MovementClass;
  /** Writes are relative only for layout compensation of a reading position. */
  relative: boolean;
}

interface Observed {
  scrollTop: number;
  maxScrollTop: number;
  geometryRevision: number;
}

export interface ControllerOptions {
  host: ScrollHost;
  callbacks?: ControllerCallbacks;
  savedState?: SavedScrollState | null;
  entryAnchor?: EntryAnchorRequest | null;
  layoutVersion?: string;
  /** Viewport height to plan the very first render with, before the viewport is mounted. */
  initialViewportHeight?: number;
  overscanPx?: number;
  minRowPx?: number;
}

export class ScrollController {
  private host: ScrollHost;
  private callbacks: ControllerCallbacks;
  private readonly overscan: number;
  private readonly minRow: number;
  readonly geometry: Geometry;
  private rows: EngineRow[] = [];
  private intent: Intent;
  private glide: Glide | null = null;
  private viewportHeight: number;
  private contentTop = 0;
  private contentShift = 0;
  private paddingBottom = 0;
  private viewportKnown = false;
  private extent = 0;
  private replyRoom = 0;
  /** Temporary room below a manually toggled disclosure, grown only before reader movement. */
  private disclosureSpace = false;
  /** Whether current non-zero `replyRoom` originated from a disclosure collapse. */
  private disclosureReplyRoom = false;
  private lastObserved: Observed | null = null;
  private pendingExternalMove = false;
  private tx: Transaction | null = null;
  private lastPlan: RenderPlan | null = null;
  private committedPlan: RenderPlan | null = null;
  private readonly dirty = new Set<string>();
  private mustMount: readonly number[] = [];
  private firstCycleComplete = false;
  private sticky: boolean;
  private input: InputState = IDLE_INPUT;
  private sourceGeneration = 0;
  private disposed = false;
  /** The viewport has no layout box (a `display: none` tab or a collapsed panel). */
  private hidden = false;
  /** Shown again since the last transaction: the DOM position is not the reader's. */
  private reshown = false;
  private readonly reportedMinRow = new Set<string>();
  private lastReportedScroll: number | null = null;
  private synchronousCommits = 0;
  private updateLoopError: ConversationScrollUpdateLoopError | null = null;
  private entryAnchorToken = 0;
  private completedEntryToken = 0;
  private pendingEntryAnchor: EntryAnchorRequest | null = null;
  private appliedEntryAnchor: { token: number; rowKey: string } | null = null;

  constructor(options: ControllerOptions) {
    this.host = options.host;
    this.callbacks = options.callbacks ?? {};
    this.overscan = options.overscanPx ?? ENGINE_OVERSCAN_PX;
    this.minRow = options.minRowPx ?? ENGINE_MIN_ROW_PX;
    const saved = options.savedState ?? null;
    this.geometry = new Geometry(
      options.layoutVersion ?? saved?.sizes?.layoutVersion ?? '',
      saved?.sizes ?? null
    );
    const initialEntry = options.entryAnchor ?? null;
    const hasEntryAnchor = Boolean(initialEntry && initialEntry.token > 0);
    if (hasEntryAnchor && initialEntry) {
      this.entryAnchorToken = initialEntry.token;
      this.pendingEntryAnchor = initialEntry;
    }
    if (
      saved?.intent.kind === 'read' &&
      (!hasEntryAnchor || initialEntry?.preserveReadIntent === true)
    ) {
      const { anchor, screenY, replyRoom, disclosureSpace } = saved.intent;
      this.intent = { kind: 'read', anchor, screenY };
      this.replyRoom =
        typeof replyRoom === 'number' && Number.isFinite(replyRoom) && replyRoom > 0
          ? replyRoom
          : 0;
      this.disclosureSpace = disclosureSpace === true;
      this.disclosureReplyRoom = this.disclosureSpace && this.replyRoom > 0;
    } else {
      this.intent = { kind: 'follow' };
    }
    this.viewportHeight = options.initialViewportHeight ?? 800;
    this.sticky = this.intent.kind !== 'read';
  }

  setHost(host: ScrollHost): void {
    this.host = host;
  }

  setCallbacks(callbacks: ControllerCallbacks): void {
    this.callbacks = callbacks;
  }

  // ---- Inputs from render -------------------------------------------------

  /**
   * The rows of this render. Called during render; idempotent for the same
   * rows. A change of rows abandons a transaction in flight: the new commit
   * starts a fresh one.
   */
  syncRows(rows: readonly EngineRow[], sourceGeneration: number): void {
    if (sourceGeneration !== this.sourceGeneration) {
      this.sourceGeneration = sourceGeneration;
      this.tx = null;
    }
    this.rows = rows.slice();
    if (this.geometry.setRows(rows) && this.tx) {
      this.tx = null;
    }
  }

  syncEntryAnchor(request: EntryAnchorRequest | null): void {
    if (!request || request.token <= 0) {
      this.pendingEntryAnchor = null;
      return;
    }
    if (request.token > this.entryAnchorToken) {
      this.entryAnchorToken = request.token;
      this.appliedEntryAnchor = null;
    }
    if (request.token <= this.completedEntryToken) {
      this.pendingEntryAnchor = null;
      return;
    }
    if (request.mode === 'follow') {
      if (
        this.rows.length > 0 &&
        (this.intent.kind === 'follow' ||
          (request.preserveReadIntent && this.intent.kind === 'read'))
      ) {
        this.completedEntryToken = request.token;
        this.pendingEntryAnchor = null;
        this.appliedEntryAnchor = null;
      } else {
        if (
          this.pendingEntryAnchor?.token !== request.token ||
          this.pendingEntryAnchor.mode !== 'follow' ||
          this.pendingEntryAnchor.preserveReadIntent !== request.preserveReadIntent
        ) {
          this.tx = null;
        }
        this.pendingEntryAnchor = request;
      }
      return;
    }
    if (request.rowKey === null) {
      if (request.synced && this.rows.length > 0) {
        this.completedEntryToken = request.token;
        this.pendingEntryAnchor = null;
        this.appliedEntryAnchor = null;
      } else {
        this.pendingEntryAnchor = request;
      }
      return;
    }
    if (
      this.appliedEntryAnchor?.token === request.token &&
      this.appliedEntryAnchor.rowKey === request.rowKey
    ) {
      if (request.synced) {
        this.completedEntryToken = request.token;
        this.appliedEntryAnchor = null;
      }
      this.pendingEntryAnchor = null;
      return;
    }
    if (
      this.pendingEntryAnchor?.token !== request.token ||
      this.pendingEntryAnchor.rowKey !== request.rowKey
    ) {
      this.tx = null;
    }
    this.pendingEntryAnchor = request;
  }

  /** Rows native selection needs mounted (Virtua indexes: the list's own indexes). */
  setMustMount(indices: readonly number[]): void {
    this.mustMount = indices;
  }

  setLayoutVersion(version: string): void {
    this.geometry.setLayoutVersion(version);
  }

  /**
   * Whether the viewport is off screen with no layout box. Called during
   * render. A hidden viewport reads every offset and size as 0 and drops
   * writes, so nothing it reports is a position or a size: the engine runs no
   * transactions and reports no scroll until it is shown again, then resolves
   * the intent it kept. Without this, the adapter's per-commit transaction
   * accepted the hidden offset 0 and reported it to the view, whose
   * position-derived state (hydration window, outline) re-rendered the list,
   * whose commit reported 0 again: an unbounded synchronous loop.
   */
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    if (hidden) {
      this.tx = null;
      this.resetReaderInput();
      this.cancelGlide();
    } else {
      this.reshown = true;
      this.geometry.invalidateLiveMeasurements();
    }
  }

  /** The rows to mount and where. Called during render. */
  plan(): RenderPlan {
    const length = this.rows.length;
    let indices: number[];
    const frozen = this.tx?.frozen;
    if (frozen) {
      indices = frozen
        .map((key) => this.geometry.indexOfKey(key))
        .filter((index) => index >= 0)
        .sort((a, b) => a - b);
    } else {
      const target = this.targetScrollTop();
      const set = new Set<number>();
      const [start, end] = this.rangeFor(target);
      for (let index = start; index <= end; index += 1) set.add(index);
      if (this.tx?.worstCase) {
        const [windowStart, windowEnd] = this.worstCaseWindow();
        for (let index = windowStart; index <= windowEnd; index += 1) set.add(index);
      }
      for (const index of this.mustMount) if (index >= 0 && index < length) set.add(index);
      indices = [...set].sort((a, b) => a - b);
      if (this.tx?.freezeNextPlan) {
        this.tx.frozen = indices.map((index) => this.rows[index]!.key);
        this.tx.freezeNextPlan = false;
      }
    }
    const plan: RenderPlan = {
      indices,
      keys: indices.map((index) => this.rows[index]!.key),
      offsets: indices.map((index) => this.geometry.offset(index)),
      sizes: indices.map((index) => this.geometry.size(index)),
      geometryRevision: this.geometry.revision,
    };
    this.lastPlan = plan;
    return plan;
  }

  // ---- The commit protocol ------------------------------------------------

  /** Call from every list commit; true once its measured layout has settled. */
  afterCommit(): boolean {
    if (this.disposed) return false;
    if (this.updateLoopError) throw this.updateLoopError;
    const previous = this.committedPlan;
    this.committedPlan = this.lastPlan;
    if (this.rows.length === 0 || this.hidden) return false;
    // A parent setState from `onScroll` (hydration, the top fade) re-commits
    // the list with the same layout. Starting a fresh cycle every time, then
    // reporting the offset again, is the React #185 nested-update loop.
    if (!this.tx) {
      if (!this.hasApplicablePendingEntryAnchor() && this.isSettled()) return true;
    }
    this.checkSynchronousCommitBudget();
    if (!this.tx) {
      this.beginTransaction(this.reshown ? 'reshow' : 'commit', previous);
    }
    this.continueTransaction();
    return this.tx === null;
  }

  /** Mounted rows changed size (ResizeObserver). */
  onRowsResized(entries: ReadonlyArray<{ key: string; height: number }>): void {
    // A hidden row measures 0; its size is unknown, not changed.
    if (this.disposed || this.hidden) return;
    let changed = false;
    for (const { key, height } of entries) {
      const index = this.geometry.indexOfKey(key);
      if (index < 0) continue;
      if (!this.geometry.isMeasured(index) || this.geometry.size(index) !== height) {
        this.dirty.add(key);
        changed = true;
      }
    }
    // Only sizes changed: measure against the committed rows first; a commit
    // follows only if positions moved.
    if (changed) this.run('resize', true, false);
  }

  /** The viewport changed size (ResizeObserver). */
  onViewportResized(layoutVersion?: string): void {
    // Hiding reads as a resize to 0 × 0; showing again resizes back.
    if (this.disposed || this.hidden) return;
    if (layoutVersion !== undefined) this.geometry.setLayoutVersion(layoutVersion);
    this.refreshViewport();
    this.run('viewport', true);
  }

  /** A native scroll event. */
  onScrollEvent(): void {
    if (this.disposed || this.hidden || this.rows.length === 0 || this.tx) return;
    if (this.reshown) {
      this.run('reshow', true);
      return;
    }
    // Scroll steps precede ResizeObserver. Sample the live viewport so a
    // keyboard/composer clamp cannot look like downward reader movement.
    this.sampleViewportHeight();
    const scrollTop = this.readScrollTop();
    const inBounds = Math.abs(this.host.readScrollTop() - scrollTop) < 0.5;
    const last = this.lastObserved;
    // Our own write's event reports the offset we accepted: not movement.
    if (last && Math.abs(scrollTop - last.scrollTop) < 0.5 && !this.pendingExternalMove) {
      const absorption = this.pendingShiftAbsorption(scrollTop, inBounds);
      if (absorption !== 'none') this.run(absorption, true);
      return;
    }
    if (this.input.kind === 'touch-momentum' && this.input.compensation === 'pending') {
      this.input = { ...this.input, compensation: 'moved' };
    }
    const previous = last?.scrollTop ?? scrollTop;
    const movement = this.classify(scrollTop);
    this.applyMovement(movement, scrollTop, this.committedPlan);
    // Re-arm follow: a downward scroll reaching the real bottom.
    const maxNow = Math.max(0, this.host.readScrollHeight() - this.viewportHeight);
    if (
      this.intent.kind === 'read' &&
      movement === 'reader' &&
      !this.glide &&
      scrollTop > previous &&
      !this.host.isSuppressed() &&
      this.replyRoom === 0 &&
      maxNow - scrollTop < 0.5
    ) {
      // Reaching the exact edge needs no correction. Keep native input alive;
      // near-edge snapping and stale-range recovery wait for scrollend.
      this.setIntent({ kind: 'follow' }, true);
    }
    const absorption = this.pendingShiftAbsorption(scrollTop, inBounds);
    if (absorption !== 'none') {
      this.run(absorption, true);
      return;
    }
    if (this.intent.kind !== 'read') {
      // A move that was not the reader's: the mode's position wins.
      if (Math.abs(this.targetScrollTop() - scrollTop) > EPSILON_PX) {
        this.run('scroll', true);
        return;
      }
    }
    if (this.intent.kind === 'read' && this.replyRoom > 0) this.shrinkReplyRoom(scrollTop);
    const covered = this.isCovered(scrollTop, this.committedPlan);
    const [start, end] = this.rangeFor(scrollTop);
    const plan = this.committedPlan;
    const rangeMoved =
      !plan ||
      plan.indices.length === 0 ||
      start < plan.indices[0]! ||
      end > plan.indices[plan.indices.length - 1]!;
    if (!covered) {
      this.run('scroll', true);
      return;
    }
    this.pendingExternalMove = false;
    this.lastObserved = {
      scrollTop,
      maxScrollTop: maxNow,
      geometryRevision: this.geometry.revision,
    };
    this.reportScroll(scrollTop);
    if (rangeMoved) this.host.requestCommit(false);
  }

  // ---- Reader input -------------------------------------------------------

  /** Reader input that releases follow (upward wheel, upward keys, drag up). */
  release(_reason: string): void {
    if (this.disposed) return;
    this.cancelEntryAnchor();
    const interruptedGlide = this.glide !== null;
    this.cancelGlide();
    // A reader already reading keeps their anchor, unless they interrupted a
    // smooth jump: then they read where the jump left them.
    if (this.intent.kind === 'read' && !interruptedGlide) return;
    const scrollTop = this.readScrollTop();
    const anchor = this.anchorAt(scrollTop, null);
    if (anchor) this.setIntent({ kind: 'read', anchor, screenY: 0 });
  }

  setPointerHeld(held: boolean): void {
    if (held) {
      this.cancelEntryAnchor();
      this.cancelDiscreteFrame();
      this.input = stepPointerHeld(this.input, true).state;
      return;
    }
    const { state, settledGesture } = stepPointerHeld(this.input, false);
    this.input = state;
    if (settledGesture) {
      this.rearmAtGestureBottom(settledGesture);
      if (this.contentShift !== 0) this.run('origin-settle', true);
    }
  }

  /** A wheel or navigation key routed to this conversation, before scrolling. */
  onReaderInput(upward: boolean, { confirmOnly = false }: { confirmOnly?: boolean } = {}): void {
    this.cancelEntryAnchor();
    const previousGesture = this.input.kind === 'discrete' ? this.input.gesture : null;
    this.cancelDiscreteFrame();
    let startedAt: number | null = null;
    const expire = (time: number) => {
      if (this.input.kind !== 'discrete' || this.input.frame === null) return;
      startedAt ??= time;
      if (time - startedAt < INPUT_CONFIRMATION_MS) {
        this.input = { ...this.input, frame: this.host.requestFrame(expire) };
        return;
      }
      this.input = IDLE_INPUT;
    };
    // Native wheel/key motion can start after multiple rendering callbacks.
    // A short confirmation window handles that delay without an indefinite latch.
    const frame = this.host.requestFrame(expire);
    this.input = { kind: 'discrete', frame, gesture: previousGesture };
    if (upward && !confirmOnly) this.release('reader-up');
  }

  private cancelDiscreteFrame(): void {
    if (this.input.kind === 'discrete' && this.input.frame !== null) {
      this.host.cancelFrame(this.input.frame);
      this.input = { ...this.input, frame: null };
    }
  }

  /** Focus/navigation outside the conversation supersedes its input evidence. */
  resetReaderInput(): void {
    this.cancelDiscreteFrame();
    this.input = IDLE_INPUT;
  }

  /** A tap, pinch or cancelled touch has no conversation momentum. */
  setTouchActive(active: boolean, continuesAfterRelease = true): void {
    if (this.disposed) return;
    if (active) {
      this.cancelEntryAnchor();
      this.cancelDiscreteFrame();
      this.input = { kind: 'touch-dragging', gesture: null };
      if (!this.hidden && this.contentShift !== 0 && this.rows.length > 0) {
        const scrollTop = this.readScrollTop();
        const inBounds = Math.abs(this.host.readScrollTop() - scrollTop) < 0.5;
        const absorption = this.pendingShiftAbsorption(scrollTop, inBounds);
        if (absorption !== 'none') this.run(absorption, true);
      }
      return;
    }
    this.cancelDiscreteFrame();
    if (continuesAfterRelease) {
      const gesture = this.input.kind === 'touch-dragging' ? this.input.gesture : null;
      this.input = {
        kind: 'touch-momentum',
        gesture,
        stats: { compensations: 0, interruptions: 0 },
        compensation: 'none',
      };
      return;
    }
    this.input = IDLE_INPUT;
    if (this.contentShift !== 0) {
      this.run('origin-settle', true);
    }
  }

  /** The native `scrollend` event or bounded adapter idle expiry. */
  onScrollEnd(): void {
    const previous = this.input;
    if (previous.kind === 'touch-momentum') {
      const stats =
        previous.compensation === 'pending'
          ? {
              compensations: previous.stats.compensations,
              interruptions: previous.stats.interruptions + 1,
            }
          : previous.stats;
      if (stats.compensations > 0) {
        this.callbacks.onMomentumEnd?.({ ...stats });
      }
      this.input = IDLE_INPUT;
      this.rearmAtGestureBottom(previous.gesture);
      if (this.contentShift !== 0) this.run('origin-settle', true);
      return;
    }
    if (previous.kind === 'touch-dragging') {
      return;
    }
    if (previous.kind === 'pointer') {
      this.input = stepPointerScrollEnd(previous);
      return;
    }
    this.cancelDiscreteFrame();
    const gesture = inputGesture(previous);
    this.input = IDLE_INPUT;
    this.rearmAtGestureBottom(gesture);
    if (this.contentShift !== 0) this.run('origin-settle', true);
  }

  // ---- Commands -----------------------------------------------------------

  /** Hold a disclosure header in place (or at `targetScreenY` for a sticky header) before its body changes the layout. */
  preserveDisclosure(
    rowKey: string,
    offsetPx: number,
    revealOffsetPx?: number,
    targetScreenY?: number
  ): void {
    if (this.disposed || this.hidden) return;
    const index = this.geometry.indexOfKey(rowKey);
    const row = this.rows[index];
    if (!row) return;
    this.refreshViewport();
    const rowY = this.contentTop + this.geometry.offset(index) - this.readScrollTop();
    let screenY = targetScreenY ?? rowY + offsetPx;
    // Mobile only asks for a preview when none of the details would be visible.
    if (
      targetScreenY === undefined &&
      revealOffsetPx !== undefined &&
      rowY + revealOffsetPx >= this.viewportHeight - 0.5
    ) {
      screenY -=
        rowY + revealOffsetPx - this.viewportHeight + Math.min(96, this.viewportHeight / 4);
    }
    this.cancelEntryAnchor();
    this.resetReaderInput();
    this.cancelGlide();
    this.setIntent({ kind: 'read', anchor: anchorOfRow(row, offsetPx), screenY }, false, true);
    this.disclosureSpace = true;
    this.disclosureReplyRoom = true;
    if (this.replyRoom > 0) this.syncReplyRoom(this.replyRoom);
    // The click's state update and this commit are batched; measure the new body.
    this.host.requestCommit(false);
  }

  scrollToBottom(): void {
    if (this.disposed) return;
    this.cancelEntryAnchor();
    this.resetReaderInput();
    this.cancelGlide();
    if (this.host.isSuppressed() && !this.hidden && this.rows.length > 0 && !this.tx) {
      this.clearDisclosureSpace();
      this.disclosureReplyRoom = false;
      this.intent = { kind: 'follow' };
    } else {
      this.setIntent({ kind: 'follow' });
    }
    this.run('scroll-to-bottom', true);
  }

  /** Put row `index` at `screenY` from the viewport's top edge (outline and search jumps). */
  jumpToIndex(index: number, smooth = false, screenY = 0): void {
    const row = this.rows[index];
    if (row) this.jumpToRow(row.key, 0, smooth, screenY);
  }

  /** Put the point `offsetPx` into a row, or above it when negative, at `screenY`. */
  jumpToRow(rowKey: string, offsetPx: number, smooth = false, screenY = 0): void {
    if (this.disposed) return;
    const row = this.rows[this.geometry.indexOfKey(rowKey)];
    if (!row) return;
    this.cancelEntryAnchor();
    this.resetReaderInput();
    this.cancelGlide();
    const settle: Intent = { kind: 'read', anchor: anchorOfRow(row, offsetPx), screenY };
    this.setIntent(settle);
    if (smooth && !this.host.prefersReducedMotion()) {
      this.startGlide(rowKey, screenY - offsetPx, settle);
      return;
    }
    this.run('jump', true);
  }

  /** Hold a just-sent row below the previous message's tail, with reply room. */
  anchorToRow(index: number): void {
    if (this.disposed) return;
    const row = this.rows[index];
    if (!row) return;
    this.cancelEntryAnchor();
    this.resetReaderInput();
    this.cancelGlide();
    const settle: Intent = { kind: 'sent', rowKey: row.key };
    this.setIntent(settle);
    if (this.host.prefersReducedMotion()) {
      this.run('send', true);
      return;
    }
    this.refreshViewport(false);
    this.startGlide(
      row.key,
      this.contentTop + this.geometry.offset(index) - this.sentScrollTop(index),
      settle
    );
  }

  /** The sent row moved or vanished. Rows are keyed, so only a vanished row matters. */
  retargetAnchor(index: number): void {
    if (this.intent.kind !== 'sent') return;
    if (index < 0 || index >= this.rows.length) {
      this.cancelGlide();
      this.setIntent({ kind: 'follow' });
      this.run('anchor-row-gone', true);
    }
  }

  /** Stop acting on the host: the list unmounted. */
  dispose(): void {
    this.disposed = true;
    this.resetReaderInput();
    this.cancelGlide();
  }

  /**
   * Undo `dispose`. React StrictMode's development remount runs an effect's
   * cleanup and then its setup again on the same live component.
   */
  resume(): void {
    this.disposed = false;
  }

  // ---- Reads for consumers (through the list handle) ----------------------

  get isSticky(): boolean {
    return this.sticky;
  }

  get mode(): StickyMode {
    return this.intent.kind;
  }

  get hasCompletedFirstCycle(): boolean {
    return this.firstCycleComplete;
  }

  get currentIntent(): Intent {
    return this.intent;
  }

  get inputState(): InputState {
    return this.input;
  }

  get hasPendingShift(): boolean {
    return this.contentShift !== 0;
  }

  get hasActiveTouchGesture(): boolean {
    return this.input.kind === 'touch-dragging' && this.input.gesture !== null;
  }

  /** Whether the DOM's current scroll offset already matches the last accepted position. */
  isExpectedScrollEvent(): boolean {
    if (this.disposed || this.hidden || this.reshown || this.pendingExternalMove) return false;
    const last = this.lastObserved;
    if (!last) return false;
    const raw = this.host.readScrollTop();
    const bounded = this.readScrollTop();
    return Math.abs(raw - bounded) < 0.5 && Math.abs(bounded - last.scrollTop) < 0.5;
  }

  get physicalScrollOffset(): number {
    return this.lastObserved?.scrollTop ?? this.readScrollTop();
  }

  /** Consumer coordinates omit the temporary native-touch origin shift. */
  get scrollOffset(): number {
    return this.physicalScrollOffset + this.contentShift;
  }

  get contentOffset(): number {
    return this.contentTop + this.contentShift;
  }

  get viewportSize(): number {
    return this.viewportHeight;
  }

  get scrollSize(): number {
    return this.contentOffset + this.geometry.total() + this.replyRoom + this.paddingBottom;
  }

  get snapshot(): ScrollSnapshot {
    return {
      sourceGeneration: this.sourceGeneration,
      geometryRevision: this.geometry.revision,
      scrollTop: this.physicalScrollOffset,
      viewportHeight: this.viewportHeight,
      extent: this.extent,
      contentTop: this.contentTop,
      replyRoom: this.replyRoom,
    };
  }

  /** Item-space offset → row index (clamped), like Virtua's `findItemIndex`. */
  findItemIndex(offset: number): number {
    return Math.max(0, this.geometry.findIndex(offset));
  }

  getItemOffset(index: number): number {
    return this.geometry.offset(index);
  }

  getItemSize(index: number): number {
    return this.geometry.size(index);
  }

  savedState(): SavedScrollState {
    const sizes = this.geometry.snapshot();
    if (this.intent.kind !== 'read') {
      return { formatVersion: 1, intent: { kind: 'follow' }, sizes };
    }
    const persistDisclosureSpace =
      this.disclosureSpace || (this.disclosureReplyRoom && this.replyRoom > 0);
    return {
      formatVersion: 1,
      intent: {
        ...this.intent,
        ...(this.replyRoom > 0 ? { replyRoom: this.replyRoom } : {}),
        ...(persistDisclosureSpace ? { disclosureSpace: true } : {}),
      },
      sizes,
    };
  }

  // ---- Internals ----------------------------------------------------------

  private checkSynchronousCommitBudget(): void {
    this.synchronousCommits += 1;
    if (this.synchronousCommits === 1) {
      this.host.scheduleMicrotask(() => {
        this.synchronousCommits = 0;
      });
    }
    if (this.synchronousCommits <= MAX_SYNCHRONOUS_SCROLL_COMMITS) return;
    const actual = this.readScrollTop();
    const target = this.targetScrollTop();
    const tx = this.tx;
    this.updateLoopError = new ConversationScrollUpdateLoopError();
    this.tx = null;
    this.cancelGlide();
    this.callbacks.onDiagnostic?.({
      reason: 'update-loop',
      intent: this.intent.kind,
      movement: tx?.movement ?? 'none',
      target: Math.round(target),
      actual: Math.round(actual),
      clamped: Math.abs(target - actual) > EPSILON_PX,
      supplementaryCommits: tx?.supplementary ?? 0,
      passes: tx?.pass ?? 0,
      covered: this.isCovered(actual, this.committedPlan),
      pendingExternalMove: this.pendingExternalMove,
      synchronousCommits: this.synchronousCommits,
      ...this.anchorDiagnostic(),
    });
    // The message-list boundary unmounts this controller. Never retry an unstable
    // layout automatically or pretend its latest position is a covered snapshot.
    throw this.updateLoopError;
  }

  private run(reason: string, sync: boolean, commitFirst = true): void {
    if (this.tx || this.hidden || this.rows.length === 0) return;
    this.beginTransaction(reason, this.committedPlan);
    if (commitFirst) {
      this.host.requestCommit(sync);
      return;
    }
    this.continueTransaction();
  }

  private beginTransaction(reason: string, previousPlan: RenderPlan | null): void {
    // Shown again: the viewport may have resized, and whatever offset the
    // browser kept or reset while it was hidden is not reader movement, so the
    // kept intent is written absolutely.
    const reshown = this.reshown;
    this.reshown = false;
    this.refreshViewport(reshown || !this.viewportKnown);
    const appliedEntry = this.applyPendingEntryAnchor();
    if (
      reason !== 'scroll-to-bottom' &&
      this.host.isSuppressed() &&
      this.intent.kind === 'follow'
    ) {
      this.release('suppressed');
    }
    const sampled = this.readScrollTop();
    let movement: MovementClass = 'none';
    if (
      !reshown &&
      !appliedEntry &&
      this.lastObserved &&
      Math.abs(sampled - this.lastObserved.scrollTop) >= 0.5
    ) {
      movement = this.classify(sampled);
      this.applyMovement(movement, sampled, previousPlan);
    }
    this.tx = {
      reason: appliedEntry ? 'entry-anchor' : reason,
      pass: 1,
      supplementary: 0,
      worstCase: false,
      frozen: null,
      freezeNextPlan: false,
      sampled: this.host.readScrollTop(),
      logicalSampled: sampled,
      movement,
      relative:
        !reshown &&
        !appliedEntry &&
        this.intent.kind === 'read' &&
        this.lastObserved !== null &&
        !this.glide &&
        !NAVIGATION_REASONS.has(reason),
    };
  }

  private hasApplicablePendingEntryAnchor(): boolean {
    const pending = this.pendingEntryAnchor;
    if (!pending || pending.token <= this.completedEntryToken) return false;
    if (pending.preserveReadIntent && this.intent.kind === 'read') return this.rows.length > 0;
    if (pending.mode === 'follow') return this.rows.length > 0;
    if (pending.rowKey === null) return pending.synced && this.rows.length > 0;
    return this.geometry.indexOfKey(pending.rowKey) >= 0;
  }

  private applyPendingEntryAnchor(): boolean {
    const pending = this.pendingEntryAnchor;
    if (!pending || pending.token <= this.completedEntryToken) {
      this.pendingEntryAnchor = null;
      return false;
    }
    if (pending.preserveReadIntent && this.intent.kind === 'read') {
      if (this.rows.length === 0) return false;
      this.completedEntryToken = pending.token;
      this.pendingEntryAnchor = null;
      this.appliedEntryAnchor = null;
      return false;
    }
    if (pending.mode === 'follow') {
      if (this.rows.length === 0) return false;
      this.completedEntryToken = pending.token;
      this.pendingEntryAnchor = null;
      this.appliedEntryAnchor = null;
      if (this.intent.kind !== 'follow') {
        this.cancelGlide();
        this.resetReaderInput();
        this.replyRoom = 0;
        this.setIntent({ kind: 'follow' });
        return true;
      }
      return false;
    }
    if (pending.rowKey === null) {
      if (pending.synced && this.rows.length > 0) {
        this.completedEntryToken = pending.token;
        this.pendingEntryAnchor = null;
        this.appliedEntryAnchor = null;
      }
      return false;
    }
    const index = this.geometry.indexOfKey(pending.rowKey);
    if (index < 0) return false;
    const anchor = this.anchorForRow(index);
    if (!anchor) return false;
    this.pendingEntryAnchor = null;
    this.appliedEntryAnchor = { token: pending.token, rowKey: pending.rowKey };
    if (pending.synced) {
      this.completedEntryToken = pending.token;
      this.appliedEntryAnchor = null;
    }
    this.cancelGlide();
    this.resetReaderInput();
    this.replyRoom = 0;
    this.setIntent({ kind: 'read', anchor, screenY: 0, align: 'content-top' });
    return true;
  }

  private cancelEntryAnchor(): void {
    if (this.entryAnchorToken > this.completedEntryToken) {
      this.completedEntryToken = this.entryAnchorToken;
    }
    this.pendingEntryAnchor = null;
    this.appliedEntryAnchor = null;
  }

  private continueTransaction(): void {
    const tx = this.tx;
    if (!tx) return;
    const changed = this.measureCommitted();
    const target = this.targetScrollTop();
    if (tx.supplementary < MAX_SUPPLEMENTARY_COMMITS) {
      const covered = this.isCovered(target, null, true);
      if (changed || !covered) {
        if (tx.supplementary === 0) {
          if (!covered) tx.worstCase = true;
          tx.freezeNextPlan = true;
        }
        tx.supplementary += 1;
        this.host.requestCommit(true);
        return;
      }
    }
    this.writePhase(tx);
  }

  private writePhase(tx: Transaction): void {
    const total = this.geometry.total();
    const bottomLimit = this.contentTop + total;
    let room = this.replyRoom;

    if (this.intent.kind === 'sent') {
      const index = this.geometry.indexOfKey(this.intent.rowKey);
      const destination = index < 0 ? 0 : this.sentScrollTop(index);
      const screenY =
        index < 0 ? this.contentTop : this.contentTop + this.geometry.offset(index) - destination;
      const usable = this.viewportHeight - screenY - this.paddingBottom;
      const handoffSent = () => {
        this.cancelGlide();
        if (this.host.isSuppressed()) {
          const anchor = this.anchorAt(tx.logicalSampled, this.committedPlan);
          if (anchor) {
            this.setIntent({ kind: 'read', anchor, screenY: 0 });
            return;
          }
        }
        this.setIntent({ kind: 'follow' });
      };
      if (index < 0) {
        handoffSent();
      } else if (this.geometry.size(index) > usable) {
        handoffSent();
      } else {
        const needed = destination + this.viewportHeight - this.paddingBottom - bottomLimit;
        if (needed <= 0) {
          handoffSent();
        } else {
          room = needed;
        }
      }
    }
    if (this.intent.kind === 'follow') {
      room = 0;
      this.disclosureReplyRoom = false;
    }
    if (this.intent.kind === 'read' && this.disclosureSpace) {
      const position = this.readTargetScrollTop(this.intent);
      if (position !== null) {
        // A collapse near the end must not let the browser clamp away the header.
        // One viewport bounds this space; scrolling shrinks it like sent reply room.
        room = Math.min(
          this.viewportHeight,
          Math.max(0, position + this.viewportHeight - this.paddingBottom - bottomLimit)
        );
        if (room > 0) this.disclosureReplyRoom = true;
      }
    }

    const extentBefore = this.extent;
    const roomBefore = this.replyRoom;
    this.replyRoom = room;
    let target = this.targetScrollTop();
    if (this.intent.kind === 'read' && room > 0) {
      room = Math.min(
        room,
        Math.max(0, target + this.viewportHeight - this.paddingBottom - bottomLimit)
      );
      this.replyRoom = room;
      target = this.targetScrollTop();
    }

    // 1. grow, 2. write, 3. shrink, 4. read back (extent ownership).
    this.recordBottom(Math.max(0, this.host.readScrollHeight() - this.viewportHeight));
    this.host.setExtent(Math.max(extentBefore, total));
    this.syncReplyRoom(Math.max(roomBefore, room));
    // Layout changes above a touch reader must not write the native offset:
    // WebKit ends its fling on compensation and discards writes while
    // overscrolled. Shift the content origin instead until the gesture ends in
    // bounds or hits a shift boundary.
    let releasedShift = false;
    const shiftAction = decideOriginShift({
      supportsShift: Boolean(this.host.setContentShift),
      currentShift: this.contentShift,
      baseContentTop: this.contentTop + this.contentShift,
      overscan: this.overscan,
      input: this.input,
      intentKind: this.intent.kind,
      isGliding: this.glide !== null,
      isNavigationReason: NAVIGATION_REASONS.has(tx.reason),
      isRelativeTx: tx.relative,
      rawSampled: tx.sampled,
      logicalSampled: tx.logicalSampled,
      target,
    });
    if (shiftAction.kind === 'absorb') {
      this.contentTop += this.contentShift;
      // Removing a shrink's gap shrinks the scroll range: write first.
      if (this.contentShift < 0) releasedShift = true;
      else this.host.setContentShift?.(0);
      this.contentShift = 0;
      target = this.targetScrollTop();
    } else if (shiftAction.kind === 'shift') {
      this.contentShift += shiftAction.delta;
      this.contentTop -= shiftAction.delta;
      this.host.setContentShift?.(this.contentShift);
      target = this.targetScrollTop();
    }
    let expected: number;
    if (tx.relative) {
      expected = target;
      const elasticEnteredRange =
        Math.abs(tx.sampled - tx.logicalSampled) >= 0.5 &&
        Math.abs(this.readScrollTop() - target) >= 0.5;
      if (Math.abs(target - tx.logicalSampled) >= 0.5 || elasticEnteredRange) {
        // WebKit scrollBy starts from the raw rubber-band offset. Use it for
        // the write baseline, but do not correct elasticity alone.
        this.host.scrollBy(target - tx.sampled);
        if (this.input.kind === 'touch-momentum') {
          this.input = {
            ...this.input,
            stats: {
              ...this.input.stats,
              compensations: this.input.stats.compensations + 1,
            },
            compensation: 'pending',
          };
        }
      }
    } else {
      expected = target;
      if (Math.abs(this.readScrollTop() - target) >= 0.5) this.host.writeScrollTop(target);
    }
    if (releasedShift && this.contentShift === 0) this.host.setContentShift?.(0);
    this.host.setExtent(total);
    this.syncReplyRoom(room);
    this.extent = total;
    const actual = this.readScrollTop();
    const maxNow = Math.max(0, this.host.readScrollHeight() - this.viewportHeight);
    this.recordBottom(maxNow);
    const clampedExpected = Math.min(Math.max(0, expected), maxNow);

    if (Math.abs(actual - clampedExpected) > EPSILON_PX) {
      // Movement arrived with the write: adopt it and cover it (step 7).
      if (tx.pass === 1) {
        const anchor = this.anchorAt(actual, null);
        if (anchor && this.intent.kind === 'read') {
          this.intent = { kind: 'read', anchor, screenY: 0 };
        }
        this.tx = {
          ...tx,
          pass: 2,
          supplementary: 0,
          worstCase: false,
          frozen: null,
          freezeNextPlan: false,
          sampled: actual,
          logicalSampled: actual,
          movement: 'unknown',
          relative: false,
        };
        this.host.requestCommit(true);
        return;
      }
      this.pendingExternalMove = true;
      this.finishTransaction(tx, clampedExpected, actual, false);
      return;
    }
    this.pendingExternalMove = false;
    // I3: an uncovered position is never accepted. Write can move the target
    // (sent → follow, reply-room) after the prospective coverage check; mount
    // the worst-case window instead of reporting the hole to React.
    const covered = this.isCovered(actual, this.committedPlan);
    if (!covered) {
      tx.sampled = this.host.readScrollTop();
      tx.logicalSampled = actual;
      if (this.requestCoverageCommit(tx)) return;
    }
    if (covered) {
      if (
        this.viewportKnown &&
        this.intent.kind === 'read' &&
        this.intent.align === 'content-top'
      ) {
        const resolved = resolveAnchor(this.rows, this.intent.anchor, this.geometry);
        if (resolved) {
          const settledScreenY =
            this.contentTop + this.geometry.offset(resolved.index) + resolved.offsetPx - actual;
          this.intent = {
            kind: 'read',
            anchor: this.intent.anchor,
            screenY: settledScreenY,
          };
        }
      }
      this.lastObserved = {
        scrollTop: actual,
        maxScrollTop: maxNow,
        geometryRevision: this.geometry.revision,
      };
    }
    this.finishTransaction(tx, clampedExpected, actual, covered);
  }

  private finishTransaction(
    tx: Transaction,
    target: number,
    actual: number,
    accepted: boolean
  ): void {
    this.tx = null;
    if (
      tx.reason === 'scroll-to-bottom' &&
      this.host.isSuppressed() &&
      this.intent.kind === 'follow'
    ) {
      this.release('suppressed');
    }
    const covered = this.isCovered(actual, this.committedPlan);
    this.callbacks.onDiagnostic?.({
      reason: tx.reason,
      intent: this.intent.kind,
      movement: tx.movement,
      target: Math.round(target),
      actual: Math.round(actual),
      clamped: Math.abs(target - actual) > EPSILON_PX,
      supplementaryCommits: tx.supplementary,
      passes: tx.pass,
      covered,
      pendingExternalMove: this.pendingExternalMove,
      ...this.anchorDiagnostic(),
    });
    if (!this.firstCycleComplete) {
      this.firstCycleComplete = true;
      this.callbacks.onFirstCycle?.();
    }
    if (accepted) this.reportScroll(actual);
  }

  /**
   * The last accepted cycle still holds: same geometry, the DOM is at that
   * offset, the intent's target has not moved, and the viewport is covered.
   * Used so a React re-render that did not change the list does not start a
   * new cycle (and does not re-enter `onScroll` from a layout effect).
   */
  private isSettled(): boolean {
    if (this.reshown || !this.firstCycleComplete || this.dirty.size > 0 || this.glide) {
      return false;
    }
    const plan = this.committedPlan;
    const last = this.lastObserved;
    if (!plan || !last) return false;
    if (last.geometryRevision !== this.geometry.revision) return false;
    for (let i = 0; i < plan.keys.length; i += 1) {
      const index = this.geometry.indexOfKey(plan.keys[i]!);
      if (index < 0 || !this.geometry.isMeasured(index)) return false;
    }
    this.refreshViewport(true);
    const scrollTop = this.readScrollTop();
    const inBounds = Math.abs(this.host.readScrollTop() - scrollTop) < 0.5;
    if (this.pendingShiftAbsorption(scrollTop, inBounds) !== 'none') return false;
    if (Math.abs(scrollTop - last.scrollTop) >= 0.5) return false;
    if (!this.isCovered(scrollTop, plan)) return false;
    return Math.abs(this.targetScrollTop() - scrollTop) <= EPSILON_PX;
  }

  /** Expand the window and commit again; false when this pass is out of commits. */
  private requestCoverageCommit(tx: Transaction): boolean {
    if (tx.supplementary >= MAX_SUPPLEMENTARY_COMMITS) return false;
    if (tx.supplementary === 0) {
      tx.worstCase = true;
      tx.freezeNextPlan = true;
    }
    tx.supplementary += 1;
    this.host.requestCommit(true);
    return true;
  }

  private pendingShiftAbsorption(
    scrollTop: number,
    inBounds: boolean
  ): 'none' | 'origin-settle' | 'origin-boundary' {
    return shouldAbsorbPendingShift(
      scrollTop,
      inBounds,
      this.contentShift,
      this.contentTop + this.contentShift,
      this.overscan,
      this.input
    );
  }

  private reportScroll(physicalOffset: number): void {
    const offset = physicalOffset + this.contentShift;
    if (this.lastReportedScroll !== null && Math.abs(this.lastReportedScroll - offset) < 0.5) {
      return;
    }
    this.lastReportedScroll = offset;
    this.callbacks.onScroll?.(offset);
  }

  /** Read the sizes of committed rows that are new, stale or reported dirty. */
  private measureCommitted(): boolean {
    const plan = this.committedPlan;
    if (!plan) return false;
    const keys: string[] = [];
    for (let position = 0; position < plan.keys.length; position += 1) {
      const key = plan.keys[position]!;
      const index = this.geometry.indexOfKey(key);
      if (index < 0) continue;
      if (!this.geometry.isMeasured(index) || this.dirty.has(key)) keys.push(key);
    }
    if (keys.length === 0) return false;
    const heights = this.host.measure(keys);
    let changed = false;
    keys.forEach((key, position) => {
      const height = heights[position];
      this.dirty.delete(key);
      if (height === undefined) return;
      const index = this.geometry.indexOfKey(key);
      if (index < 0) return;
      const row = this.rows[index];
      if (row && !row.fixed && height < this.minRow && !this.reportedMinRow.has(key)) {
        this.reportedMinRow.add(key);
        this.callbacks.onMinRowViolation?.(key, height);
      }
      if (this.geometry.setMeasured(index, height)) changed = true;
    });
    return changed;
  }

  private refreshViewport(force = true): void {
    if (!force && this.viewportKnown) return;
    this.sampleViewportHeight();
    this.contentTop = this.host.readContentTop();
    this.paddingBottom = this.host.readPaddingBottom();
  }

  private sampleViewportHeight(): void {
    const height = this.host.readViewportHeight();
    if (height > 0) {
      this.viewportHeight = height;
      this.viewportKnown = true;
    }
  }

  /** WebKit elastic offsets are presentation, not a new reading position. */
  private readScrollTop(): number {
    const max = Math.max(0, this.host.readScrollHeight() - this.host.readViewportHeight());
    return Math.min(max, Math.max(0, this.host.readScrollTop()));
  }

  private maxScrollTop(): number {
    return Math.max(
      0,
      this.contentTop +
        this.geometry.total() +
        this.replyRoom +
        this.paddingBottom -
        this.viewportHeight
    );
  }

  private sentScrollTop(index: number): number {
    return Math.max(0, this.geometry.offset(index) - SENT_CONTEXT_PX);
  }

  private readTargetScrollTop(intent: Extract<Intent, { kind: 'read' }>): number | null {
    const resolved = resolveAnchor(this.rows, intent.anchor, this.geometry);
    if (!resolved) return null;
    if (intent.align === 'content-top') {
      return this.geometry.offset(resolved.index) + resolved.offsetPx;
    }
    const screenY = resolved.fellBack ? 0 : intent.screenY;
    return this.contentTop + this.geometry.offset(resolved.index) + resolved.offsetPx - screenY;
  }

  /** The scroll position the current intent (or glide frame) resolves to. */
  private targetScrollTop(): number {
    const max = this.maxScrollTop();
    const clamp = (value: number) => Math.min(Math.max(0, value), max);
    if (this.pendingEntryAnchor && this.pendingEntryAnchor.token > this.completedEntryToken) {
      if (this.pendingEntryAnchor.mode === 'follow' && this.rows.length > 0) {
        return max;
      }
      if (this.pendingEntryAnchor.rowKey) {
        const pendingIndex = this.geometry.indexOfKey(this.pendingEntryAnchor.rowKey);
        if (pendingIndex >= 0) {
          return clamp(this.geometry.offset(pendingIndex));
        }
      }
    }
    if (this.glide) {
      const index = this.geometry.indexOfKey(this.glide.rowKey);
      if (index >= 0) {
        const progress =
          this.glide.startedAt === null ? 0 : this.glideProgress(this.glide, this.lastFrameTime);
        const screenY =
          this.glide.fromScreenY +
          (this.glide.toScreenY - this.glide.fromScreenY) * easeOutCubic(progress);
        return clamp(this.contentTop + this.geometry.offset(index) - screenY);
      }
    }
    switch (this.intent.kind) {
      case 'follow':
        return max;
      case 'sent': {
        const index = this.geometry.indexOfKey(this.intent.rowKey);
        if (index < 0) return max;
        return clamp(this.sentScrollTop(index));
      }
      case 'read': {
        const position = this.readTargetScrollTop(this.intent);
        return clamp(position ?? this.lastObserved?.scrollTop ?? 0);
      }
    }
    return max;
  }

  /** Rows intersecting the viewport at `scrollTop`, plus the overscan. */
  private rangeFor(scrollTop: number): [number, number] {
    const length = this.rows.length;
    if (length === 0) return [0, -1];
    const top = Math.max(0, scrollTop - this.contentTop - this.overscan);
    const bottom = scrollTop - this.contentTop + this.viewportHeight + this.overscan;
    let start = Math.max(0, this.geometry.findIndex(top));
    // `findIndex` answers the LAST row starting at or before `top`; rows before
    // it that end at or after `top` are on that line too (zero-height rows).
    while (start > 0 && this.geometry.offset(start - 1) + this.geometry.size(start - 1) >= top) {
      start -= 1;
    }
    const end = Math.min(length - 1, this.geometry.findIndex(Math.max(0, bottom)));
    return [start, Math.max(start, end)];
  }

  /**
   * The coverage lemma's window: the anchor row and enough rows on each side
   * to fill `(1 + a)` viewports at the minimum row height, plus the fixed rows.
   */
  private worstCaseWindow(): [number, number] {
    const length = this.rows.length;
    const anchor = this.anchorIndex();
    const a = this.glide ? 1 : 0;
    const span = Math.ceil(((1 + a) * this.viewportHeight) / this.minRow) + FIXED_ROW_KINDS.length;
    return [Math.max(0, anchor - span), Math.min(length - 1, anchor + span)];
  }

  private anchorIndex(): number {
    const length = this.rows.length;
    if (this.pendingEntryAnchor?.rowKey) {
      const pendingIndex = this.geometry.indexOfKey(this.pendingEntryAnchor.rowKey);
      if (pendingIndex >= 0) return pendingIndex;
    }
    if (this.glide) {
      const index = this.geometry.indexOfKey(this.glide.rowKey);
      if (index >= 0) return index;
    }
    switch (this.intent.kind) {
      case 'follow':
        return length - 1;
      case 'sent': {
        const index = this.geometry.indexOfKey(this.intent.rowKey);
        return index >= 0 ? index : length - 1;
      }
      case 'read':
        return resolveAnchor(this.rows, this.intent.anchor, this.geometry)?.index ?? 0;
    }
    return length - 1;
  }

  /**
   * Whether mounted, measured rows cover the content part of the viewport at
   * `scrollTop`. `prospective` checks the rows the next plan would mount
   * (every row in the interval must be measured and mounted by the last
   * commit or be measured already); otherwise the given committed plan.
   */
  private isCovered(scrollTop: number, plan: RenderPlan | null, prospective = false): boolean {
    const lo = Math.max(scrollTop, this.contentTop);
    const hi = Math.min(scrollTop + this.viewportHeight, this.contentTop + this.geometry.total());
    if (hi - lo <= EPSILON_PX) return true;
    const mounted = new Set((prospective ? this.committedPlan : plan)?.keys ?? []);
    const first = this.geometry.findIndex(lo - this.contentTop);
    const last = this.geometry.findIndex(hi - this.contentTop - EPSILON_PX);
    if (first < 0 || last < 0) return true;
    for (let index = first; index <= last; index += 1) {
      const key = this.rows[index]?.key;
      if (!key || !mounted.has(key) || !this.geometry.isMeasured(index)) return false;
    }
    return true;
  }

  private classify(scrollTop: number): MovementClass {
    const last = this.lastObserved;
    if (!last) return 'none';
    if (Math.abs(scrollTop - last.scrollTop) < 0.5) return 'none';
    const maxNow = Math.max(0, this.host.readScrollHeight() - this.viewportHeight);
    if (
      maxNow < last.maxScrollTop - 0.5 &&
      Math.abs(scrollTop - Math.min(Math.max(0, last.scrollTop), maxNow)) < 0.5
    ) {
      return 'clamp';
    }
    // A fast touch scroll can deliver its first offset after the finger lifts.
    // It is still the reader's movement, including when a resize samples it
    // before its scroll event. Correcting it back to follow would fight the fling.
    if (hasReaderEvidence(this.input)) return 'reader';
    return 'unknown';
  }

  private applyMovement(
    movement: MovementClass,
    scrollTop: number,
    previousPlan: RenderPlan | null
  ): void {
    if (movement === 'none' || movement === 'own-write') return;
    const last = this.lastObserved;
    if (movement === 'reader') {
      this.cancelEntryAnchor();
      this.clearDisclosureSpace();
      // Scroll steps precede animation callbacks. Actual movement confirms the
      // input for this sequence; a no-op input expires without needing scrollend.
      this.cancelDiscreteFrame();
      const gesture: ScrollGesture = inputGesture(this.input) ?? {
        bottoms: last ? [last.maxScrollTop] : [],
        down: false,
      };
      gesture.down = scrollTop > (last?.scrollTop ?? scrollTop);
      this.input = withInputGesture(this.input, gesture);
      this.recordBottom(Math.max(0, this.host.readScrollHeight() - this.viewportHeight));
    } else {
      // A layout clamp or browser move cannot complete a previous downward
      // gesture just because it lands on one of that gesture's old bottoms.
      this.input = withInputGesture(this.input, null);
    }
    // Reader evidence includes a held pointer and post-touch momentum.
    if (
      movement === 'reader' &&
      last &&
      scrollTop < last.scrollTop - EPSILON_PX &&
      this.intent.kind !== 'read'
    ) {
      this.release('drag-up');
      return;
    }
    if (this.intent.kind !== 'read' || movement === 'clamp') return;
    const anchor = this.anchorAt(scrollTop, previousPlan);
    if (anchor) this.intent = { kind: 'read', anchor, screenY: 0 };
  }

  /**
   * The reading anchor at DOM offset `scrollTop`. The DOM shows the layout of
   * the last committed plan, so the anchor is taken from that plan's offsets
   * when it has the row; otherwise from the current geometry.
   */
  private anchorAt(scrollTop: number, plan: RenderPlan | null): ReadingAnchor | null {
    const y = scrollTop - this.contentTop;
    if (plan && plan.keys.length > 0) {
      for (let position = plan.keys.length - 1; position >= 0; position -= 1) {
        const top = plan.offsets[position]!;
        if (top > y) continue;
        const index = this.geometry.indexOfKey(plan.keys[position]!);
        if (index >= 0 && y - top < (plan.sizes[position] ?? 0)) {
          const row = this.rows[index];
          if (row) return anchorOfRow(row, y - top);
        }
        break;
      }
    }
    return deriveAnchor(this.rows, this.geometry, y);
  }

  private anchorForRow(index: number): ReadingAnchor | null {
    const row = this.rows[index];
    if (!row) return null;
    return anchorOfRow(row, 0);
  }

  private anchorDiagnostic(): { anchorKey: string | null; resolvedKey: string | null } {
    if (this.intent.kind !== 'read') return { anchorKey: null, resolvedKey: null };
    const anchor = this.intent.anchor;
    const resolved = resolveAnchor(this.rows, anchor, this.geometry);
    return {
      anchorKey: anchor.kind === 'turn' ? anchor.rowKey : anchor.fixed,
      resolvedKey: resolved ? (this.rows[resolved.index]?.key ?? null) : null,
    };
  }

  private recordBottom(maxScrollTop: number): void {
    recordInputBottom(this.input, maxScrollTop, MAX_GESTURE_BOTTOMS);
  }

  /**
   * A downward scroll sequence that came to rest at a bottom the range had
   * while it ran reached the end the reader was scrolling to: follow again,
   * even though the rows measured on the way have moved the end further.
   */
  private rearmAtGestureBottom(gesture: ScrollGesture | null): void {
    if (
      !gesture?.down ||
      this.disposed ||
      this.hidden ||
      this.rows.length === 0 ||
      this.tx ||
      this.intent.kind !== 'read' ||
      this.glide ||
      this.input.kind === 'pointer' ||
      isTouchInput(this.input) ||
      this.host.isSuppressed() ||
      this.replyRoom !== 0
    ) {
      return;
    }
    const scrollTop = this.readScrollTop();
    if (!gesture.bottoms.some((bottom) => Math.abs(bottom - scrollTop) <= REARM_DISTANCE_PX)) {
      return;
    }
    this.setIntent({ kind: 'follow' });
    this.run('rearm', true);
  }

  private shrinkReplyRoom(scrollTop: number): void {
    const needed =
      scrollTop +
      this.viewportHeight -
      this.paddingBottom -
      (this.contentTop + this.geometry.total());
    const next = Math.min(this.replyRoom, Math.max(0, needed));
    if (next !== this.replyRoom) {
      this.replyRoom = next;
      this.syncReplyRoom(next);
    }
  }

  private syncReplyRoom(px: number): void {
    if (px <= 0) this.disclosureReplyRoom = false;
    this.host.setReplyRoom(px, (this.disclosureSpace || this.disclosureReplyRoom) && px > 0);
  }

  private clearDisclosureSpace(): void {
    if (!this.disclosureSpace) return;
    this.disclosureSpace = false;
    if (this.replyRoom > 0) this.syncReplyRoom(this.replyRoom);
  }

  private setIntent(intent: Intent, preserveInput = false, preserveDisclosureSpace = false): void {
    if (!preserveDisclosureSpace) {
      this.clearDisclosureSpace();
      if (intent.kind !== 'read') this.disclosureReplyRoom = false;
    }
    this.intent = intent;
    if (intent.kind !== 'read' && !preserveInput) this.resetReaderInput();
    const sticky = intent.kind !== 'read';
    if (sticky !== this.sticky) {
      this.sticky = sticky;
      this.callbacks.onStickyChange?.(sticky);
    }
  }

  // ---- Glide ----------------------------------------------------------------

  private lastFrameTime = 0;

  private glideProgress(glide: Glide, time: number): number {
    if (glide.startedAt === null) return 0;
    return Math.min(1, (time - glide.startedAt) / GLIDE_MS);
  }

  private startGlide(rowKey: string, toScreenY: number, settle: Intent): void {
    // Hidden: the settled intent is already set and is written when shown.
    if (this.hidden) return;
    const index = this.geometry.indexOfKey(rowKey);
    if (index < 0) {
      this.run('glide-missing', true);
      return;
    }
    this.refreshViewport(false);
    const scrollTop = this.readScrollTop();
    let fromScreenY = this.contentTop + this.geometry.offset(index) - scrollTop;
    // A glide covers at most one viewport: jump to that distance first.
    const limit = this.viewportHeight;
    if (Math.abs(fromScreenY - toScreenY) > limit) {
      fromScreenY = toScreenY + Math.sign(fromScreenY - toScreenY) * limit;
    }
    this.glide = { rowKey, fromScreenY, toScreenY, startedAt: null, frame: 0, settle };
    this.run('glide-start', true);
    if (this.glide) this.glide.frame = this.host.requestFrame(this.stepGlide);
  }

  private readonly stepGlide = (time: number): void => {
    const glide = this.glide;
    if (!glide || this.disposed) return;
    glide.startedAt ??= time;
    this.lastFrameTime = time;
    const progress = this.glideProgress(glide, time);
    this.run('glide', true);
    if (this.glide !== glide) return;
    if (progress < 1) {
      glide.frame = this.host.requestFrame(this.stepGlide);
      return;
    }
    this.glide = null;
    if (this.intent.kind === glide.settle.kind) this.run('glide-end', true);
  };

  private cancelGlide(): void {
    const glide = this.glide;
    if (!glide) return;
    this.host.cancelFrame(glide.frame);
    this.glide = null;
  }
}

import { MentionPreparation } from './mention-preparation';
import {
  type CollectionItem,
  composeRefs,
  createContext,
  type Direction,
  type HighlightingDirection,
  Primitive,
  useCollection,
  useControllableState,
  useDirection,
  useFilterStore,
  useFormControl,
  useId,
  useListHighlighting,
  VisuallyHiddenInput,
} from '@diceui/shared';
import type { VirtualElement } from '@floating-ui/react';
import * as React from 'react';
import type { ContentElement } from './mention-content';
import {
  applyMentionSplice,
  applyTextEditToMentions,
  areMentionsEqual,
  getMentionValuesFromMentions,
  resolveMentionInsertPrefix,
  type MentionSplice,
} from './mention-input-core';
import type { ComposerSpliceEdit, ComposerTransaction } from './composer-document';
import {
  getComposerSelection,
  getComposerText,
  type ComposerInputElement as InputElement,
} from './composer-input';
import type { ItemElement } from './mention-item';

function getDataState(open: boolean) {
  return open ? 'open' : 'closed';
}

/** Stable empty list for the range-less splice run; never mutated. */
const EMPTY_MENTIONS: Mention[] = [];

const ROOT_NAME = 'MentionRoot';

type RootElement = React.ElementRef<typeof Primitive.div>;

interface ItemData {
  label: string;
  value: string;
  disabled: boolean;
  onMentionSelect?: () => void;
  /** Resolve an opaque payload before changing any text or range. Null cancels. */
  onMentionPrepare?: MentionPrepare;
  /** Called synchronously when this item is used as a navigation step. */
  onMentionNavigate?: () => void;

  /**
   * Literal text written into the input when this item is committed.
   *
   * It replaces the whole span from the trigger character to the caret, so it
   * must carry its own leading marker (`@src/foo.ts`, `#123`). Defaults to
   * `${trigger}${label}`.
   */
  insertText?: string;

  /**
   * Marks the item as a navigation step rather than a mention: selecting it
   * rewrites the trigger span to this text and keeps the menu open, without
   * recording a mention range or a selected value. Used to descend into a
   * directory (`@src/`) or into a mention category (`@issue:`).
   *
   * Like `insertText`, it replaces the span from the trigger and carries its
   * own leading marker.
   */
  navigateText?: string;

  /** Mention kind recorded on the committed range. Defaults to `mention`. */
  kind?: MentionKind;
}

/**
 * `pasted_text` is the one kind the primitive itself branches on — an external
 * range it renders but never owns. Everything else is an opaque tag the menu
 * chooses, recorded on the range and echoed as `data-mention-kind`, so adding a
 * mention category does not touch this file.
 */
type MentionKind = 'mention' | 'pasted_text' | (string & {});

interface Mention extends Omit<ItemData, 'label' | 'disabled'> {
  start: number;
  end: number;
  kind?: MentionKind;
  /** Optional immutable opaque payload retained on the Lexical node across undo/redo. */
  readonly meta?: unknown;
}

export type PreparedMention = {
  text: string;
  /** Ordinary ranges relative to the inserted text; no range wraps the whole result. */
  mentions: Mention[];
};
export type MentionPrepare = (request: {
  signal: AbortSignal;
  generation: number;
  text: string;
  start: number;
  end: number;
}) => Promise<PreparedMention | null>;

/** The custom view of an atomic node; the editor owns its canonical text. */
interface MentionChip {
  icon?: React.ReactNode;
  /** Optional custom display label replacing the delimiter-trimmed canonical slice. */
  label?: React.ReactNode;
  /** Optional muted secondary metadata rendered after the label. */
  trailing?: React.ReactNode;
  className?: string;
  /** Canonical prefix omitted from the visible label. @default 1 */
  textPrefixLength?: number;
  /** Canonical suffix omitted from the visible label. @default 0 */
  textSuffixLength?: number;
}

/**
 * Resolves the chip for a range, or `null` to keep the plain highlight. Product
 * code owns this: the primitive never learns which kinds look like chips.
 */
type MentionChipResolver = (
  mention: Mention,
  /** The canonical text, including any delimiters omitted by the view. */
  text: string
) => MentionChip | null | undefined;

/**
 * A mention written by something other than the menu.
 *
 * The menu is not the only way a mention is born — a drop, or any other gesture
 * that happens outside the input, has to produce the SAME artefact: text plus a
 * committed range. Nothing downstream reconstructs a range from text, so a
 * caller that only appends text writes a mention that silently stops being one.
 *
 * `prefix`/`suffix` are written into the text but stay outside the range, which
 * is how a caller adds separating whitespace without widening the mention.
 */
interface MentionInsertRequest {
  /** Exactly what the committed range covers, marker included (`@fix-ci`). */
  text: string;
  /** Payload recorded on the range. */
  value: string;
  kind?: MentionKind;
  /** Optional immutable opaque payload retained on the committed node across undo/redo. */
  readonly meta?: unknown;
  /** Insertion index. @default end of the current value */
  at?: number;
  /**
   * End of the text replaced by this insert. Defaults to `at` (pure insert).
   * Paste over a selection sets this to the selection end.
   */
  replaceEnd?: number;
  /**
   * Prefix a single space unless the text already ends in whitespace (or the
   * insert lands at the very start). Resolved against the input's own value, so
   * a caller holding a stale copy of it cannot glue the mention to the previous
   * word.
   */
  separate?: boolean;
  /** Literal text written before the range and outside it. */
  prefix?: string;
  suffix?: string;
  /**
   * Ranges relative to `text` for prepared content (a Prompt Shortcut body).
   * When set, `text` is not one mention: these ranges are recorded instead and
   * `value` is unused, matching a menu commit of a `PreparedMention`.
   */
  mentions?: Mention[];
  /** Whether to move focus to the editor after inserting. @default true */
  focus?: boolean;
  /** History grouping for single-request edits. @default 'push' */
  history?: 'push' | 'merge';
}

type TransactionDispatcher = (
  tx: ComposerTransaction,
  options?: { suppressMenuUpdate?: boolean }
) => boolean;

interface MentionContextValue {
  value: string[];
  onValueChange: React.Dispatch<React.SetStateAction<string[] | undefined>>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inputValue: string;
  onInputValueChange: (value: string) => void;
  cancelMentionPreparation: () => void;
  virtualAnchor: VirtualElement | null;
  onVirtualAnchorChange: (element: VirtualElement | null) => void;
  triggers: string[];
  trigger: string;
  onTriggerChange: (character: string) => void;
  getEnabledItems: () => CollectionItem<ItemElement, ItemData>[];
  onItemRegister: (item: CollectionItem<ItemElement, ItemData>) => void;
  filterStore: {
    search: string;
    itemCount: number;
    items: Map<string, number>;
  };
  onFilter?: (options: string[], term: string) => string[];
  onItemsFilter: () => void;
  getIsItemVisible: (value: string) => boolean;
  highlightedItem: CollectionItem<ItemElement, ItemData> | null;
  onHighlightedItemChange: (item: CollectionItem<ItemElement, ItemData> | null) => void;
  onHighlightMove: (direction: HighlightingDirection) => void;
  mentions: Mention[];
  onMentionsChange: React.Dispatch<React.SetStateAction<Mention[]>>;
  onMentionAdd: (value: string, triggerIndex: number, options?: { commit?: boolean }) => void;
  /**
   * Write one or a batch of mentions outside the menu, and take focus.
   * Batch insertion indices refer to the text after preceding entries.
   *
   * Product-neutral by construction: the caller supplies the text, the payload,
   * and the kind, so reaching this from a new mention category does not touch
   * this package.
   */
  onMentionInsert: (request: MentionInsertRequest | MentionInsertRequest[]) => void;
  /** Replace `[start, end)` with plain text inside the editor's single undo stack. */
  onReplaceRange: (
    start: number,
    end: number,
    text: string,
    options?: { history?: 'push' | 'merge'; focus?: boolean }
  ) => boolean;
  /** Hydrate existing tokens into mention nodes without clearing undo history. */
  onHydrateMentions: (
    expectedText: string,
    mentions: readonly Mention[],
    values: readonly string[]
  ) => boolean;
  /** Registered by `MentionInput` so root commands run as native Lexical transactions. */
  registerTransactionDispatcher: (dispatcher: TransactionDispatcher | null) => () => void;
  /**
   * Step one drill-down level back toward the bare trigger (or use a
   * caller-registered back-target resolver when `allowResolver` is set).
   * Pass `fallbackToTrigger: false` to return false instead of falling back to
   * the bare trigger when neither the drill-down stack nor the resolver matches.
   */
  onNavigateBack: (options?: { allowResolver?: boolean; fallbackToTrigger?: boolean }) => boolean;
  /** Register a product-owned back-target resolver (e.g. `@` file path fallback). */
  registerNavigateBackResolver: (
    resolver: ((span: { trigger: string; search: string }) => string | null) | null
  ) => () => void;
  onMentionClick?: (mention: Mention) => void;
  getMentionChip?: MentionChipResolver;

  dir: Direction;
  disabled: boolean;
  exactMatch: boolean;
  loop: boolean;
  modal: boolean;
  readonly: boolean;
  inputRef: React.RefObject<InputElement | null>;
  listRef: React.RefObject<ContentElement | null>;
  inputId: string;
  labelId: string;
  listId: string;
}

const [MentionProvider, useMentionContext] = createContext<MentionContextValue>(ROOT_NAME);

interface MentionRootProps extends Omit<
  React.ComponentPropsWithoutRef<typeof Primitive.div>,
  'value' | 'defaultValue'
> {
  /** The currently selected value. */
  value?: string[];

  /** The default selected value. */
  defaultValue?: string[];

  /** Event handler called when a mention item is selected. */
  onValueChange?: (value: string[]) => void;

  /** Whether the mention menu is open. */
  open?: boolean;

  /** The default open state. */
  defaultOpen?: boolean;

  /** Event handler called when the open state changes. */
  onOpenChange?: (open: boolean) => void;

  /** The current input value. */
  inputValue?: string;

  /** Event handler called when the input value changes. */
  onInputValueChange?: (value: string) => void;

  /** Controlled mention ranges rendered inside the input. */
  mentions?: Mention[];

  /** The default mention ranges rendered inside the input. */
  defaultMentions?: Mention[];

  /** Event handler called when mention ranges change. */
  onMentionsChange?: (mentions: Mention[]) => void;

  /** Event handler called when a rendered mention range is clicked. */
  onMentionClick?: (mention: Mention) => void;

  /**
   * Resolves the chip decoration for a rendered range. Ranges without a chip
   * keep the plain inline highlight.
   */
  getMentionChip?: MentionChipResolver;

  /**
   * Characters that activate the mention menu when typed.
   *
   * When provided, the mention menu can be triggered by any of these characters.
   * The active trigger is exposed via `trigger` in context and is updated based on cursor position.
   */
  triggers?: string[];

  /** The character that activates the mention menu when typed. */
  trigger?: string;

  /** The direction the mention should open. */
  dir?: Direction;

  /** Whether the mention is disabled. */
  disabled?: boolean;

  /**
   * Event handler called when the filter is applied.
   * Can be used to prevent the default filtering behavior.
   */
  onFilter?: (options: string[], term: string) => string[];

  /**
   * Whether the mention menu should automatically close when filtering yields 0 results.
   * @default true
   */
  autoCloseOnEmpty?: boolean;

  /**
   * Whether the mention uses exact string matching or fuzzy matching.
   * When onFilter is provided, this prop is ignored.
   * @default false
   */
  exactMatch?: boolean;

  /**
   * Whether the mention loops through items.
   * @default false
   */
  loop?: boolean;

  /**
   * Whether the mention is modal.
   * @default false
   */
  modal?: boolean;

  /**
   * Whether the mention is read-only.
   * @default false
   */
  readonly?: boolean;

  /**
   * Whether the mention is required in a form context.
   * @default false
   */
  required?: boolean;

  /** The name of the mention for form submission. */
  name?: string;
}

/**
 * A functional setter whose `prev` is the last value *written*, not the last
 * value rendered.
 *
 * `useControllableState` resolves an updater against the controlled prop, and
 * that prop only moves when the owner re-renders. So two updates in one commit
 * — the hydrators, which all run their effects in the same flush — each see the
 * pre-flush value, and the last one silently replaces the others instead of
 * merging with them. A draft holding a `@file` and an `@session` came back from
 * a remount with whichever hydrator happened to render last.
 *
 * The ref carries the pending value across that gap and is re-synced from the
 * rendered value on every render, so an owner that rejects or rewrites an
 * update still wins the next frame.
 */
function useFlushConsistentState<T>(
  current: T,
  setState: (next: T) => void
): React.Dispatch<React.SetStateAction<T>> {
  const pendingRef = React.useRef(current);
  pendingRef.current = current;
  return React.useCallback(
    (next) => {
      const resolved =
        typeof next === 'function' ? (next as (prev: T) => T)(pendingRef.current) : next;
      pendingRef.current = resolved;
      setState(resolved);
    },
    [setState]
  );
}

const MentionRoot = React.forwardRef<RootElement, MentionRootProps>((props, forwardedRef) => {
  const {
    children,
    open: openProp,
    defaultOpen = false,
    onOpenChange: onOpenChangeProp,
    inputValue: inputValueProp,
    onInputValueChange,
    mentions: mentionsProp,
    defaultMentions = [],
    onMentionsChange: onMentionsChangeProp,
    onMentionClick,
    getMentionChip,
    value: valueProp,
    defaultValue,
    onValueChange,
    onFilter,
    autoCloseOnEmpty = true,
    triggers: triggersProp,
    trigger: triggerProp = '@',
    dir: dirProp,
    disabled = false,
    exactMatch = false,
    loop = false,
    modal = false,
    readonly = false,
    required = false,
    name,
    ...rootProps
  } = props;

  const listRef = React.useRef<ContentElement | null>(null);
  const inputRef = React.useRef<InputElement | null>(null);

  const inputId = useId();
  const labelId = useId();
  const listId = useId();

  const { collectionRef, itemMap, getItems, onItemRegister } = useCollection<
    ItemElement,
    ItemData
  >();
  const { isFormControl, onTriggerChange } = useFormControl<RootElement>();
  const rootNodeRef = React.useRef<RootElement | null>(null);
  const onFormControlTriggerChangeRef = React.useRef(onTriggerChange);
  onFormControlTriggerChangeRef.current = onTriggerChange;
  const handleRootRef = React.useCallback((node: RootElement | null) => {
    if (rootNodeRef.current === node) return;
    rootNodeRef.current = node;
    onFormControlTriggerChangeRef.current(node);
  }, []);
  const composedRef = React.useMemo(
    () => composeRefs(forwardedRef, collectionRef, handleRootRef),
    [forwardedRef, collectionRef, handleRootRef]
  );

  const dir = useDirection(dirProp);
  const [open = false, setOpen] = useControllableState({
    prop: openProp,
    defaultProp: defaultOpen,
    onChange: onOpenChangeProp,
  });
  const [value = [], setValueState] = useControllableState({
    prop: valueProp,
    defaultProp: defaultValue,
    onChange: onValueChange,
  });
  const setValue = useFlushConsistentState<string[] | undefined>(value, setValueState);
  const preparation = React.useRef(new MentionPreparation()).current;
  React.useEffect(() => () => preparation.cancel(), [preparation]);
  const observedInput = React.useRef({ inputValueProp, disabled, readonly });
  if (
    observedInput.current.inputValueProp !== inputValueProp ||
    observedInput.current.disabled !== disabled ||
    observedInput.current.readonly !== readonly
  ) {
    preparation.cancel();
    observedInput.current = { inputValueProp, disabled, readonly };
  }
  const [inputValue = '', setInputValueState] = useControllableState({
    prop: inputValueProp,
    defaultProp: '',
    onChange: onInputValueChange,
  });
  const setInputValue = React.useCallback(
    (next: string) => {
      preparation.cancel();
      setInputValueState(next);
    },
    [preparation, setInputValueState]
  );
  const triggers = React.useMemo(() => {
    const provided = triggersProp ?? [triggerProp];
    const unique = Array.from(new Set((provided ?? []).filter(Boolean)));
    if (unique.length > 0 && !unique.includes(triggerProp)) unique.unshift(triggerProp);
    return unique;
  }, [triggersProp, triggerProp]);

  const [trigger, setTrigger] = React.useState<MentionContextValue['trigger']>(
    triggers.includes(triggerProp) ? triggerProp : (triggers[0] ?? triggerProp)
  );

  React.useEffect(() => {
    if (triggers.length === 0) {
      if (trigger !== triggerProp) {
        setTrigger(triggerProp);
      }
      return;
    }
    if (!triggers.includes(trigger)) {
      setTrigger(triggers[0] ?? triggerProp);
    }
  }, [trigger, triggerProp, triggers]);

  const [virtualAnchor, setVirtualAnchor] = React.useState<VirtualElement | null>(null);
  const [highlightedItem, setHighlightedItem] = React.useState<CollectionItem<
    ItemElement,
    ItemData
  > | null>(null);
  const [mentionsState = [], setMentionsState] = useControllableState({
    prop: mentionsProp,
    defaultProp: defaultMentions,
    onChange: onMentionsChangeProp,
  });
  const mentions = mentionsState ?? EMPTY_MENTIONS;
  const setMentions = useFlushConsistentState(mentions, setMentionsState);
  const transactionDispatcherRef = React.useRef<TransactionDispatcher | null>(null);
  const registerTransactionDispatcher = React.useCallback(
    (dispatcher: TransactionDispatcher | null) => {
      transactionDispatcherRef.current = dispatcher;
      return () => {
        if (transactionDispatcherRef.current === dispatcher) {
          transactionDispatcherRef.current = null;
        }
      };
    },
    []
  );

  const { filterStore, onItemsFilter, getIsItemVisible } = useFilterStore({
    itemMap,
    onFilter,
    exactMatch,
    // Menus rank and slice their own candidates before rendering them, so the
    // built-in scorer must not decide visibility on top of that. Left on, it
    // matched the search term against each item's `value`, which hid every row
    // whose payload happened not to contain the term — an issue row (`#3312`)
    // under a text query — and a hidden row renders null, so its collection
    // entry lost its node and arrow-key movement stopped at the first group.
    manualFiltering: true,
    onCallback: (itemCount) => {
      if (autoCloseOnEmpty && itemCount === 0) {
        // Close the menu if no items match the filter
        setOpen(false);
        setHighlightedItem(null);
        setVirtualAnchor(null);
      }
    },
  });

  const getEnabledItems = React.useCallback(() => {
    return getItems().filter((item) => !item.disabled);
  }, [getItems]);

  const highlightedItemRef = React.useRef(highlightedItem);
  highlightedItemRef.current = highlightedItem;
  const openRef = React.useRef(open);
  openRef.current = open;
  const openHighlightFrameRef = React.useRef<number | null>(null);
  // Stack of previous trigger spans pushed on each navigation drill-down so
  // ArrowLeft and the Back button undo nested steps without learning product syntax.
  const navStackRef = React.useRef<Array<{ prevSpan: string; nextSpan: string }>>([]);
  const navigateBackResolverRef = React.useRef<
    ((span: { trigger: string; search: string }) => string | null) | null
  >(null);

  const cancelOpenHighlightFrame = React.useCallback(() => {
    if (openHighlightFrameRef.current !== null) {
      cancelAnimationFrame(openHighlightFrameRef.current);
      openHighlightFrameRef.current = null;
    }
  }, []);

  const registerNavigateBackResolver = React.useCallback(
    (resolver: ((span: { trigger: string; search: string }) => string | null) | null) => {
      navigateBackResolverRef.current = resolver;
      return () => {
        if (navigateBackResolverRef.current === resolver) {
          navigateBackResolverRef.current = null;
        }
      };
    },
    []
  );

  // Clear navigation history and cancel any pending open-highlight rAF on every
  // close path (controlled `open={false}`, `autoCloseOnEmpty`, undo/redo, Escape).
  React.useEffect(() => {
    if (!open) {
      navStackRef.current = [];
      cancelOpenHighlightFrame();
    }
  }, [cancelOpenHighlightFrame, open]);

  React.useEffect(() => cancelOpenHighlightFrame, [cancelOpenHighlightFrame]);

  const onOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        preparation.cancel();
        navStackRef.current = [];
        cancelOpenHighlightFrame();
      }
      if (nextOpen && filterStore.search && filterStore.itemCount === 0) {
        return;
      }
      setOpen(nextOpen);
      if (nextOpen) {
        cancelOpenHighlightFrame();
        openHighlightFrameRef.current = requestAnimationFrame(() => {
          openHighlightFrameRef.current = null;
          if (!openRef.current) return;
          const items = getEnabledItems();
          // Preserve an already-valid highlight (such as a category restored
          // on back navigation); only default to row 0 when nothing valid is active.
          const current = highlightedItemRef.current;
          if (
            current &&
            current.ref.current !== null &&
            items.some(
              (item) => item.value === current.value && item.ref.current === current.ref.current
            )
          ) {
            return;
          }
          const firstItem = items[0] ?? null;
          setHighlightedItem(firstItem);
        });
      } else {
        setHighlightedItem(null);
        setVirtualAnchor(null);
      }
    },
    [cancelOpenHighlightFrame, setOpen, getEnabledItems, filterStore, preparation]
  );

  const { onHighlightMove } = useListHighlighting({
    highlightedItem,
    onHighlightedItemChange: setHighlightedItem,
    getItems: React.useCallback(() => {
      return getItems().filter((item) => !item.disabled && getIsItemVisible(item.value));
    }, [getItems, getIsItemVisible]),
    getIsItemSelected: (item) => value.includes(item.value),
    loop,
  });

  const onMentionAdd = React.useCallback(
    (payloadValue: string, triggerIndex: number, options?: { commit?: boolean }) => {
      const input = inputRef.current;

      const selectedItem = getItems().find((item) => item.value === payloadValue);
      // A disabled registered item must not fall through to free-form insertion.
      if (selectedItem?.disabled) return;
      // A navigation item rewrites the trigger span and keeps the menu open
      // instead of committing. `commit` overrides it, so pressing Enter on a
      // candidate the user already typed out inserts it for real.
      const navigateText = options?.commit ? undefined : selectedItem?.navigateText;
      const isNavigating = navigateText !== undefined;
      // `navigateText`/`insertText` replace everything from the trigger to the
      // caret and carry their own marker; the fallback re-derives it from the
      // active trigger.
      const mentionText =
        navigateText ??
        selectedItem?.insertText ??
        `${trigger}${selectedItem?.label ?? payloadValue}`;
      const sourceValue = input ? getComposerText(input) : inputValue;
      const insertionPoint = input ? getComposerSelection(input).start : triggerIndex;
      const commit = (prepared: PreparedMention | null = null) => {
        const committedValue = payloadValue;
        const suffix = isNavigating || prepared ? '' : ' ';
        const text = prepared?.text ?? mentionText;
        const commitRange = !isNavigating && !prepared;

        const dispatched = transactionDispatcherRef.current?.(
          {
            kind: 'splice',
            replaceStart: triggerIndex,
            replaceEnd: insertionPoint,
            text,
            suffix,
            commitMention: commitRange
              ? { value: committedValue, kind: selectedItem?.kind }
              : undefined,
            mentions: prepared?.mentions,
            history: 'push',
          },
          { suppressMenuUpdate: true }
        );

        if (!dispatched) {
          const splice: MentionSplice = {
            replaceStart: triggerIndex,
            replaceEnd: insertionPoint,
            text,
            suffix,
            value: committedValue,
            kind: selectedItem?.kind,
            commitRange,
            mentions: prepared?.mentions,
          };
          const { value: newValue } = applyMentionSplice(sourceValue, EMPTY_MENTIONS, splice);
          setMentions((prev) => applyMentionSplice(sourceValue, prev, splice).mentions);
          setInputValue(newValue);
          if (!isNavigating) {
            setValue((prev) => {
              const next = [...(prev ?? [])];
              for (const insertedValue of prepared
                ? prepared.mentions.map((mention) => mention.value)
                : [committedValue]) {
                if (!next.includes(insertedValue)) next.push(insertedValue);
              }
              return next;
            });
          }
        }

        if (isNavigating) {
          // Start work required by the destination before React commits the
          // rewritten trigger text. View-derived activation remains as a fallback
          // for typed/pasted navigation prefixes and direct triggers.
          selectedItem?.onMentionNavigate?.();
          const prevSpan = sourceValue.slice(triggerIndex, insertionPoint);
          if (prevSpan !== mentionText) {
            navStackRef.current.push({ prevSpan, nextSpan: mentionText });
          }
          // Keep the filter in step with what now sits between the trigger and the
          // caret, so the menu re-filters for the level we just descended into.
          filterStore.search = mentionText.startsWith(trigger)
            ? mentionText.slice(trigger.length)
            : mentionText;
          setOpen(true);
          setHighlightedItem(null);
          requestAnimationFrame(() => onItemsFilter());
        } else {
          selectedItem?.onMentionSelect?.();
          navStackRef.current = [];
          setOpen(false);
          setHighlightedItem(null);
          filterStore.search = '';
        }
      };
      if (!isNavigating && selectedItem?.onMentionPrepare) {
        if (disabled || readonly) return;
        const ticket = preparation.begin();
        // Refocusing a touch-blurred input may have closed the query briefly.
        // Keep the selected row's loading/error state visible while preparing.
        setOpen(true);
        void selectedItem
          .onMentionPrepare({
            signal: ticket.signal,
            generation: ticket.generation,
            text: sourceValue,
            start: triggerIndex,
            end: insertionPoint,
          })
          .then((prepared) => {
            if (ticket.isCurrent() && prepared) commit(prepared);
          })
          .catch(() => {
            // The source owns error/retry presentation. Failure never inserts a range.
          });
        return;
      }
      commit();
      return;
    },
    [
      trigger,
      preparation,
      disabled,
      readonly,
      setInputValue,
      setMentions,
      setValue,
      setOpen,
      inputValue,
      getItems,
      filterStore,
      onItemsFilter,
    ]
  );

  const onMentionInsert = React.useCallback(
    (request: MentionInsertRequest | MentionInsertRequest[]) => {
      const requests = Array.isArray(request) ? request : [request];
      if (requests.length === 0) return;
      const input = inputRef.current;
      const shouldFocus = requests.every((entry) => entry.focus !== false);
      const historyMode =
        requests.length === 1 && requests[0]?.history === 'merge' ? 'merge' : 'push';

      const edits: ComposerSpliceEdit[] = requests.map((entry) => ({
        replaceStart: entry.at,
        replaceEnd: entry.replaceEnd,
        separate: entry.separate,
        prefix: entry.prefix,
        text: entry.text,
        suffix: entry.suffix,
        commitMention: entry.mentions
          ? undefined
          : {
              value: entry.value,
              kind: entry.kind,
              ...(entry.meta === undefined ? {} : { meta: entry.meta }),
            },
        mentions: entry.mentions,
      }));

      const dispatched = transactionDispatcherRef.current?.(
        edits.length === 1
          ? { kind: 'splice', ...edits[0]!, history: historyMode }
          : { kind: 'batch-splice', splices: edits, history: 'push' },
        { suppressMenuUpdate: true }
      );

      if (!dispatched) {
        const sourceValue = input ? getComposerText(input) : inputValue;
        const applyRequests = (initialMentions: Mention[]) => {
          let result = { value: sourceValue, mentions: initialMentions, caret: sourceValue.length };
          for (const entry of requests) {
            const at = Math.max(0, Math.min(result.value.length, entry.at ?? result.value.length));
            const replaceEnd = Math.max(at, Math.min(result.value.length, entry.replaceEnd ?? at));
            result = applyMentionSplice(result.value, result.mentions, {
              replaceStart: at,
              replaceEnd,
              prefix: `${resolveMentionInsertPrefix(result.value, at, entry.separate)}${entry.prefix ?? ''}`,
              text: entry.text,
              suffix: entry.suffix,
              value: entry.value,
              kind: entry.kind,
              meta: entry.meta,
              commitRange: !entry.mentions,
              mentions: entry.mentions,
            });
          }
          return result;
        };

        const { value: newValue } = applyRequests(EMPTY_MENTIONS);
        setMentions((prev) => applyRequests(prev).mentions);
        setInputValue(newValue);
        setValue((prev) => {
          const next = [...(prev ?? [])];
          for (const entry of requests) {
            for (const inserted of entry.mentions?.map((mention) => mention.value) ?? [
              entry.value,
            ]) {
              if (!next.includes(inserted)) next.push(inserted);
            }
          }
          return next;
        });
      }

      // An open menu was anchored to a trigger span that just moved, and the
      // caret is no longer in it. Same teardown a commit does.
      setOpen(false);
      setHighlightedItem(null);
      navStackRef.current = [];
      filterStore.search = '';
      if (shouldFocus) {
        // The gesture that inserts this happened outside the input (a drop, a
        // toolbar action), so the caret restoration above lands on an input the
        // user is not in. Typing is the expected next step, so take focus.
        input?.focus({ preventScroll: true });
      }
    },
    [filterStore, inputValue, setInputValue, setMentions, setOpen, setValue]
  );

  const onReplaceRange = React.useCallback(
    (
      start: number,
      end: number,
      text: string,
      options?: { history?: 'push' | 'merge'; focus?: boolean }
    ) => {
      if (disabled || readonly) return false;
      const input = inputRef.current;
      const dispatched = transactionDispatcherRef.current?.({
        kind: 'splice',
        replaceStart: start,
        replaceEnd: end,
        text,
        history: options?.history ?? 'push',
      });
      if (!dispatched) {
        const sourceValue = input ? getComposerText(input) : inputValue;
        const safeStart = Math.max(0, Math.min(sourceValue.length, start));
        const safeEnd = Math.max(safeStart, Math.min(sourceValue.length, end));
        const nextValue = `${sourceValue.slice(0, safeStart)}${text}${sourceValue.slice(safeEnd)}`;
        const delta = text.length - (safeEnd - safeStart);
        let updatedMentions: Mention[] | null = null;
        setMentions((prev) => {
          const next = applyTextEditToMentions(prev, safeStart, safeEnd, delta);
          if (areMentionsEqual(prev, next)) return prev;
          updatedMentions = next;
          return next;
        });
        if (updatedMentions !== null) {
          setValue(getMentionValuesFromMentions(updatedMentions));
        }
        setInputValue(nextValue);
      }
      if (options?.focus) {
        input?.focus({ preventScroll: true });
      }
      return true;
    },
    [disabled, inputValue, readonly, setInputValue, setMentions, setValue]
  );

  const onHydrateMentions = React.useCallback(
    (
      expectedText: string,
      hydratedMentions: readonly Mention[],
      hydratedValues: readonly string[]
    ) => {
      if (hydratedMentions.length === 0) return true;
      if (transactionDispatcherRef.current) {
        return transactionDispatcherRef.current(
          {
            kind: 'hydrate-mentions',
            expectedText,
            mentions: hydratedMentions,
          },
          { suppressMenuUpdate: true }
        );
      }
      const input = inputRef.current;
      const currentText = input ? getComposerText(input) : inputValue;
      if (currentText !== expectedText) return false;
      setMentions((prev) => {
        const kept = [...prev];
        const covers = (start: number, end: number) =>
          kept.some((range) => start < range.end && end > range.start);
        for (const mention of [...hydratedMentions].sort((a, b) => a.start - b.start)) {
          if (mention.end <= mention.start || mention.end > currentText.length) continue;
          if (covers(mention.start, mention.end)) continue;
          kept.push(mention);
        }
        return kept.sort((a, b) => a.start - b.start);
      });
      setValue((prev) => Array.from(new Set([...(prev ?? []), ...hydratedValues])));
      return true;
    },
    [inputValue, setMentions, setValue]
  );

  const onNavigateBack = React.useCallback(
    (options?: { allowResolver?: boolean; fallbackToTrigger?: boolean }) => {
      const input = inputRef.current;
      if (!input) return false;
      const text = getComposerText(input);
      const caretPosition = getComposerSelection(input).start;
      const triggerIndex = text.lastIndexOf(trigger, caretPosition);
      if (triggerIndex === -1) return false;

      const currentSpan = text.slice(triggerIndex, caretPosition);
      const currentSearch = currentSpan.slice(trigger.length);
      let replacement: string | null = null;

      // Prefer undoing the exact recorded drill-down step when returning from
      // the span we navigated into; otherwise consult the caller's resolver if opted in.
      const matchedIndex = navStackRef.current.findLastIndex(
        (entry) => entry.nextSpan === currentSpan
      );
      if (matchedIndex !== -1) {
        replacement = navStackRef.current[matchedIndex]!.prevSpan;
        navStackRef.current.length = matchedIndex;
      } else {
        if (options?.allowResolver) {
          replacement =
            navigateBackResolverRef.current?.({ trigger, search: currentSearch }) ?? null;
        }
        if (replacement === null) {
          if (options?.fallbackToTrigger === false) return false;
          replacement = trigger;
        }
        navStackRef.current.length = 0;
      }

      const dispatched = transactionDispatcherRef.current?.(
        {
          kind: 'splice',
          replaceStart: triggerIndex,
          replaceEnd: caretPosition,
          text: replacement,
          suffix: '',
          history: 'push',
        },
        { suppressMenuUpdate: true }
      );
      if (!dispatched) {
        const splice: MentionSplice = {
          replaceStart: triggerIndex,
          replaceEnd: caretPosition,
          text: replacement,
          suffix: '',
          value: '',
          commitRange: false,
        };
        const { value: nextValue } = applyMentionSplice(text, EMPTY_MENTIONS, splice);
        let updatedMentions: Mention[] | null = null;
        setMentions((prev) => {
          const nextMentions = applyMentionSplice(text, prev, splice).mentions;
          if (areMentionsEqual(prev, nextMentions)) return prev;
          updatedMentions = nextMentions;
          return nextMentions;
        });
        if (updatedMentions !== null) {
          setValue(getMentionValuesFromMentions(updatedMentions));
        }
        setInputValue(nextValue);
      }
      filterStore.search = replacement.startsWith(trigger)
        ? replacement.slice(trigger.length)
        : replacement;
      setHighlightedItem(null);
      requestAnimationFrame(() => onItemsFilter());
      return true;
    },
    [filterStore, onItemsFilter, setInputValue, setMentions, setValue, trigger]
  );

  return (
    <MentionProvider
      open={open}
      onOpenChange={onOpenChange}
      inputValue={inputValue}
      onInputValueChange={setInputValue}
      cancelMentionPreparation={preparation.cancel}
      value={value}
      onValueChange={setValue}
      virtualAnchor={virtualAnchor}
      onVirtualAnchorChange={setVirtualAnchor}
      triggers={triggers}
      trigger={trigger}
      onTriggerChange={setTrigger}
      getEnabledItems={getEnabledItems}
      onItemRegister={onItemRegister}
      filterStore={filterStore}
      onFilter={onFilter}
      onItemsFilter={onItemsFilter}
      getIsItemVisible={getIsItemVisible}
      highlightedItem={highlightedItem}
      onHighlightedItemChange={setHighlightedItem}
      onHighlightMove={onHighlightMove}
      mentions={mentions}
      onMentionsChange={setMentions}
      onMentionAdd={onMentionAdd}
      onMentionInsert={onMentionInsert}
      onReplaceRange={onReplaceRange}
      onHydrateMentions={onHydrateMentions}
      registerTransactionDispatcher={registerTransactionDispatcher}
      onNavigateBack={onNavigateBack}
      registerNavigateBackResolver={registerNavigateBackResolver}
      onMentionClick={onMentionClick}
      getMentionChip={getMentionChip}
      dir={dir}
      disabled={disabled}
      exactMatch={exactMatch}
      loop={loop}
      modal={modal}
      readonly={readonly}
      inputRef={inputRef}
      listRef={listRef}
      inputId={inputId}
      labelId={labelId}
      listId={listId}
    >
      <Primitive.div ref={composedRef} {...rootProps}>
        {children}
        {isFormControl && name && (
          <VisuallyHiddenInput
            type="hidden"
            control={collectionRef.current}
            name={name}
            value={value}
            disabled={disabled}
            readOnly={readonly}
            required={required}
          />
        )}
      </Primitive.div>
    </MentionProvider>
  );
});

MentionRoot.displayName = ROOT_NAME;

const Root = MentionRoot;

export { MentionRoot, Root, getDataState, useMentionContext };

export type {
  ItemData,
  Mention,
  MentionChip,
  MentionChipResolver,
  MentionInsertRequest,
  MentionKind,
  MentionRootProps,
};

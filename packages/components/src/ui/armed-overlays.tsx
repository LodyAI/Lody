import * as React from 'react';
import { ContextMenu as UiContextMenu } from '@lody/ui/context-menu';
import { Menu as UiMenu } from '@lody/ui/menu';
import { Popover as UiPopover } from '@lody/ui/popover';
import { Tooltip as UiTooltip } from '@lody/ui/tooltip';
import { InteractionArmedProvider, useInteractionArmed } from './interaction-arm';

/**
 * `@lody/ui`'s `Tooltip`, `Popover`, `Menu` and `ContextMenu` for surfaces inside an
 * `useInteractionArm` boundary (conversation rows). Armed, each part is the
 * package's own. Unarmed, a root renders only its children, a trigger renders
 * the element Base UI would have rendered (its `render` element or default tag,
 * with the caller's props) and content renders nothing, so a closed overlay
 * costs a row nothing until the pointer or focus reaches it.
 *
 * Outside a boundary the context is armed and these are the package's parts.
 */

/** Props a Base UI trigger consumes itself; a plain element must not receive them. */
const TRIGGER_ONLY_PROPS = [
  'closeDelay',
  'delay',
  'handle',
  'nativeButton',
  'openOnHover',
  'payload',
] as const;

/** The closed state a trigger's `className`/`style`/`render` callbacks read. */
const CLOSED_STATE = { open: false, disabled: false } as const;

type AnyProps = Record<string, unknown>;
type RenderProp =
  | React.ReactElement<AnyProps>
  | ((props: AnyProps, state: typeof CLOSED_STATE) => React.ReactElement)
  | undefined;

function composeHandlers(
  own: unknown,
  theirs: unknown
): ((...args: unknown[]) => void) | undefined {
  if (typeof own !== 'function')
    return typeof theirs === 'function' ? (theirs as never) : undefined;
  if (typeof theirs !== 'function') return own as never;
  return (...args: unknown[]) => {
    (own as (...a: unknown[]) => void)(...args);
    (theirs as (...a: unknown[]) => void)(...args);
  };
}

/**
 * Merges a trigger's props onto its `render` element the way Base UI does:
 * handlers run the trigger's first, class names join, styles spread, and the
 * trigger's own props win otherwise.
 */
function mergeTriggerProps(element: AnyProps, trigger: AnyProps): AnyProps {
  const merged: AnyProps = { ...element, ...trigger };
  for (const key of Object.keys(trigger)) {
    if (/^on[A-Z]/.test(key)) merged[key] = composeHandlers(trigger[key], element[key]);
  }
  if (element.className && trigger.className) {
    merged.className = `${String(element.className)} ${String(trigger.className)}`;
  }
  if (element.style && trigger.style) {
    merged.style = { ...(element.style as object), ...(trigger.style as object) };
  }
  if (trigger.children === undefined) merged.children = element.children;
  return merged;
}

/** The element a Base UI trigger renders, without Base UI. */
function renderPlainTrigger(
  props: AnyProps & { render?: RenderProp },
  ref: React.Ref<HTMLElement>,
  defaultTag: 'button' | 'div',
  extra?: AnyProps,
  afterClick?: (event: React.MouseEvent<HTMLElement>) => void
): React.ReactElement {
  const { render, ...rest } = props;
  const own: AnyProps = { ...rest, ref };
  for (const key of TRIGGER_ONLY_PROPS) delete own[key];
  if (typeof own.className === 'function') own.className = own.className(CLOSED_STATE);
  if (typeof own.style === 'function') own.style = own.style(CLOSED_STATE);
  if (typeof render === 'function') {
    const merged: AnyProps = { ...extra, ...own };
    if (afterClick) merged.onClick = composeHandlers(merged.onClick, afterClick);
    return render(merged, CLOSED_STATE);
  }
  if (React.isValidElement<AnyProps>(render)) {
    // Keep `extra` below `render.props` to match Base UI's armed prop precedence.
    const merged = mergeTriggerProps({ ...extra, ...render.props }, own);
    if (afterClick) merged.onClick = composeHandlers(merged.onClick, afterClick);
    return React.cloneElement(render, merged);
  }
  const Tag = defaultTag;
  const merged: AnyProps = { ...extra, ...own };
  if (afterClick) merged.onClick = composeHandlers(merged.onClick, afterClick);
  return defaultTag === 'button' ? <Tag type="button" {...merged} /> : <Tag {...merged} />;
}

/** A root opened by its owner rather than an interaction mounts for real. */
function isOwnerOpened(props: AnyProps): boolean {
  return props.open === true || props.defaultOpen === true;
}

/**
 * Lets an unarmed click-opened trigger (`Popover.Trigger`, `Menu.Trigger`)
 * forward its first click to its enclosing root so a press without prior hover
 * opens the overlay on the first click rather than swallowing it.
 */
const ArmedOpenContext = React.createContext<(() => void) | null>(null);

// Each wrapper keeps the exact type of the part it wraps.
// oxlint-disable-next-line typescript/no-explicit-any
type AnyComponent = React.ComponentType<any>;

function armedRoot<C extends AnyComponent>(
  Ui: C,
  name: string,
  options?: { openOnUnarmedClick?: boolean }
): C {
  const UiRoot = Ui as React.ComponentType<AnyProps>;
  const openOnUnarmedClick = Boolean(options?.openOnUnarmedClick);

  function ArmedRoot(props: AnyProps & { children?: React.ReactNode }) {
    const armed = useInteractionArmed();
    const [openedWhileUnarmed, setOpenedWhileUnarmed] = React.useState(false);
    const mountedInProviderRef = React.useRef(false);
    const propsRef = React.useRef(props);
    propsRef.current = props;

    const requestOpen = React.useCallback(() => {
      const current = propsRef.current;
      if (current.disabled) return;
      if (current.open !== undefined) {
        if (!current.open && typeof current.onOpenChange === 'function') {
          (current.onOpenChange as (open: boolean) => void)(true);
        }
        return;
      }
      setOpenedWhileUnarmed(true);
    }, []);

    const shouldMount = armed || isOwnerOpened(props) || openedWhileUnarmed;
    if (!shouldMount) {
      mountedInProviderRef.current = false;
      return openOnUnarmedClick ? (
        <ArmedOpenContext.Provider value={requestOpen}>{props.children}</ArmedOpenContext.Provider>
      ) : (
        <>{props.children}</>
      );
    }

    const rootProps =
      openedWhileUnarmed && props.open === undefined ? { ...props, defaultOpen: true } : props;

    // Once mounted through the unarmed-open wrapper, keep that wrapper shape
    // after the row arms so `UiRoot` never unmounts and closes the overlay.
    if (!armed || mountedInProviderRef.current) {
      mountedInProviderRef.current = true;
      return (
        <InteractionArmedProvider value>
          <UiRoot {...rootProps} />
        </InteractionArmedProvider>
      );
    }

    return <UiRoot {...rootProps} />;
  }
  ArmedRoot.displayName = `Armed${name}`;
  return ArmedRoot as unknown as C;
}

function armedContent<C extends AnyComponent>(Ui: C, name: string): C {
  const UiContent = Ui as React.ComponentType<AnyProps>;
  const ArmedContent = React.forwardRef<HTMLElement, AnyProps>((props, ref) => {
    const armed = useInteractionArmed();
    if (!armed) return null;
    return <UiContent {...props} ref={ref} />;
  });
  ArmedContent.displayName = `Armed${name}`;
  return ArmedContent as unknown as C;
}

function armedTrigger<C extends AnyComponent>(
  Ui: C,
  name: string,
  defaultTag: 'button' | 'div',
  extra?: AnyProps,
  options?: { openOnUnarmedClick?: boolean }
): C {
  const UiTrigger = Ui as React.ComponentType<AnyProps>;
  const openOnUnarmedClick = Boolean(options?.openOnUnarmedClick);

  const ArmedTrigger = React.forwardRef<HTMLElement, AnyProps>((props, ref) => {
    const armed = useInteractionArmed();
    const requestOpen = React.useContext(ArmedOpenContext);
    if (armed) return <UiTrigger {...props} ref={ref} />;
    const handleUnarmedClick =
      openOnUnarmedClick && requestOpen
        ? (event: React.MouseEvent<HTMLElement>) => {
            if (event.defaultPrevented || props.disabled) return;
            requestOpen();
          }
        : undefined;
    return renderPlainTrigger(props, ref, defaultTag, extra, handleUnarmedClick);
  });
  ArmedTrigger.displayName = `Armed${name}`;
  return ArmedTrigger as unknown as C;
}

function ArmedTooltipProvider(props: React.ComponentProps<typeof UiTooltip.Provider>) {
  const armed = useInteractionArmed();
  if (!armed) return <>{props.children}</>;
  return <UiTooltip.Provider {...props} />;
}

export const Tooltip = {
  ...UiTooltip,
  Provider: ArmedTooltipProvider,
  Root: armedRoot(UiTooltip.Root, 'TooltipRoot'),
  Trigger: armedTrigger(UiTooltip.Trigger, 'TooltipTrigger', 'button', {
    'data-armed-tooltip-trigger': '',
  }),
  Content: armedContent(UiTooltip.Content, 'TooltipContent'),
};

export const Popover = {
  ...UiPopover,
  Root: armedRoot(UiPopover.Root, 'PopoverRoot', { openOnUnarmedClick: true }),
  Trigger: armedTrigger(
    UiPopover.Trigger,
    'PopoverTrigger',
    'button',
    { 'data-popup-trigger': '' },
    { openOnUnarmedClick: true }
  ),
  Content: armedContent(UiPopover.Content, 'PopoverContent'),
};

type LazyContextMenuAnchor = {
  getBoundingClientRect: () => DOMRect;
};

type LazyContextMenuContextValue = {
  open: boolean;
  anchor: LazyContextMenuAnchor | null;
  disabled: boolean;
  openAt: (x: number, y: number) => void;
  handleOpenChange: (nextOpen: boolean) => void;
  handleOpenChangeComplete: (nextOpen: boolean) => void;
  rootPropsRef: React.RefObject<AnyProps>;
};

const LazyContextMenuContext = React.createContext<LazyContextMenuContextValue | null>(null);

function createPointAnchor(x: number, y: number): LazyContextMenuAnchor {
  const rect = {
    width: 0,
    height: 0,
    x,
    y,
    top: y,
    left: x,
    right: x,
    bottom: y,
    toJSON: () => ({}),
  };
  return { getBoundingClientRect: () => rect as DOMRect };
}

/**
 * Lazy, zero-remount `ContextMenu` for dense lists (sidebar rows, markdown
 * links). At rest it renders only a plain `onContextMenu` wrapper — never
 * mounting a Base UI `ContextMenu.Root` / `Menu.Root` and never remounting
 * `Trigger` children on hover or open. Only when `contextmenu` fires does
 * `Content` mount a real `ContextMenu.Root` anchored to the pointer
 * coordinates, then unmount it once closed.
 */
function LazyContextMenuRoot(
  props: React.ComponentProps<typeof UiContextMenu.Root>
): React.ReactElement {
  const {
    children,
    open: controlledOpen,
    defaultOpen = false,
    disabled = false,
    onOpenChange,
    onOpenChangeComplete,
    ...rest
  } = props as AnyProps & {
    children?: React.ReactNode;
    open?: boolean;
    defaultOpen?: boolean;
    disabled?: boolean;
    onOpenChange?: (open: boolean, eventDetails?: unknown) => void;
    onOpenChangeComplete?: (open: boolean) => void;
  };
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(Boolean(defaultOpen));
  const [anchor, setAnchor] = React.useState<LazyContextMenuAnchor | null>(() =>
    controlledOpen || defaultOpen ? createPointAnchor(0, 0) : null
  );
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;

  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onOpenChangeCompleteRef = React.useRef(onOpenChangeComplete);
  onOpenChangeCompleteRef.current = onOpenChangeComplete;
  const rootPropsRef = React.useRef<AnyProps>(rest);
  rootPropsRef.current = rest;

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean, eventDetails?: unknown) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(nextOpen);
      }
      onOpenChangeRef.current?.(nextOpen, eventDetails);
    },
    [controlledOpen]
  );

  const handleOpenChangeComplete = React.useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      setAnchor(null);
    }
    onOpenChangeCompleteRef.current?.(nextOpen);
  }, []);

  const openAt = React.useCallback(
    (x: number, y: number) => {
      if (disabled) return;
      setAnchor(createPointAnchor(x, y));
      handleOpenChange(true);
    },
    [disabled, handleOpenChange]
  );

  const value = React.useMemo<LazyContextMenuContextValue>(
    () => ({
      open,
      anchor,
      disabled: Boolean(disabled),
      openAt,
      handleOpenChange,
      handleOpenChangeComplete,
      rootPropsRef,
    }),
    [open, anchor, disabled, openAt, handleOpenChange, handleOpenChangeComplete]
  );

  return (
    <LazyContextMenuContext.Provider value={value}>{children}</LazyContextMenuContext.Provider>
  );
}
LazyContextMenuRoot.displayName = 'LazyContextMenuRoot';

const LazyContextMenuTrigger = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<typeof UiContextMenu.Trigger>
>(function LazyContextMenuTrigger(props, ref) {
  const ctx = React.useContext(LazyContextMenuContext);
  const { onContextMenu, ...rest } = props as AnyProps & {
    onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
  };
  const handleContextMenu = React.useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      onContextMenu?.(event);
      if (event.defaultPrevented || !ctx || ctx.disabled) return;
      // Ignore synthetic events bubbling out of portalled descendants (e.g. an open dropdown menu).
      if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
      event.preventDefault();
      ctx.openAt(event.clientX, event.clientY);
    },
    [ctx, onContextMenu]
  );
  return renderPlainTrigger(
    { ...rest, onContextMenu: handleContextMenu },
    ref,
    'div',
    rest.render == null ? { style: { display: 'contents' } } : undefined
  );
});
LazyContextMenuTrigger.displayName = 'LazyContextMenuTrigger';

const LazyContextMenuContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<typeof UiContextMenu.Content>
>(function LazyContextMenuContent(props, ref) {
  const ctx = React.useContext(LazyContextMenuContext);
  if (!ctx || (!ctx.open && !ctx.anchor)) return null;
  return (
    <InteractionArmedProvider value>
      <UiContextMenu.Root
        {...ctx.rootPropsRef.current}
        open={ctx.open}
        onOpenChange={ctx.handleOpenChange}
        onOpenChangeComplete={ctx.handleOpenChangeComplete}
      >
        <UiContextMenu.Content anchor={ctx.anchor ?? undefined} {...props} ref={ref} />
      </UiContextMenu.Root>
    </InteractionArmedProvider>
  );
});
LazyContextMenuContent.displayName = 'LazyContextMenuContent';

export const ContextMenu = {
  ...UiContextMenu,
  Root: LazyContextMenuRoot as typeof UiContextMenu.Root,
  Trigger: LazyContextMenuTrigger as typeof UiContextMenu.Trigger,
  Content: LazyContextMenuContent as typeof UiContextMenu.Content,
};

export const Menu = {
  ...UiMenu,
  Root: armedRoot(UiMenu.Root, 'MenuRoot', { openOnUnarmedClick: true }),
  Trigger: armedTrigger(
    UiMenu.Trigger,
    'MenuTrigger',
    'button',
    { 'data-popup-trigger': '' },
    { openOnUnarmedClick: true }
  ),
  Content: armedContent(UiMenu.Content, 'MenuContent'),
};

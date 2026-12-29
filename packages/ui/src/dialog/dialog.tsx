import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import { forwardRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import { Button } from '../button/button';
import { appendClassName } from '../internal/class-name';
import { useUiLabels } from '../labels/labels';
import { CrossGlyph } from '../internal/glyphs';
import {
  useModalContainer,
  PopupContainerProvider,
  type PopupContainer,
} from '../popup/portal-container';
import { useForcedThemeClassNames } from '../theme/theme';
import {
  DialogFooter,
  DialogHeader,
  mergePanelLayout,
  useInlineCentre,
  ModalDepthProvider,
  useModalDepth,
  usePanelContainer,
} from './parts';
import { isHidden, modal } from './surface';

type PopupBaseProps = ComponentProps<typeof BaseDialog.Popup>;
type BackdropBaseProps = ComponentProps<typeof BaseDialog.Backdrop>;
type TitleBaseProps = ComponentProps<typeof BaseDialog.Title>;
type DescriptionBaseProps = ComponentProps<typeof BaseDialog.Description>;

/**
 * What every panel on the modal rung takes, whichever part opens it.
 *
 * Everything Base UI's popup takes comes through — `initialFocus`, `finalFocus`,
 * a `style`, an `id`, the `data-*` a host hangs its own selectors off — because
 * a panel is where a product surface puts its own layout, and a props list that
 * enumerated only what this package thought of would send the next caller back
 * to Radix for a `style` attribute.
 */
export interface ModalContentProps extends Omit<PopupBaseProps, 'className' | 'render'> {
  /** Where the dialog mounts. Defaults to the enclosing modal host, or the document body. */
  container?: PopupContainer;
  /**
   * Content laid over the backdrop rather than in the panel. The backdrop is
   * the one element that spans the whole window above the page, so a desktop
   * shell that needs a drag strip there names it here; a dialog has no other
   * opinion about what a host puts on its overlay.
   */
  backdropContent?: ReactNode;
  /** Classes for the backdrop, for a host that has to restack it. */
  backdropClassName?: string;
  /** Skip the enter/exit fade so the surface appears instantly. */
  noAnimation?: boolean;
  /**
   * Panel width when the rung's default is wrong for this surface.
   *
   * It lands on inline `style`: the panel already states `width` itself, and a
   * second declaration — a StyleX class here or a caller's utility class —
   * wins only if the sheet happens to order it after. A lone `max-width` can
   * only narrow the fixed default, never widen it. The rung's own `max-width`
   * viewport cap still applies on top.
   */
  width?: CSSProperties['width'];
  /** Keep the panel inset, or let embedded content reach its edges. */
  padding?: 'default' | 'none';
  /** Space direct content blocks, or let embedded content own their spacing. */
  gap?: 'default' | 'none';
  /**
   * An element to centre the panel on across the window's width, in place of
   * the window's own centre: a dialog opened from one pane of a larger surface
   * — the settings page beside its nav — belongs over that pane. The panel
   * stays inside the window, and with no element it is centred on the window.
   * The block axis stays the window's.
   */
  centerOn?: Element | null;
  className?: string;
}

export interface DialogContentProps extends ModalContentProps {
  backdropXstyle?: stylex.StyleXStyles;
  backdropStyle?: DialogBackdropProps['style'];
  xstyle?: stylex.StyleXStyles;
  /**
   * The cross in the panel's corner. It is on by default because a dialog is
   * dismissable and a person has to be able to see that without trying; a panel
   * whose only way out is its own footer says so with `closeButton={false}`.
   */
  closeButton?: boolean;
  /** What a screen reader calls that cross; defaults to the host's `UiLabelsProvider` word. */
  closeLabel?: string;
}

export interface DialogTitleProps extends Omit<TitleBaseProps, 'className'> {
  xstyle?: stylex.StyleXStyles;
  /** Keeps the name mounted for accessibility while removing its visual footprint. */
  visuallyHidden?: boolean;
  className?: string;
  /** Explicit heading weight; omission preserves the modal default. */
  fontWeight?: CSSProperties['fontWeight'];
}
export interface DialogDescriptionProps extends Omit<DescriptionBaseProps, 'className'> {
  xstyle?: stylex.StyleXStyles;
  /** Keeps the accessible description mounted while removing its visual footprint. */
  visuallyHidden?: boolean;
  className?: string;
}
export interface DialogBackdropProps extends Omit<BackdropBaseProps, 'className'> {
  xstyle?: stylex.StyleXStyles;
  className?: string;
}

const styles = stylex.create({
  /**
   * The portal wraps both the backdrop and the panel, and a forced palette has
   * to reach both. It carries no appearance of its own, so it is the one place
   * the palette classes can land without a second element being invented for
   * them.
   */
  portal: { display: 'contents' },
});

/**
 * The overlay under the panel, and whatever the host put on it.
 *
 * `forceRender` is unconditional on purpose: Base UI mounts no backdrop for a
 * dialog nested inside another (`useRenderDialogRoot` marks such a root
 * `nested`), which would leave a stacked dialog dimming nothing — the one
 * surface a nested overlay exists to cover is the panel it was opened from.
 * The overlay rides the same z rung as the panels (`modal.backdrop`), so
 * portal DOM order alone puts it above the earlier panel and below its own,
 * and `modal.backdropNested` keeps the veil light over an already-dimmed
 * stack.
 */
export const DialogBackdrop = forwardRef<HTMLDivElement, DialogBackdropProps>(
  function DialogBackdrop({ className, xstyle, children, ...rest }, ref) {
    const nested = useModalDepth() > 0;
    return (
      <BaseDialog.Backdrop
        ref={ref}
        forceRender
        {...rest}
        style={
          xstyle
            ? (state) => ({
                ...stylex.props(xstyle).style,
                ...(typeof rest.style === 'function' ? rest.style(state) : rest.style),
              })
            : rest.style
        }
        className={(state) =>
          appendClassName(
            stylex.props(
              modal.backdrop,
              nested && modal.backdropNested,
              xstyle,
              isHidden(state.transitionStatus) && modal.backdropHidden
            ).className,
            className
          )
        }
      >
        {children}
      </BaseDialog.Backdrop>
    );
  }
);

/**
 * The dialog, assembled. Base UI splits it into a portal, a backdrop and the
 * popup; every caller writes the same three, so this part writes them once.
 *
 * It also states the panel as the container for every popup under it. A modal
 * holds focus and the scroll inside its own subtree by DOM position, so a
 * Select, a Combobox or a Menu portalled to the body would be outside the
 * dialog to the dialog — focus pulled back the moment the list opened and the
 * wheel swallowed before it could scroll. The panel names itself once here, so
 * a product surface never has to.
 */
export const DialogContent = forwardRef<HTMLDivElement, DialogContentProps>(function DialogContent(
  {
    className,
    xstyle,
    children,
    container,
    backdropContent,
    backdropClassName,
    backdropXstyle,
    backdropStyle,
    noAnimation,
    closeButton = true,
    closeLabel: explicitCloseLabel,
    width,
    padding = 'default',
    gap = 'default',
    centerOn,
    style,
    ...rest
  },
  ref
) {
  const modalContainer = useModalContainer();
  const { ref: panelRef, container: panel } = usePanelContainer<HTMLDivElement>(ref);
  const centre = useInlineCentre(centerOn);
  const uiLabels = useUiLabels();
  const closeLabel = explicitCloseLabel ?? uiLabels.close;
  const palette = useForcedThemeClassNames();
  const noTransition = noAnimation ? stylex.props(modal.noTransition).className : undefined;
  const panelStyle = mergePanelLayout(style, { width, centre });
  return (
    <BaseDialog.Portal
      container={container === undefined ? modalContainer : container}
      className={[stylex.props(styles.portal).className, ...palette].filter(Boolean).join(' ')}
    >
      <DialogBackdrop
        className={appendClassName(backdropClassName, noTransition)}
        xstyle={backdropXstyle}
        style={backdropStyle}
      >
        {backdropContent}
      </DialogBackdrop>
      <BaseDialog.Popup
        ref={panelRef}
        data-text-selectable=""
        {...rest}
        style={
          xstyle
            ? (state) => ({
                ...stylex.props(xstyle).style,
                ...(typeof panelStyle === 'function' ? panelStyle(state) : panelStyle),
              })
            : panelStyle
        }
        className={(state) =>
          appendClassName(
            stylex.props(
              modal.popup,
              padding === 'none' && modal.noPadding,
              gap === 'none' && modal.noGap,
              xstyle,
              isHidden(state.transitionStatus) && modal.popupHidden,
              noAnimation && modal.noTransition
            ).className,
            className
          )
        }
      >
        <PopupContainerProvider container={panel}>
          <ModalDepthProvider>{children}</ModalDepthProvider>
        </PopupContainerProvider>
        {closeButton ? (
          <BaseDialog.Close
            render={
              <Button
                variant="ghost"
                size="small"
                icon
                aria-label={closeLabel}
                {...stylex.props(modal.close)}
              />
            }
          >
            <CrossGlyph />
          </BaseDialog.Close>
        ) : null}
      </BaseDialog.Popup>
    </BaseDialog.Portal>
  );
});

/** The heading. Base UI wires it to the panel's accessible name. */
export const DialogTitle = forwardRef<HTMLHeadingElement, DialogTitleProps>(function DialogTitle(
  { className, xstyle, visuallyHidden = false, fontWeight, ...rest },
  ref
) {
  const sx = stylex.props(
    modal.title,
    xstyle,
    visuallyHidden && modal.srOnly,
    visuallyHidden && modal.hiddenTitleInset
  );
  return (
    <BaseDialog.Title
      ref={ref}
      {...rest}
      className={appendClassName(sx.className, className)}
      style={
        xstyle
          ? (state) => ({
              ...sx.style,
              ...(typeof rest.style === 'function' ? rest.style(state) : rest.style),
              ...(fontWeight != null ? { fontWeight } : {}),
            })
          : fontWeight == null
            ? sx.style
            : { ...sx.style, fontWeight }
      }
    />
  );
});

/** What the heading is about; Base UI wires it to the accessible description. */
export const DialogDescription = forwardRef<HTMLParagraphElement, DialogDescriptionProps>(
  function DialogDescription({ className, xstyle, visuallyHidden = false, ...rest }, ref) {
    const sx = stylex.props(modal.description, xstyle, visuallyHidden && modal.srOnly);
    return (
      <BaseDialog.Description
        ref={ref}
        {...rest}
        className={appendClassName(sx.className, className)}
        style={
          xstyle
            ? (state) => ({
                ...sx.style,
                ...(typeof rest.style === 'function' ? rest.style(state) : rest.style),
              })
            : sx.style
        }
      />
    );
  }
);

/**
 * A dialog: a panel on the modal rung, over an overlay, holding the page still
 * until it is answered or dismissed.
 *
 * `Dialog.Content` assembles the portal, the backdrop and the panel, renders
 * the cross that dismisses it, carries a forced palette across the portal, and
 * names itself as the container every popup inside it mounts into. A caller
 * writes a header, a body and a footer.
 *
 * `AlertDialog` is the same panel for a question that has to be answered, and
 * `Drawer` is the same panel arriving from an edge of the window and draggable
 * back out of it; all three read one token group, so a padding or a title step
 * has one place to change.
 */
export const Dialog = {
  Root: BaseDialog.Root,
  /** Unstyled, like `Menu.Trigger`: whatever the surface already had there. */
  Trigger: BaseDialog.Trigger,
  Content: DialogContent,
  Backdrop: DialogBackdrop,
  Header: DialogHeader,
  Title: DialogTitle,
  Description: DialogDescription,
  Footer: DialogFooter,
  /** A button that closes the dialog; unstyled, so a footer answers with it. */
  Close: BaseDialog.Close,
};

import { Toast as BaseToast } from '@base-ui/react/toast';
import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Button } from '../button/button';
import { appendClassName } from '../internal/class-name';
import { useUiLabels } from '../labels/labels';
import { CrossGlyph } from '../internal/glyphs';
import { useForcedThemeClassNames } from '../theme/theme';
import { feedbackSurface as surface, isHidden } from './surface';
import { TONE_GLYPHS, TONE_MARKS, type FeedbackTone } from './tone';

export interface ToastProviderProps {
  children?: ReactNode;
  /**
   * The manager a surface outside React adds toasts through; make one with
   * `Toast.createManager()` and keep it beside the code that reports.
   */
  manager?: ReturnType<typeof BaseToast.createToastManager>;
  /** How long a toast stays. `0` keeps it until it is answered or closed. */
  timeout?: number;
  /** How many are shown at once before the oldest are held back. Defaults to 3. */
  limit?: number;
  /** What the close button is called; the product's word, in its language. */
  closeLabel?: string;
  /**
   * What the region holding the toasts is called to a screen reader. Base UI's
   * default is the English "Notifications", which a translated product has to
   * replace.
   */
  label?: string;
}

export interface ToastViewportProps {
  className?: string;
  xstyle?: stylex.StyleXStyles;
  closeLabel?: string;
  label?: string;
  /** Custom toast items; replaces the default design-system `ToastList` when provided. */
  children?: ReactNode;
}

/** A tone a toast was added with, read off the `type` the manager carries. */
function toneOf(type: string | undefined): FeedbackTone {
  return type === 'success' || type === 'warning' || type === 'danger' ? type : 'neutral';
}

/**
 * The list itself. Base UI keeps the toasts, and this turns each one into the
 * same block an Alert is: the tone's mark, a title, the sentence under it, and
 * whatever answers it.
 */
function ToastList({ closeLabel: explicitCloseLabel }: { closeLabel?: string }) {
  const labels = useUiLabels();
  const closeLabel = explicitCloseLabel ?? labels.close;
  const { toasts } = BaseToast.useToastManager();
  return (
    <>
      {toasts.map((toast) => {
        const tone = toneOf(toast.type);
        const hasDescription =
          toast.description != null && toast.description !== false && toast.description !== '';
        const inlineAction = toast.actionProps != null && !hasDescription;
        const Mark = TONE_GLYPHS[tone];
        const mark = stylex.props(surface.mark, TONE_MARKS[tone]);
        const body = stylex.props(surface.body);
        const title = stylex.props(surface.title, surface.toastTitle);
        const description = stylex.props(surface.description);
        const actions = stylex.props(surface.actions);
        const trailing = stylex.props(surface.toastTrailing);
        const close = (
          <BaseToast.Close
            render={
              <Button
                variant="ghost"
                size="small"
                icon
                aria-label={closeLabel}
                {...stylex.props(surface.toastClose)}
              >
                <CrossGlyph />
              </Button>
            }
          />
        );
        return (
          <BaseToast.Root
            key={toast.id}
            toast={toast}
            className={(state) =>
              stylex.props(
                surface.message,
                surface.toast,
                // StyleX cannot express `[data-starting-style]`, so which end of
                // the arrival a toast is at is read off Base UI's status here,
                // the way a popover's rise and an accordion's reveal are.
                state.swiping && surface.toastSwiping,
                isHidden(state.transitionStatus) &&
                  (state.swipeDirection == null ? surface.toastHidden : surface.toastFading)
              ).className
            }
          >
            <span className={mark.className} style={mark.style}>
              <Mark />
            </span>
            <div className={body.className} style={body.style}>
              {toast.title != null ? (
                <BaseToast.Title className={title.className} style={title.style} />
              ) : null}
              {hasDescription ? (
                <BaseToast.Description
                  className={description.className}
                  style={description.style}
                />
              ) : null}
              {toast.actionProps && !inlineAction ? (
                <div className={actions.className} style={actions.style}>
                  <BaseToast.Action render={<Button variant="secondary" size="small" />} />
                </div>
              ) : null}
            </div>
            {inlineAction ? (
              <div className={trailing.className} style={trailing.style}>
                <BaseToast.Action
                  render={
                    <Button variant="secondary" size="small" xstyle={surface.toastInlineAction} />
                  }
                />
                {close}
              </div>
            ) : (
              close
            )}
          </BaseToast.Root>
        );
      })}
    </>
  );
}

/**
 * Where the toasts land: one column at the top of the window, clear of the safe
 * area, above every popup. It takes no pointer, so the page under it stays
 * usable while a message is showing, and each toast takes its own back.
 */
export function ToastViewport({
  className,
  xstyle,
  closeLabel,
  label,
  children,
}: ToastViewportProps) {
  // A portalled viewport leaves the subtree whose palette it should be using,
  // so the classes that declare that palette travel with it.
  const palette = useForcedThemeClassNames();
  const sx =
    children !== undefined && xstyle !== undefined
      ? stylex.props(xstyle)
      : stylex.props(surface.viewport, xstyle);
  return (
    <BaseToast.Portal>
      <BaseToast.Viewport
        aria-label={label}
        onPointerDown={(event) => {
          // A global toast is outside the mobile conversation drawer's portal.
          // Its controls must not become an outside press that closes the drawer.
          event.stopPropagation();
        }}
        onClick={(event) => event.stopPropagation()}
        render={({
          onMouseEnter,
          onMouseMove,
          onMouseLeave,
          onPointerUp,
          onPointerCancel,
          ...props
        }) => {
          // Base UI pauses on mouse hover and touch drag. Touch browsers emit
          // compatibility mouse events without leaving; use pointer hover and
          // finish the paused interaction when the finger lifts or is cancelled.
          return (
            <div
              {...props}
              onPointerEnter={(event) => {
                if (event.pointerType !== 'touch') onMouseEnter?.(event);
              }}
              onPointerMove={(event) => {
                if (event.pointerType !== 'touch') onMouseMove?.(event);
              }}
              onPointerLeave={onMouseLeave}
              onPointerUp={(event) => {
                onPointerUp?.(event);
                if (event.pointerType === 'touch') onMouseLeave?.(event);
              }}
              onPointerCancel={(event) => {
                onPointerCancel?.(event);
                if (event.pointerType === 'touch') onMouseLeave?.(event);
              }}
            />
          );
        }}
        className={[appendClassName(sx.className, className), ...palette].filter(Boolean).join(' ')}
        style={sx.style}
      >
        {children ?? <ToastList closeLabel={closeLabel} />}
      </BaseToast.Viewport>
    </BaseToast.Portal>
  );
}

/**
 * The provider, with the viewport already in it: a surface wraps its app once
 * and reports from anywhere, rather than assembling a provider, a portal, a
 * viewport and a list that must agree with each other.
 */
export function ToastProvider({
  children,
  manager,
  timeout,
  limit = 3,
  closeLabel,
  label,
}: ToastProviderProps) {
  return (
    <BaseToast.Provider toastManager={manager} timeout={timeout} limit={limit}>
      {children}
      <ToastViewport closeLabel={closeLabel} label={label} />
    </BaseToast.Provider>
  );
}

/**
 * A message that arrives over the page rather than staying on it.
 *
 * It is the same block an `Alert` is — a tone's mark, a title, a sentence, an
 * answer — on the floating rung instead of the card one. It is deliberately not
 * on the modal rung: a toast does not have to be answered, so nothing behind it
 * recedes and nothing about it holds the keyboard.
 *
 * The tone travels as the manager's `type`, because that is the field Base UI
 * already carries from the call that reported to the toast that shows it:
 * `toast.add({ title: 'Sync failed', type: 'danger' })`.
 */
export const Toast = {
  Provider: ToastProvider,
  /** Headless provider without the default top-center viewport; pair with a custom `Toast.Viewport`. */
  BaseProvider: BaseToast.Provider,
  Viewport: ToastViewport,
  Root: BaseToast.Root,
  Title: BaseToast.Title,
  Description: BaseToast.Description,
  Action: BaseToast.Action,
  Close: BaseToast.Close,
  /** A handle for code that reports from outside React. */
  createManager: BaseToast.createToastManager,
  /** The same handle inside it, plus the list a surface may read. */
  useToast: BaseToast.useToastManager,
};

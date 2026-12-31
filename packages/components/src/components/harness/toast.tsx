/*
 * Bottom-right toast surface for Lody Agent settings.
 *
 * Reuses `@lody/ui`'s Base UI Toast manager, portal, touch-hover handling, and
 * dismissal lifecycle while rendering in the harness's own machined surface
 * language (`harness.tokens.stylex.ts`).
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AlertCircle, Info, X } from 'lucide-react';
import { Spinner as AtomSpinner, Toast } from '@lody/ui';

import { Button, DrawnCheck } from './primitives';
import { harnessToastStyles as styles } from './toast.styles';

export const harnessToastManager = Toast.createManager();

const HARNESS_SAVE_TOAST_ID = 'harness:save';
const SAVED_DISMISS_MS = 1600;

type HarnessToastKind = 'loading' | 'success' | 'warning' | 'danger' | 'neutral';

function kindOf(type: string | undefined): HarnessToastKind {
  if (type === 'loading' || type === 'success' || type === 'warning' || type === 'danger') {
    return type;
  }
  return 'neutral';
}

function isHidden(transitionStatus: string | undefined): boolean {
  return transitionStatus === 'starting' || transitionStatus === 'ending';
}

function HarnessToastGlyph({ kind }: { kind: HarnessToastKind }) {
  switch (kind) {
    case 'loading':
      return <AtomSpinner diameter={12} label={null} />;
    case 'success':
      return <DrawnCheck size={12} />;
    case 'warning':
    case 'danger':
      return <AlertCircle size={12} />;
    default:
      return <Info size={12} />;
  }
}

function HarnessToastList({ closeLabel }: { closeLabel: string }) {
  const { toasts } = Toast.useToast();
  return (
    <>
      {toasts.map((toast) => {
        const kind = kindOf(toast.type);
        const showClose = kind === 'warning' || kind === 'danger' || Boolean(toast.actionProps);
        const hasDescription = toast.description != null;
        return (
          <Toast.Root
            key={toast.id}
            toast={toast}
            swipeDirection={['right', 'down']}
            className={(state) =>
              stylex.props(
                styles.toast,
                showClose && styles.toastWithClose,
                kind === 'success' && styles.toastSuccess,
                kind === 'warning' && styles.toastWarning,
                kind === 'danger' && styles.toastDanger,
                state.swiping && styles.toastSwiping,
                isHidden(state.transitionStatus) &&
                  (state.swipeDirection == null ? styles.toastHidden : styles.toastFading)
              ).className
            }
          >
            <span
              aria-hidden="true"
              {...stylex.props(
                styles.well,
                kind === 'success' && styles.wellSuccess,
                kind === 'warning' && styles.wellWarning,
                kind === 'danger' && styles.wellDanger
              )}
            >
              <HarnessToastGlyph kind={kind} />
            </span>
            <div {...stylex.props(styles.body)}>
              {toast.title != null ? (
                <Toast.Title {...stylex.props(styles.title, hasDescription && styles.titleWrap)} />
              ) : null}
              {hasDescription ? <Toast.Description {...stylex.props(styles.description)} /> : null}
            </div>
            {toast.actionProps ? (
              <div {...stylex.props(styles.action)}>
                <Toast.Action render={<Button variant="secondary" size="sm" />} />
              </div>
            ) : null}
            {showClose ? (
              <Toast.Close
                render={
                  <button type="button" aria-label={closeLabel} {...stylex.props(styles.close)}>
                    <X size={12} />
                  </button>
                }
              />
            ) : null}
          </Toast.Root>
        );
      })}
    </>
  );
}

/**
 * Mounts the dedicated bottom-right toast viewport for the Lody Agent harness
 * surface. Isolated from the global top-center `toastManager` so transient
 * harness writes appear cleanly in the bottom-right corner without shifting
 * settings cards.
 */
export function HarnessToastHost({
  children,
  manager = harnessToastManager,
}: {
  children?: ReactNode;
  manager?: ReturnType<typeof Toast.createManager>;
}) {
  const { t } = useTranslation();
  return (
    <Toast.BaseProvider toastManager={manager} timeout={2400} limit={3}>
      {children}
      <Toast.Viewport xstyle={styles.viewport} label={t('harness.nav.ariaLabel', 'Lody Agent')}>
        <HarnessToastList closeLabel={t('common.close', 'Close')} />
      </Toast.Viewport>
    </Toast.BaseProvider>
  );
}

/**
 * Mirrors an in-flight harness setting write into the bottom-right toast:
 * shows "Saving…" while saving, morphs in-place to "Saved" with a brief
 * auto-dismiss when it lands cleanly, or closes immediately if the write
 * failed (leaving the inline error notice to explain what happened).
 */
export function useHarnessSavingToast(saving: boolean, failed = false) {
  const { t } = useTranslation();
  const wasSaving = useRef(false);
  const prevFailed = useRef(failed);
  const savingLabel = t('harness.defaults.saving', 'Saving…');
  const savedLabel = t('common.saved', 'Saved');

  useEffect(() => {
    const justFailed = failed && !prevFailed.current;
    prevFailed.current = failed;

    if (saving) {
      wasSaving.current = true;
      harnessToastManager.add({
        id: HARNESS_SAVE_TOAST_ID,
        type: 'loading',
        title: savingLabel,
        timeout: 0,
      });
      return;
    }

    if (justFailed || (wasSaving.current && failed)) {
      wasSaving.current = false;
      harnessToastManager.close(HARNESS_SAVE_TOAST_ID);
      return;
    }

    if (wasSaving.current) {
      wasSaving.current = false;
      harnessToastManager.update(HARNESS_SAVE_TOAST_ID, {
        type: 'success',
        title: savedLabel,
        timeout: SAVED_DISMISS_MS,
      });
    }
  }, [saving, failed, savingLabel, savedLabel]);

  useEffect(() => {
    return () => {
      if (wasSaving.current) {
        wasSaving.current = false;
        harnessToastManager.close(HARNESS_SAVE_TOAST_ID);
      }
    };
  }, []);
}

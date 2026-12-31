import * as stylex from '@stylexjs/stylex';
import { Toast } from '@lody/ui';
import { useIsMobile } from '@/hooks/use-mobile';
import { phoneToasts } from '@/lib/phone-toasts';

const styles = stylex.create({
  aboveTabBar: {
    insetBlockStart: 'auto',
    insetBlockEnd: 'calc(5.25rem + env(safe-area-inset-bottom, 0px))',
  },
});

/** Shows `phoneToasts` on a phone. Mount it once: a second one shows every toast twice. */
export function PhoneToastViewport() {
  if (!useIsMobile()) return null;
  return (
    <Toast.BaseProvider toastManager={phoneToasts}>
      <Toast.Viewport xstyle={styles.aboveTabBar} />
    </Toast.BaseProvider>
  );
}

import type { ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { useKeyboardAwareSheet } from '@/hooks/use-keyboard-aware-scroll-into-view';
import { SessionMobileDiffDrawerContent } from './session-mobile-diff-drawer-content';
import { SessionChangesSidebar, type SessionChangesSidebarProps } from './session-changes-sidebar';

/** Initial browsing defers the diff; Back keeps an already-mounted diff alive. */
export type MobileDiffView = 'files' | 'diff' | 'files-with-diff';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view?: MobileDiffView;
  onBackToFiles?: () => void;
  changes: SessionChangesSidebarProps;
  children: ReactNode;
};

const styles = stylex.create({
  popup: {
    position: 'relative',
    padding: 0,
    paddingBlockEnd: 0,
    overflow: 'hidden',
  },
  handle: {
    alignSelf: 'center',
    flexShrink: 0,
    marginTop: space[2],
    width: '36px',
    height: space[1],
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  close: { marginInlineStart: 'auto' },
  frame: {
    display: 'flex',
    height: '85dvh',
    minHeight: 0,
    flexDirection: 'column',
  },
  header: {
    display: 'flex',
    minHeight: '48px',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    paddingInlineStart: space[3],
    paddingInlineEnd: space[2],
  },
  icon: { width: '16px', height: '16px' },
  body: { minHeight: 0, flex: '1 1 0%', overflow: 'hidden' },
  hidden: { display: 'none' },
});

/** One modal, with the desktop changes list before the mobile diff. */
export function SessionMobileDiffDrawer({
  open,
  onOpenChange,
  view = 'diff',
  onBackToFiles,
  changes,
  children,
}: Props) {
  const { t } = useTranslation();
  const keyboard = useKeyboardAwareSheet({ chromeHeight: '0px', bodyPadding: '0px' });
  const showFiles = view !== 'diff';
  return (
    <Drawer.Root side="bottom" open={open} onOpenChange={onOpenChange}>
      <SessionMobileDiffDrawerContent
        side="bottom"
        xstyle={[styles.popup, keyboard.contentXstyle]}
        closeButton={false}
        aria-describedby={undefined}
      >
        <div ref={keyboard.scrollRef} {...stylex.props(styles.frame)} style={keyboard.scrollStyle}>
          <div aria-hidden="true" {...stylex.props(styles.handle)} />
          <div {...stylex.props(styles.header)}>
            {onBackToFiles && !showFiles ? (
              <Button variant="ghost" height={44} onClick={onBackToFiles}>
                <ArrowLeft aria-hidden="true" {...stylex.props(styles.icon)} />
                {t('common.back', 'Back')}
              </Button>
            ) : null}
            <Drawer.Title>
              {onBackToFiles
                ? t('sessions.changes.title', 'Changes')
                : t('sessions.diffTab', 'Conversation Diff')}
            </Drawer.Title>
            <Drawer.Close
              render={
                <Button
                  variant="ghost"
                  icon
                  width={44}
                  height={44}
                  xstyle={styles.close}
                  aria-label={t('common.close', 'Close')}
                />
              }
            >
              <X size={18} aria-hidden="true" />
            </Drawer.Close>
          </div>
          {onBackToFiles ? (
            <div
              {...stylex.props(styles.body, !showFiles && styles.hidden)}
              aria-hidden={!showFiles}
              inert={!showFiles}
            >
              <SessionChangesSidebar {...changes} mobile />
            </div>
          ) : null}
          <div
            {...stylex.props(styles.body, showFiles && styles.hidden)}
            aria-hidden={showFiles}
            inert={showFiles}
          >
            {view !== 'files' ? children : null}
          </div>
        </div>
      </SessionMobileDiffDrawerContent>
    </Drawer.Root>
  );
}

import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { Drawer, DrawerContent, DrawerTitle, DrawerClose } from '../ui/drawer';
import { useKeyboardAwareSheet } from '../hooks/use-keyboard-aware-scroll-into-view';

const styles = stylex.create({
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: space[4],
  },
  body: {
    overflowY: 'auto',
    paddingInline: space[4],
  },
});

export function MobilePluginContainer({
  title,
  children,
  close,
}: {
  title?: string;
  children: ReactNode;
  close: () => void;
}) {
  const keyboard = useKeyboardAwareSheet();
  const { t } = useTranslation();
  const bodyProps = stylex.props(styles.body);
  return (
    <Drawer
      open
      repositionInputs={false}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DrawerContent xstyle={keyboard.contentXstyle}>
        <header {...stylex.props(styles.header)}>
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerClose>{t('common.close', 'Close')}</DrawerClose>
        </header>
        <div
          ref={keyboard.scrollRef}
          {...bodyProps}
          style={bodyProps.style ? { ...bodyProps.style, ...keyboard.scrollStyle } : keyboard.scrollStyle}
        >
          {children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

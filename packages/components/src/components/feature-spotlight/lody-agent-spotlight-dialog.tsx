import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { motion, useReducedMotion } from 'framer-motion';
import { useTheme } from '@/theme-provider';
import { X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { LodyAgentIcon } from '@/components/icons/lody-agent-icon';
import { ShaderGradient, type GradientPalette } from '@/components/shader-gradient';
import { lodyAgentSpotlightStyles as styles } from './lody-agent-spotlight-dialog.styles';

/** Deep water to sun, in the order the picture reads them. */
const SEA = {
  light: ['#4f70f2', '#7f9dff', '#adc2ff', '#d6e1ff', '#ffd9c8', '#fffaf5'],
  dark: ['#060b22', '#10226a', '#2046c4', '#5c80f5', '#ff9a7c', '#ffe6d6'],
} as const satisfies Record<'light' | 'dark', GradientPalette>;

/** The width at which the stylesheet puts the picture above the copy instead of beside it. */
const STACKED_QUERY = '(max-width: 820px)';
const stackedMedia = () => window.matchMedia?.(STACKED_QUERY);
const subscribeStacked = (notify: () => void) => {
  const media = stackedMedia();
  media?.addEventListener('change', notify);
  return () => media?.removeEventListener('change', notify);
};

const EASE = [0.22, 1, 0.36, 1] as const;

export interface LodyAgentSpotlightDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfigure: () => void;
}

export function LodyAgentSpotlightDialog(props: LodyAgentSpotlightDialogProps) {
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Content
        width="980px"
        padding="none"
        gap="none"
        closeButton={false}
        xstyle={styles.panel}
      >
        <Spotlight {...props} />
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Spotlight({ open, onConfigure }: Omit<LodyAgentSpotlightDialogProps, 'onOpenChange'>) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion() ?? false;
  const { resolvedTheme } = useTheme();
  const stacked = useSyncExternalStore(subscribeStacked, () => stackedMedia()?.matches ?? false);
  const rise = (delay: number, y = 14) => ({
    initial: reducedMotion ? (false as const) : { opacity: 0, y },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.6, delay, ease: EASE },
  });

  return (
    <div {...stylex.props(styles.layout)}>
      <div {...stylex.props(styles.copyColumn)}>
        <motion.div {...rise(0.08)} {...stylex.props(styles.copy)}>
          <span {...stylex.props(styles.product)}>
            <LodyAgentIcon {...stylex.props(styles.productMark)} />
            Lody Agent
          </span>
          <Dialog.Title xstyle={styles.title}>{t('spotlight.lodyAgent.title')}</Dialog.Title>
          <Dialog.Description xstyle={styles.description}>
            {t('spotlight.lodyAgent.description')}
          </Dialog.Description>
        </motion.div>
        <motion.div {...rise(0.18)} {...stylex.props(styles.actions)}>
          <Button size="large" onClick={onConfigure}>
            {t('spotlight.lodyAgent.configure')}
          </Button>
          <Dialog.Close render={<Button size="large" variant="ghost" />}>
            {t('spotlight.lodyAgent.later')}
          </Dialog.Close>
        </motion.div>
      </div>

      <div {...stylex.props(styles.stage)}>
        <ShaderGradient
          shape="horizon"
          surface="dither"
          palette={SEA[resolvedTheme === 'dark' ? 'dark' : 'light']}
          // The tide runs up into the empty middle of the copy column.
          spill={stacked ? 0 : 300}
          paused={!open}
        />
      </div>

      <div {...stylex.props(styles.controls)}>
        <Dialog.Close
          render={
            <Button variant="secondary" size="small" icon aria-label={t('common.close', 'Close')} />
          }
        >
          <X size={15} />
        </Dialog.Close>
      </div>
    </div>
  );
}

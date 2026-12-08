import { useState, type CSSProperties, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { spotlightDialogStyles as styles } from './feature-spotlight-dialog.styles';

export interface FeatureSpotlightStageState {
  paused: boolean;
}

export interface FeatureSpotlightDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Real product UI stage rendered full-bleed across the top of the dialog. */
  stage: ReactNode | ((state: FeatureSpotlightStageState) => ReactNode);
  /** Height of the top stage in pixels. Defaults to 316. */
  stageHeight?: number;
  /** Concise feature title. */
  title: ReactNode;
  /** Concise single-paragraph narrative without middle-dot separators or bullet lists. */
  description: ReactNode;
  /** Primary onboarding CTA label. */
  primaryActionLabel: ReactNode;
  /** Invoked when the user triggers the primary onboarding CTA. */
  onPrimaryAction: () => void;
  /** Secondary dismiss label. */
  dismissLabel?: ReactNode;
  /** Accessible close button label. */
  closeLabel?: string;
  /** Panel width; defaults to 560px. */
  width?: CSSProperties['width'];
}

export function FeatureSpotlightDialog({
  open,
  onOpenChange,
  stage,
  stageHeight = 316,
  title,
  description,
  primaryActionLabel,
  onPrimaryAction,
  dismissLabel,
  closeLabel = 'Close',
  width = '560px',
}: FeatureSpotlightDialogProps) {
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const paused = hovered || focusedWithin;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        width={width}
        padding="none"
        gap="none"
        closeButton={false}
        xstyle={styles.panel}
      >
        <div
          {...stylex.props(styles.stage)}
          style={{ height: stageHeight }}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocusCapture={() => setFocusedWithin(true)}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setFocusedWithin(false);
            }
          }}
        >
          <div {...stylex.props(styles.stageBackdrop)} aria-hidden="true" />
          <div {...stylex.props(styles.stageGrid)} aria-hidden="true" />
          <div {...stylex.props(styles.stageViewport)}>
            {typeof stage === 'function' ? stage({ paused }) : stage}
          </div>
          <div {...stylex.props(styles.stageMelt)} aria-hidden="true" />
        </div>

        <Dialog.Close
          render={
            <Button
              variant="ghost"
              size="small"
              icon
              aria-label={closeLabel}
              xstyle={styles.close}
            />
          }
        >
          <X size={15} />
        </Dialog.Close>

        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.copy)}>
            <Dialog.Title xstyle={styles.title}>{title}</Dialog.Title>
            <Dialog.Description xstyle={styles.description}>{description}</Dialog.Description>
          </div>

          <div {...stylex.props(styles.footer)}>
            {dismissLabel ? (
              <Dialog.Close render={<Button variant="ghost" size="medium" />}>
                {dismissLabel}
              </Dialog.Close>
            ) : null}
            <Button variant="primary" size="medium" onClick={onPrimaryAction}>
              {primaryActionLabel}
            </Button>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

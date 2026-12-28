import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  card: {
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  heading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    margin: 0,
    paddingInlineEnd: space[6],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
  },
  icon: { display: 'inline-flex', flexShrink: 0, color: colors.secondaryLabel },
  message: {
    margin: 0,
    overflowWrap: 'anywhere',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  close: { position: 'absolute', top: space[2], insetInlineEnd: space[2] },
});

export function NoticeCard({
  testId,
  icon,
  title,
  message,
  action,
  onDismiss,
}: {
  testId: string;
  icon?: ReactNode;
  title: string;
  message: string;
  action?: { label: string; onClick: () => void };
  onDismiss?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section aria-label={title} data-testid={testId} {...stylex.props(styles.card)}>
      <p {...stylex.props(styles.heading)}>
        {icon ? <span {...stylex.props(styles.icon)}>{icon}</span> : null}
        {title}
      </p>
      <p {...stylex.props(styles.message)}>{message}</p>
      {action ? (
        <Button size="small" variant="secondary" shape="pill" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
      {onDismiss ? (
        <div {...stylex.props(styles.close)}>
          <Button
            size="small"
            variant="ghost"
            icon
            shape="pill"
            aria-label={t('common.close')}
            onClick={onDismiss}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </section>
  );
}

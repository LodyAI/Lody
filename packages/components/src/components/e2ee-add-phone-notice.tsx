import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Smartphone, X } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { safeStorage } from '@/lib/e2ee-actionable-failure';
import { addPhonePromptOffered, finishAddPhonePrompt } from '@/lib/e2ee-add-phone-prompt';
import { canAddPhone, E2eeAddPhoneDialog, type AddPhoneRuntime } from './pages/e2ee-add-phone';

/** Shown once inside an encrypted workspace this computer just created or first joined. */
export function E2eeAddPhoneNotice({
  workspaceId,
  accountId,
  runtime,
}: {
  workspaceId: string;
  accountId: string;
  runtime?: AddPhoneRuntime;
}) {
  const { t } = useTranslation();
  const handheld = useIsHandheldScanner();
  const [offered, setOffered] = useState(() =>
    addPhonePromptOffered(safeStorage(), accountId, workspaceId)
  );
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState(false);
  if (!offered || handheld || !runtime || !canAddPhone(runtime)) return null;
  const finish = () => {
    finishAddPhonePrompt(safeStorage(), accountId, workspaceId);
    setOffered(false);
  };
  return (
    <section
      aria-labelledby="e2ee-add-phone-notice-title"
      data-testid="e2ee-add-phone-notice"
      {...stylex.props(styles.card)}
    >
      <Smartphone size={24} aria-hidden="true" {...stylex.props(styles.icon)} />
      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.copy)}>
          <p id="e2ee-add-phone-notice-title" {...stylex.props(styles.title)}>
            {t('e2ee.addPhone.notice.title')}
          </p>
          <p {...stylex.props(styles.message)}>{t('e2ee.addPhone.notice.help')}</p>
        </div>
        <Button
          size="small"
          variant="secondary"
          shape="pill"
          data-testid="e2ee-add-phone-notice-open"
          onClick={() => setOpen(true)}
        >
          {t('e2ee.addPhone.action')}
        </Button>
      </div>
      <div {...stylex.props(styles.close)}>
        <Button
          size="small"
          variant="ghost"
          icon
          shape="pill"
          data-testid="e2ee-add-phone-notice-dismiss"
          aria-label={t('common.close')}
          onClick={finish}
        >
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      <E2eeAddPhoneDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // The dialog lives in this card: keep it until its result was read.
          if (!next && added) finish();
        }}
        runtime={runtime}
        onAdded={() => {
          finishAddPhonePrompt(safeStorage(), accountId, workspaceId);
          setAdded(true);
        }}
      />
    </section>
  );
}

const styles = stylex.create({
  card: {
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: { default: 'center', '@media (max-width: 520px)': 'flex-start' },
    gap: { default: space[4], '@media (max-width: 520px)': space[3] },
    padding: space[4],
    paddingInlineEnd: space[8],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  icon: { flexShrink: 0, color: colors.secondaryLabel },
  body: {
    display: 'flex',
    flexGrow: 1,
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[4],
    rowGap: space[2],
    minWidth: 0,
  },
  copy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '16rem',
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  message: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  close: { position: 'absolute', top: space[2], insetInlineEnd: space[2] },
});

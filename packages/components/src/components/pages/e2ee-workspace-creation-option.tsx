import * as stylex from '@stylexjs/stylex';
import { useId } from 'react';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check, Cloud, Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { isElectronRenderer } from '@/lib/electron';
import { SettingsInfo } from '../settings/settings-info';
import { E2eeWasmUnavailableCard } from '../e2ee/e2ee-wasm-unavailable-card';

const FOCUS_RING = `0 0 0 ${focus.ringWidth} ${colors.accent}`;
const SELECTED = `inset 0 0 0 1.5px ${colors.label}`;

const styles = stylex.create({
  section: { display: 'flex', flexDirection: 'column', gap: space[2] },
  heading: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[3],
    color: colors.label,
  },
  question: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
  },
  quiet: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  choices: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 420px)': 'minmax(0, 1fr)',
    },
    gap: space[2],
  },
  choice: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    margin: 0,
    paddingBlock: space[3],
    paddingInline: space[4],
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    boxShadow: { default: field.well, ':focus-visible': `${FOCUS_RING}, ${field.well}` },
    color: colors.label,
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    touchAction: 'manipulation',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  choiceOn: {
    backgroundColor: 'transparent',
    boxShadow: { default: SELECTED, ':focus-visible': `${FOCUS_RING}, ${SELECTED}` },
  },
  inactive: { backgroundColor: 'transparent', cursor: 'default' },
  waiting: { opacity: control.disabledOpacity },
  // It says why it can't be chosen, so it stays readable instead of fading.
  unsupported: { color: colors.secondaryLabel },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
  },
  icon: { flexShrink: 0 },
  name: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  check: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '16px',
    height: '16px',
    borderRadius: radius.full,
    backgroundColor: colors.label,
    color: colors.background,
  },
  hidden: { visibility: 'hidden' },
  loss: { display: 'block', color: colors.label, fontWeight: 500 },
});

/** Who can open the new workspace. */
export function E2eeWorkspaceCreationOption(props: {
  selected: boolean;
  supported: boolean;
  disabled: boolean;
  paidRequired: boolean;
  wasmUnavailable?: boolean;
  onChange: (selected: boolean) => void;
  /** Automation id of the encrypted choice; a host keeps its established id. */
  encryptedChoiceTestId?: string;
}) {
  const { t } = useTranslation();
  const wasmUnavailable =
    props.wasmUnavailable ?? (!isElectronRenderer() && !isWebAssemblyCryptoAvailable());
  const question = useId();
  return (
    <section {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.heading)}>
        <span {...stylex.props(styles.question)}>
          <span id={question}>{t('e2ee.create.label')}</span>
          <SettingsInfo label={t('e2ee.create.label')}>{t('e2ee.create.about')}</SettingsInfo>
        </span>
        <span id={`${question}-note`} {...stylex.props(styles.quiet)}>
          {t('e2ee.create.description')}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-labelledby={question}
        aria-describedby={`${question}-note`}
        {...stylex.props(styles.choices)}
      >
        {[false, true].map((encrypted) => {
          const Icon = encrypted ? Lock : Cloud;
          const selected = encrypted === props.selected;
          const unsupported = encrypted && !props.supported;
          const disabled = props.disabled || unsupported;
          // Kept stable for automation that selects encryption by this id.
          const id = encrypted
            ? (props.encryptedChoiceTestId ?? 'e2ee-workspace-create')
            : undefined;
          return (
            <button
              key={String(encrypted)}
              type="button"
              role="radio"
              id={id}
              data-testid={id}
              aria-checked={selected}
              disabled={disabled}
              onClick={() => props.onChange(encrypted)}
              {...stylex.props(
                styles.choice,
                selected && styles.choiceOn,
                disabled && styles.inactive,
                props.disabled && styles.waiting,
                unsupported && styles.unsupported
              )}
            >
              <span {...stylex.props(styles.header)}>
                <Icon size={15} aria-hidden="true" {...stylex.props(styles.icon)} />
                <span {...stylex.props(styles.name)}>
                  {t(encrypted ? 'e2ee.create.encrypted' : 'e2ee.create.standard')}
                </span>
                <span
                  aria-hidden="true"
                  {...stylex.props(styles.check, !selected && styles.hidden)}
                >
                  <Check size={10} strokeWidth={2.5} />
                </span>
              </span>
              <span {...stylex.props(styles.quiet)}>
                {unsupported
                  ? t('e2ee.create.unsupported')
                  : t(encrypted ? 'e2ee.create.encryptedPoint1' : 'e2ee.create.standardPoint1')}
                {encrypted && !unsupported && (
                  <span {...stylex.props(styles.loss)}>{t('e2ee.create.noRecovery')}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {props.selected && wasmUnavailable && <E2eeWasmUnavailableCard />}
      {props.selected && props.paidRequired && (
        <p {...stylex.props(styles.quiet)}>{t('e2ee.create.paidUnavailable')}</p>
      )}
    </section>
  );
}

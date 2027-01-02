import * as stylex from '@stylexjs/stylex';
import { useId } from 'react';
import { Cloud, Lock } from 'lucide-react';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Radio, RadioGroup } from '@lody/ui/radio';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { SettingsInfo } from '../settings/settings-info';
import { E2eeWasmUnavailableCard } from '../e2ee/e2ee-wasm-unavailable-card';

const styles = stylex.create({
  section: { display: 'flex', flexDirection: 'column', gap: space[2], paddingTop: space[2] },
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
  sheetQuestion: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading },
  note: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading },
  tiles: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 420px)': 'minmax(0, 1fr)',
    },
    gap: space[2],
    [field.checkedFill]: colors.label,
  },
  rows: {
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  quiet: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'balance',
    overflowWrap: 'anywhere',
  },
  choice: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignContent: 'start',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.round,
    color: colors.label,
    cursor: 'pointer',
    touchAction: 'manipulation',
    transitionProperty: 'box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  tile: { boxShadow: field.well },
  selected: {
    boxShadow: `inset 0 0 0 1.5px ${colors.label}`,
  },
  // The outline already tells the two tiles apart; an empty circle only adds noise.
  unselected: { opacity: 0 },
  name: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    overflowWrap: 'anywhere',
  },
  optionName: { display: 'flex', alignItems: 'center', gap: space[1.5] },
  icon: { flexShrink: 0 },
  rowHint: { paddingInlineStart: `calc(15px + ${space[1.5]})`, textWrap: 'pretty' },
  tileHint: { gridColumn: '1 / -1' },
  loss: { display: 'block', textWrap: 'pretty', color: colors.label, fontWeight: 500 },
  control: {
    display: 'flex',
    gridColumn: 2,
    gridRow: 1,
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  rowControl: { gridRow: '1 / 3' },
  waiting: { opacity: control.disabledOpacity },
  inactive: { pointerEvents: 'none' },
  // It says where to create one, so it stays readable instead of fading.
  elsewhere: {
    pointerEvents: 'none',
    color: colors.secondaryLabel,
  },
});

/** Who can open the new workspace. Where this host cannot create an encrypted one, the
 * choice stays in view and says where to do it. */
export function E2eeWorkspaceCreationOption(props: {
  selected: boolean;
  supported: boolean;
  disabled: boolean;
  paidRequired: boolean;
  layout?: 'sheet';
  onChange: (selected: boolean) => void;
  /** Automation id of the encrypted choice; a host keeps its established id. */
  encryptedChoiceTestId?: string;
}) {
  const { t } = useTranslation();
  const question = useId();
  const sheet = props.layout === 'sheet';
  return (
    <section {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.heading)}>
        <span {...stylex.props(styles.question, sheet && styles.sheetQuestion)}>
          <span id={question}>{t('e2ee.create.label')}</span>
          <SettingsInfo label={t('e2ee.create.label')}>{t('e2ee.create.about')}</SettingsInfo>
        </span>
        <span id={`${question}-note`} {...stylex.props(styles.quiet, styles.note)}>
          {t('e2ee.create.description')}
        </span>
      </div>
      <RadioGroup
        aria-labelledby={question}
        aria-describedby={`${question}-note`}
        value={props.selected ? 'encrypted' : 'standard'}
        disabled={props.disabled}
        onValueChange={(value) => props.onChange(value === 'encrypted')}
      >
        <div
          {...stylex.props(sheet ? styles.rows : styles.tiles, props.disabled && styles.inactive)}
        >
          {(['standard', 'encrypted'] as const).map((value) => {
            const encrypted = value === 'encrypted';
            const elsewhere = encrypted && !props.supported;
            const waiting = props.disabled && !elsewhere;
            const Icon = encrypted ? Lock : Cloud;
            const id = encrypted
              ? (props.encryptedChoiceTestId ?? 'e2ee-workspace-create')
              : undefined;
            return (
              <label
                key={value}
                {...stylex.props(
                  styles.choice,
                  !sheet && styles.tile,
                  !sheet && encrypted === props.selected && styles.selected,
                  elsewhere && styles.elsewhere
                )}
              >
                <span {...stylex.props(styles.name, styles.optionName, waiting && styles.waiting)}>
                  <Icon size={15} aria-hidden="true" {...stylex.props(styles.icon)} />
                  {t(encrypted ? 'e2ee.create.encrypted' : 'e2ee.create.standard')}
                </span>
                <span
                  {...stylex.props(
                    styles.control,
                    sheet ? styles.rowControl : encrypted !== props.selected && styles.unselected
                  )}
                >
                  <Radio id={id} data-testid={id} value={value} disabled={elsewhere} />
                </span>
                <span
                  {...stylex.props(
                    styles.quiet,
                    sheet ? styles.rowHint : styles.tileHint,
                    waiting && styles.waiting
                  )}
                >
                  {t(
                    elsewhere
                      ? 'e2ee.create.unsupported'
                      : encrypted
                        ? 'e2ee.create.encryptedPoint1'
                        : 'e2ee.create.standardPoint1'
                  )}
                  {encrypted && !elsewhere && (
                    <span {...stylex.props(styles.loss)}>{t('e2ee.create.noRecovery')}</span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      </RadioGroup>
      {props.selected && lacksWasmCrypto() && <E2eeWasmUnavailableCard />}
      {props.selected && props.paidRequired && (
        <p {...stylex.props(styles.quiet)}>{t('e2ee.create.paidUnavailable')}</p>
      )}
    </section>
  );
}

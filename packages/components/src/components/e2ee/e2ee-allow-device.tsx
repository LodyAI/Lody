import * as stylex from '@stylexjs/stylex';
import { Check, Laptop, Smartphone } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@lody/ui/checkbox';
import { dialog } from '@lody/ui/dialog/dialog.tokens.stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, corner, radius, space, text as type } from '@lody/ui/tokens/scales.stylex';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { formatE2eeApprovalTime, useRequestedDeviceName } from './e2ee-device-note';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeProblemLine } from './e2ee-problem-line';
import { E2eeStep } from './e2ee-step';

const TOUCH = '@media (max-width: 480px), (pointer: coarse)';
const SHORT = '@media (max-height: 448px)';

const styles = stylex.create({
  request: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: { default: space[4], [SHORT]: space[1] },
    overflowWrap: 'anywhere',
  },
  identity: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: space[3],
    alignItems: 'center',
  },
  deviceIcon: { color: colors.secondaryLabel },
  device: { display: 'grid', gap: space[1], gridTemplateColumns: 'minmax(0, 1fr)' },
  deviceName: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: space[2],
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    fontWeight: 500,
    textWrap: 'pretty',
  },
  name: { minWidth: 0, overflowWrap: 'anywhere', color: colors.label },
  scope: { display: 'grid', gap: space[2], textWrap: 'pretty' },
  sticky: {
    position: 'sticky',
    // Cover the focus-ring gutter in E2eeStep so rows can't peek above the count.
    top: `calc(-1 * ${space[1]})`,
    marginBlockStart: `calc(-1 * ${space[1]})`,
    zIndex: 1,
    paddingBlock: space[1],
    backgroundColor: dialog.background,
  },
  label: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[2],
    overflowWrap: 'anywhere',
    textWrap: 'balance',
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    fontWeight: 500,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  single: { flexWrap: 'wrap', paddingBlock: space[2], paddingInline: space[3] },
  list: {
    margin: 0,
    padding: space[1],
    listStyle: 'none',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.gray6,
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    minHeight: { default: control.large, [TOUCH]: '2.75rem' },
    paddingInline: space[2],
    paddingBlock: space[1],
    borderRadius: radius.medium,
    lineHeight: type.bodyLeading,
    color: colors.label,
  },
  choice: {
    cursor: 'pointer',
    touchAction: 'manipulation',
    backgroundColor: { default: null, ':hover': colors.gray5 },
  },
  checkbox: {
    scrollMarginBlockStart: `calc(${space[8]} + ${space[6]} + ${type.bodyLeading})`,
    scrollMarginBlockEnd: `calc(${type.bodyLeading} + ${space[2]})`,
  },
  fixed: { flexShrink: 0, maxWidth: '50%', marginInlineStart: 'auto' },
  // In line with the boxes of the rows a person can untick.
  included: {
    display: 'flex',
    justifyContent: 'center',
    flexShrink: 0,
    width: field.boxSize,
    color: colors.secondaryLabel,
  },
  quiet: {
    margin: 0,
    fontWeight: 400,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    textWrap: 'pretty',
  },
  answers: { width: '100%', display: 'grid', gap: { default: space[3], [SHORT]: space[2] } },
  decisions: { display: 'flex', justifyContent: 'flex-end', gap: dialog.footerGap },
  decision: {
    flex: { default: 'none', [TOUCH]: '1 1 auto' },
    minHeight: { default: control.medium, [TOUCH]: '2.75rem' },
  },
  // A long workspace name shortens in its own button, never in this one.
  refuse: { flexShrink: 0, maxWidth: '50%' },
  // The longest count sizes the button, whatever is ticked now.
  allowLabel: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignItems: 'center',
    minWidth: 0,
    fontVariantNumeric: 'tabular-nums',
    '::after': {
      content: 'attr(data-longest)',
      gridArea: '1 / 1',
      minWidth: 0,
      overflow: 'hidden',
      visibility: 'hidden',
    },
  },
  allowNow: { gridArea: '1 / 1', width: 0, minWidth: '100%' },
  oneLine: { whiteSpace: 'nowrap' },
  allowName: { overflow: 'hidden', textOverflow: 'ellipsis' },
});

/** It replaces a screen the person may still be typing or clicking in. */
const takeFocus = (node: HTMLElement | null) => node?.focus({ preventScroll: true });

/**
 * The question that lets a device in, the same whichever way its request came. Everything
 * the request asks for starts ticked. It takes the focus, never a button of it: no key press
 * meant for the screen before may answer it.
 */
export function E2eeAllowDevice<Workspace extends { workspaceId: string; name: string }>({
  phone,
  deviceName,
  requestedAt,
  expiresAt,
  place,
  workspaces,
  includedId,
  excluded,
  onToggle,
  unavailable = 0,
  error,
  refuseOnly = false,
  onAllow,
  onRefuse,
  testId,
  allowTestId = `${testId}-allow`,
}: {
  phone: boolean;
  /** Its own label, unverified. */
  deviceName: string;
  requestedAt: number;
  expiresAt: number;
  /** The service's estimate, where the host has one. */
  place?: string | null;
  workspaces: readonly Workspace[];
  /** The one the host lets it into whatever else is ticked. */
  includedId?: string;
  excluded: ReadonlySet<string>;
  onToggle: (workspaceId: string, ticked: boolean) => void;
  /** How many more it asks for that this device cannot sign for. */
  unavailable?: number;
  error?: string | null;
  /** A refusal may not have arrived: only refusing again is left. */
  refuseOnly?: boolean;
  /** With exactly the workspaces the button names. */
  onAllow: (chosen: Workspace[]) => void;
  onRefuse: () => void;
  testId: string;
  allowTestId?: string;
}) {
  const { t, i18n } = useTranslation();
  const labelId = useId();
  const accessId = useId();
  const deviceId = useId();
  const requestedName = useRequestedDeviceName();
  const kind = phone ? 'phone' : 'computer';
  const DeviceIcon = phone ? Smartphone : Laptop;
  const [name, ...details] = t(place ? 'e2ee.letIn.who.near' : 'e2ee.letIn.who.plain', {
    name: requestedName(deviceName),
    when: formatLocalizedRelativeTime(requestedAt, t),
    place,
  }).split('\n');
  const [only] = workspaces.length === 1 ? workspaces : [];
  const chosen = workspaces.filter(
    (item) => item === only || item.workspaceId === includedId || !excluded.has(item.workspaceId)
  );
  const allowOne = (item: { name: string }) => t('e2ee.letIn.allowOne', { workspace: item.name });
  const allowSeveral = (count: number) => t('e2ee.letIn.allowSeveral', { count });
  const required = workspaces.find((item) => item.workspaceId === includedId);
  const choices = workspaces.filter((item) => item !== required);
  return (
    <E2eeStep
      dialog
      title={t(phone ? 'e2ee.addPhone.confirm.title' : 'e2ee.letIn.allowComputer')}
      text={t(`e2ee.letIn.trust.${kind}`)}
      actions={
        <div {...stylex.props(styles.answers)}>
          {workspaces.length > 0 && (
            <p id={accessId} {...stylex.props(styles.quiet)}>
              {t('e2ee.letIn.access')}
            </p>
          )}
          <div {...stylex.props(styles.decisions)}>
            <E2eeNamedButton
              variant="secondary"
              size="medium"
              xstyle={[styles.decision, styles.refuse]}
              data-testid={`${testId}-refuse`}
              onClick={onRefuse}
            >
              {t('e2ee.joinRequest.dontAllow')}
            </E2eeNamedButton>
            {workspaces.length > 0 && (
              <E2eeNamedButton
                size="medium"
                xstyle={styles.decision}
                data-testid={allowTestId}
                aria-describedby={`${labelId} ${accessId}`}
                disabled={refuseOnly || chosen.length === 0}
                onClick={() => onAllow(chosen)}
              >
                {only ? (
                  t('e2ee.joinRequest.allow')
                ) : (
                  <span
                    data-longest={allowSeveral(workspaces.length)}
                    {...stylex.props(styles.allowLabel)}
                  >
                    <span
                      {...stylex.props(
                        styles.allowNow,
                        chosen.length === 1 && [styles.oneLine, styles.allowName]
                      )}
                    >
                      {chosen.length === 0
                        ? t('e2ee.joinRequest.allow')
                        : chosen.length === 1
                          ? allowOne(chosen[0]!)
                          : allowSeveral(chosen.length)}
                    </span>
                  </span>
                )}
              </E2eeNamedButton>
            )}
          </div>
        </div>
      }
    >
      {error && <E2eeProblemLine>{error}</E2eeProblemLine>}
      <div
        ref={takeFocus}
        tabIndex={-1}
        role="group"
        aria-labelledby={`${deviceId} ${labelId}`}
        aria-describedby={workspaces.length ? accessId : undefined}
        {...stylex.props(styles.request)}
      >
        <div {...stylex.props(styles.identity)}>
          <DeviceIcon size={24} aria-hidden="true" {...stylex.props(styles.deviceIcon)} />
          <div id={deviceId} data-testid={`${testId}-device`} {...stylex.props(styles.device)}>
            <div {...stylex.props(styles.deviceName)}>
              <bdi {...stylex.props(styles.name)}>{name}</bdi>
              <span {...stylex.props(styles.quiet)}>{t('e2ee.letIn.nameSource')}</span>
            </div>
            <span {...stylex.props(styles.quiet)}>
              {details.join(' ')} ·{' '}
              {t('e2ee.letIn.expires', {
                time: formatE2eeApprovalTime(expiresAt, i18n?.language),
              })}
            </span>
          </div>
        </div>
        {workspaces.length === 0 ? (
          <p id={labelId} {...stylex.props(styles.quiet)}>
            {t('e2ee.letIn.none')}
          </p>
        ) : (
          <div {...stylex.props(styles.scope)}>
            <div
              {...stylex.props(styles.label, only ? [styles.list, styles.single] : styles.sticky)}
            >
              {only ? (
                <>
                  <span {...stylex.props(styles.quiet)}>{t('e2ee.create.label')}</span>
                  <bdi
                    id={labelId}
                    data-testid={`${testId}-workspaces`}
                    {...stylex.props(styles.name)}
                  >
                    {only.name}
                  </bdi>
                </>
              ) : (
                <span id={labelId} role="status">
                  {t('e2ee.letIn.selected', { count: chosen.length, total: workspaces.length })}
                </span>
              )}
            </div>
            {!only && (
              <ul
                aria-labelledby={labelId}
                data-testid={`${testId}-workspaces`}
                {...stylex.props(styles.list)}
              >
                {required && (
                  <li {...stylex.props(styles.row)}>
                    <span {...stylex.props(styles.included)}>
                      <Check size={14} aria-hidden="true" />
                    </span>
                    <bdi {...stylex.props(styles.name)}>{required.name}</bdi>
                    <span {...stylex.props(styles.quiet, styles.fixed)}>
                      {t('e2ee.letIn.included')}
                    </span>
                  </li>
                )}
                {choices.map((item) => (
                  <li key={item.workspaceId}>
                    <label {...stylex.props(styles.row, styles.choice)}>
                      <Checkbox
                        xstyle={styles.checkbox}
                        checked={!excluded.has(item.workspaceId)}
                        aria-label={item.name}
                        data-workspace-id={item.workspaceId}
                        onCheckedChange={(ticked) => onToggle(item.workspaceId, ticked === true)}
                      />
                      <bdi {...stylex.props(styles.name)}>{item.name}</bdi>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {unavailable > 0 && (
              <p data-testid={`${testId}-unavailable`} {...stylex.props(styles.quiet)}>
                {t('e2ee.letIn.unavailable', { count: unavailable })}
              </p>
            )}
          </div>
        )}
      </div>
    </E2eeStep>
  );
}

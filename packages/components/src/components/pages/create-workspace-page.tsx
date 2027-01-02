import * as stylex from '@stylexjs/stylex';
import { pageSurface as surface } from './surface';
import type { PromoCheckoutOffer } from '@lody/cloud-api';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import type { ReactNode } from 'react';
import lodyLogo from '@/assets/lody-icon.png';

import { Button } from '@lody/ui/button';
import { Card } from '@/ui/card';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { PricingPageLink } from '../shared/pricing-page-link';
import { SubscribeConsentNotice } from '../shared/subscribe-consent-notice';
import { formatUsd } from '../settings/billing-setting-pure';
import { resolveCheckoutOffer, type CheckoutReferralOffer } from '../settings/checkout-offer';
import { CheckoutOfferNotice } from '../settings/referral-settings-pure';

const layoutStyles = stylex.create({
  page: {
    boxSizing: 'border-box',
    height: { default: '100vh', '@supports (height: 100dvh)': '100dvh' },
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    backgroundColor: colors.background,
    paddingBlock: space[4],
    paddingInline: space[4],
  },
  content: {
    width: '100%',
    maxWidth: '28rem',
    flexShrink: 0,
    marginBlock: 'auto',
  },
});

const FOCUS_RING = `0 0 0 ${focus.ringWidth} ${colors.accent}`;
const WORKSPACE_NAME_ERROR_ID = 'workspace-name-error';
const WORKSPACE_SLUG_ERROR_ID = 'workspace-slug-error';

export interface CreateWorkspacePricing {
  monthlyAmountCents: number;
  yearlyAmountCents: number;
  yearlyOfferKey?: string | null;
  promo?: PromoCheckoutOffer | null;
}

export interface CreateWorkspacePageProps {
  workspaceName: string;
  workspaceSlug: string;
  error?: string | null;
  creating?: boolean;
  creatingLabel?: string;
  submitDisabled?: boolean;
  creationOptions?: ReactNode;
  savedRequests?: ReactNode;
  slugChecking?: boolean;
  slugAvailable?: boolean;
  slugErrorType?: string | null;
  canResetSlug?: boolean;
  hasExistingWorkspaces?: boolean;
  /** The new workspace receives a local workspace's content. */
  movingLocalWorkspace?: boolean;
  paidRequired?: boolean;
  billingInterval?: 'month' | 'year';
  /** Per-seat Plus pricing; `undefined`/`null` = not loaded, prices hidden. */
  pricing?: CreateWorkspacePricing | null;
  /** Normalized referral state for this paid workspace checkout. */
  referralOffer?: CheckoutReferralOffer | null;
  onWorkspaceNameChange: (value: string) => void;
  onWorkspaceSlugChange: (value: string) => void;
  onResetWorkspaceSlug: () => void;
  onBackToWorkspace?: () => void;
  onBillingIntervalChange?: (value: 'month' | 'year') => void;
  onSubmit: () => void;
}

export function CreateWorkspacePage({
  workspaceName,
  workspaceSlug,
  error = null,
  creating = false,
  creatingLabel,
  submitDisabled = false,
  creationOptions,
  savedRequests,
  slugChecking = false,
  slugAvailable = false,
  slugErrorType = null,
  canResetSlug = false,
  hasExistingWorkspaces = false,
  movingLocalWorkspace = false,
  paidRequired = false,
  billingInterval = 'year',
  pricing = null,
  referralOffer = null,
  onWorkspaceNameChange,
  onWorkspaceSlugChange,
  onResetWorkspaceSlug,
  onBackToWorkspace,
  onBillingIntervalChange,
  onSubmit,
}: CreateWorkspacePageProps) {
  const { t } = useTranslation();
  const canSubmit =
    !creating &&
    !submitDisabled &&
    Boolean(workspaceName.trim()) &&
    !slugChecking &&
    !slugErrorType &&
    slugAvailable;

  return (
    <div data-testid="create-workspace-page" {...stylex.props(layoutStyles.page)}>
      <div {...stylex.props(layoutStyles.content)}>
        {onBackToWorkspace ? (
          <Button
            type="button"
            variant="ghost"
            size="small"
            onClick={onBackToWorkspace}
            disabled={creating}
            xstyle={styles.back}
          >
            <ArrowLeft {...stylex.props(surface.smallIcon)} />
            {t('organization.backToPreviousWorkspace', 'Back to previous workspace')}
          </Button>
        ) : null}

        {savedRequests ? <div {...stylex.props(styles.savedRequests)}>{savedRequests}</div> : null}

        <Card.Root xstyle={styles.card}>
          <Card.Header {...stylex.props(surface.center)}>
            <div {...stylex.props(styles.hero)} aria-hidden="true">
              <img src={lodyLogo} alt="" draggable={false} {...stylex.props(styles.heroMark)} />
            </div>
            <Card.Title as="h1" {...stylex.props(surface.authTitle, styles.title)}>
              {movingLocalWorkspace
                ? t('localWorkspace.move.title')
                : paidRequired
                  ? t('organization.createPlusWorkspaceTitle', 'Create a Plus workspace')
                  : hasExistingWorkspaces
                    ? t('organization.createNewWorkspace', 'Create new workspace')
                    : t('organization.welcomeTitle', 'Welcome to Lody')}
            </Card.Title>
            <Card.Description {...stylex.props(styles.description)}>
              {movingLocalWorkspace
                ? t(
                    paidRequired
                      ? 'localWorkspace.move.descriptionPaid'
                      : 'localWorkspace.move.description'
                  )
                : paidRequired
                  ? t(
                      'organization.createPlusWorkspaceDescription',
                      'Your free workspace limit is full. This workspace will activate after checkout.'
                    )
                  : hasExistingWorkspaces
                    ? t('organization.createNewWorkspaceDescription')
                    : t(
                        'organization.welcomeDescription',
                        "Let's create your first workspace to get started"
                      )}
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (canSubmit) onSubmit();
              }}
              {...stylex.props(styles.formStack)}
            >
              <div {...stylex.props(styles.fieldStack)}>
                <UiField.Label htmlFor="workspace-name">
                  {t('organization.workspaceName', 'Workspace name')}
                </UiField.Label>
                <Input
                  id="workspace-name"
                  type="text"
                  placeholder={t('organization.workspaceNamePlaceholder', 'My workspace')}
                  value={workspaceName}
                  onChange={(event) => onWorkspaceNameChange(event.target.value)}
                  disabled={creating}
                  aria-invalid={Boolean(error) || undefined}
                  aria-describedby={error ? WORKSPACE_NAME_ERROR_ID : undefined}
                />
                {error ? (
                  <p id={WORKSPACE_NAME_ERROR_ID} role="alert" {...stylex.props(surface.error)}>
                    {error}
                  </p>
                ) : null}
                <p {...stylex.props(surface.hint)}>
                  {t(
                    'organization.workspaceNameHint',
                    'You can change this name later in settings'
                  )}
                </p>
              </div>

              <div {...stylex.props(styles.fieldStack)}>
                <div {...stylex.props(styles.between)}>
                  <UiField.Label htmlFor="workspace-slug">
                    {t('organization.workspaceSlug', 'Workspace slug')}
                  </UiField.Label>
                  <div {...stylex.props(styles.row)}>
                    {canResetSlug ? (
                      <button
                        type="button"
                        {...stylex.props(styles.reset)}
                        onClick={onResetWorkspaceSlug}
                        disabled={creating}
                      >
                        {t('organization.workspaceSlugReset')}
                      </button>
                    ) : null}
                    {workspaceSlug && !slugErrorType && (slugChecking || slugAvailable) ? (
                      <span
                        role="status"
                        aria-live="polite"
                        {...stylex.props(
                          styles.slugStatus,
                          slugAvailable && !slugChecking && styles.slugStatusAvailable
                        )}
                      >
                        {slugChecking ? (
                          <>
                            <Spinner size="small" />
                            {t('organization.workspaceSlugChecking', 'Checking availability…')}
                          </>
                        ) : (
                          <>
                            <Check size={13} strokeWidth={2} aria-hidden="true" />
                            {t('organization.workspaceSlugAvailable', 'Slug available')}
                          </>
                        )}
                      </span>
                    ) : null}
                  </div>
                </div>

                <Input
                  id="workspace-slug"
                  type="text"
                  placeholder={t('organization.workspaceSlugPlaceholder', 'my-workspace')}
                  value={workspaceSlug}
                  onChange={(event) => onWorkspaceSlugChange(event.target.value)}
                  disabled={creating}
                  aria-invalid={Boolean(slugErrorType) || undefined}
                  aria-describedby={slugErrorType ? WORKSPACE_SLUG_ERROR_ID : undefined}
                  xstyle={styles.slugInput}
                />
                {slugErrorType ? (
                  <p
                    id={WORKSPACE_SLUG_ERROR_ID}
                    role="alert"
                    {...stylex.props(surface.smallError)}
                  >
                    {t(`organization.workspaceSlugError.${slugErrorType}`)}
                  </p>
                ) : null}
              </div>

              {creationOptions}

              {paidRequired ? (
                <div {...stylex.props(styles.fieldStack, styles.billing)}>
                  <div {...stylex.props(styles.billingHeading)}>
                    {t('organization.plusBillingInterval', 'Billing interval')}
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('organization.plusBillingInterval', 'Billing interval')}
                    {...stylex.props(styles.intervals)}
                  >
                    {(['year', 'month'] as const).map((value) => {
                      const option = resolveCheckoutOffer({
                        interval: value,
                        pricing,
                        referralOffer,
                      });
                      const selected = billingInterval === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => onBillingIntervalChange?.(value)}
                          disabled={creating}
                          {...stylex.props(
                            styles.interval,
                            selected ? styles.intervalSelected : styles.intervalUnselected
                          )}
                        >
                          <span {...stylex.props(styles.intervalLabel)}>
                            {value === 'year'
                              ? `${t('billing.yearly', 'Yearly')} (${t('billing.yearlySaveBadge', 'Save 20%')})`
                              : t('billing.monthly', 'Monthly')}
                          </span>
                          {option.regularPerSeatMonthCents !== null ? (
                            <span {...stylex.props(styles.intervalPrice)}>
                              {option.discountedPerSeatMonthCents !== null ? (
                                <>
                                  <s>{formatUsd(option.regularPerSeatMonthCents)}</s>{' '}
                                </>
                              ) : null}
                              {t('organization.plusPricePerSeatMonth', {
                                price: formatUsd(
                                  option.discountedPerSeatMonthCents ??
                                    option.regularPerSeatMonthCents
                                ),
                              })}
                              {value === 'year' ? (
                                <>
                                  {' · '}
                                  {t('organization.plusPriceBilledYearly')}
                                </>
                              ) : null}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                  <CheckoutOfferNotice
                    notice={
                      resolveCheckoutOffer({
                        interval: billingInterval,
                        pricing,
                        referralOffer,
                      }).notice
                    }
                    disabled={creating}
                  />
                  <p {...stylex.props(surface.hint)}>
                    {t(
                      'organization.plusBillingHelp',
                      'Plus is billed per accepted workspace member. Stripe shows the final total before payment.'
                    )}
                  </p>
                  <PricingPageLink />
                </div>
              ) : null}

              <Button
                type="submit"
                size="large"
                disabled={!canSubmit}
                xstyle={[surface.fullWidth, styles.submit]}
              >
                {creating ? (
                  <span {...stylex.props(surface.row)}>
                    <Spinner
                      diameter="calc(var(--spacing) * 4)"
                      className={stylex.props(surface.spinnerMargin).className}
                    />
                    {creatingLabel ??
                      (paidRequired
                        ? t('billing.startingCheckout', 'Starting checkout…')
                        : t('common.creating', 'Creating…'))}
                  </span>
                ) : (
                  <span {...stylex.props(surface.row)}>
                    {paidRequired
                      ? t('organization.continueToCheckout', 'Continue to checkout')
                      : t('organization.createWorkspace', 'Create workspace')}
                    <ArrowRight {...stylex.props(surface.smallIcon, styles.trailingIcon)} />
                  </span>
                )}
              </Button>

              {paidRequired ? <SubscribeConsentNotice {...stylex.props(surface.center)} /> : null}
            </form>
          </Card.Content>
        </Card.Root>
      </div>
    </div>
  );
}

const styles = stylex.create({
  card: {
    padding: space[6],
    gap: space[6],
  },
  savedRequests: { marginBottom: space[4] },
  hero: {
    boxSizing: 'border-box',
    marginInline: 'auto',
    marginBottom: space[2],
    display: 'flex',
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    backgroundImage: sheen.raised,
    boxShadow: shadow.raised,
  },
  heroMark: {
    width: 34,
    height: 34,
    objectFit: 'contain',
    userSelect: 'none',
    pointerEvents: 'none',
  },
  title: {
    textWrap: 'balance',
  },
  description: {
    whiteSpace: 'pre-line',
    textWrap: 'balance',
  },
  formStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
  },
  fieldStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  submit: {
    marginTop: space[1],
  },
  slugInput: {
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  },
  back: { marginBottom: space[2], marginLeft: `calc(${space[2]} * -1)` },
  between: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  row: { display: 'flex', alignItems: 'center', gap: space[2] },
  slugStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  slugStatusAvailable: {
    color: colors.success,
  },
  reset: {
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    borderRadius: radius.mini,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    pointerEvents: { default: 'auto', ':disabled': 'none' },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': FOCUS_RING },
  },
  billing: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[4],
  },
  billingHeading: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  intervals: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: space[1],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
    padding: space[1],
  },
  interval: {
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    paddingInline: space[2],
    paddingBlock: space[2],
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    textAlign: 'center',
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    pointerEvents: { default: 'auto', ':disabled': 'none' },
    outlineStyle: 'none',
    transitionProperty: 'color, background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  intervalSelected: {
    backgroundColor: colors.trayRaised,
    color: colors.label,
    boxShadow: {
      default: shadow.card,
      ':focus-visible': `${FOCUS_RING}, ${shadow.card}`,
    },
  },
  intervalUnselected: {
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    boxShadow: { default: 'none', ':focus-visible': FOCUS_RING },
  },
  intervalLabel: {
    display: 'block',
    fontVariantNumeric: 'tabular-nums',
  },
  intervalPrice: {
    marginTop: space[1],
    display: 'block',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 400,
    fontVariantNumeric: 'tabular-nums',
    textWrap: 'balance',
    color: colors.secondaryLabel,
  },
  trailingIcon: { marginLeft: space[2] },
});

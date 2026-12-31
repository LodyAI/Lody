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
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import type { ReactNode } from 'react';
import lodyLogo from '@/assets/lody-icon.png';
import { useWorkspaceSlugFeedback } from '@/hooks/use-workspace-slug-feedback';
import { E2eeNamedButton } from '../e2ee/e2ee-named-button';
import { WorkspaceSlugHint } from './workspace-slug-hint';
import { WorkspaceSlugStatus } from './workspace-slug-status';

import { Button } from '@lody/ui/button';
import { Alert } from '@lody/ui/alert';
import { Card } from '@lody/ui/card';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { field } from '@lody/ui/field/field.tokens.stylex';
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
    paddingTop: `max(${space[4]}, env(safe-area-inset-top, 0px))`,
    paddingBottom: `max(${space[4]}, env(safe-area-inset-bottom, 0px))`,
    paddingInline: space[4],
  },
  content: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    width: '100%',
    maxWidth: '28rem',
    flexShrink: 0,
    marginBlock: 'auto',
  },
});

const FOCUS_RING = `0 0 0 ${focus.ringWidth} ${colors.accent}`;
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
  /** A quiet way on under the button. */
  belowSubmit?: ReactNode;
  savedRequests?: ReactNode;
  slugChecking?: boolean;
  slugAvailable?: boolean;
  slugErrorType?: string | null;
  canResetSlug?: boolean;
  hasExistingWorkspaces?: boolean;
  onSwitchAccount?: () => void;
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
  belowSubmit,
  savedRequests,
  slugChecking = false,
  slugAvailable = false,
  slugErrorType = null,
  canResetSlug = false,
  hasExistingWorkspaces = false,
  onSwitchAccount,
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
  const name = workspaceName.trim();
  const canSubmit =
    !creating &&
    !submitDisabled &&
    Boolean(name) &&
    !slugChecking &&
    !slugErrorType &&
    slugAvailable;
  const feedback = useWorkspaceSlugFeedback({
    name,
    slug: workspaceSlug,
    error: slugErrorType,
    creating,
  });
  const notInAny = !hasExistingWorkspaces && !movingLocalWorkspace;
  const description = movingLocalWorkspace
    ? t(paidRequired ? 'localWorkspace.move.descriptionPaid' : 'localWorkspace.move.description')
    : paidRequired
      ? t(
          'organization.createPlusWorkspaceDescription',
          'Your free workspace limit is full. This workspace will activate after checkout.'
        )
      : hasExistingWorkspaces
        ? null
        : t('organization.welcomeDescription', "Let's create your first workspace to get started");

  return (
    <div data-testid="create-workspace-page" {...stylex.props(layoutStyles.page)}>
      <div {...stylex.props(layoutStyles.content)}>
        {onBackToWorkspace ? (
          <E2eeNamedButton
            type="button"
            variant="ghost"
            size="small"
            onClick={onBackToWorkspace}
            disabled={creating}
            xstyle={styles.back}
          >
            <ArrowLeft {...stylex.props(surface.smallIcon)} />
            {t('organization.backToPreviousWorkspace', 'Back to previous workspace')}
          </E2eeNamedButton>
        ) : null}

        {savedRequests}
        <Card.Root xstyle={styles.card}>
          <Card.Header {...stylex.props(surface.center, surface.authTitle)}>
            <div {...stylex.props(styles.hero)} aria-hidden="true">
              <img src={lodyLogo} alt="" draggable={false} {...stylex.props(styles.heroMark)} />
            </div>
            <Card.Title as="h1">
              {movingLocalWorkspace
                ? t('localWorkspace.move.title')
                : paidRequired
                  ? t('organization.createPlusWorkspaceTitle', 'Create a Plus workspace')
                  : hasExistingWorkspaces
                    ? t('workspace.newWorkspace')
                    : t('organization.welcomeTitle', 'Welcome to Lody')}
            </Card.Title>
            {description && (
              <Card.Description {...stylex.props(styles.description)}>
                {description}
              </Card.Description>
            )}
          </Card.Header>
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
                onChange={(event) => {
                  if (!canResetSlug) feedback.onEdit();
                  onWorkspaceNameChange(event.target.value);
                }}
                onBlur={feedback.onBlur}
                disabled={creating}
              />
            </div>

            <div {...stylex.props(styles.fieldStack)}>
              <div {...stylex.props(styles.labelRow)}>
                <UiField.Label htmlFor="workspace-slug">
                  {t('organization.workspaceSlug', 'Workspace handle')}
                </UiField.Label>
                <WorkspaceSlugStatus
                  workspaceName={workspaceName}
                  checking={feedback.showStatus && slugChecking}
                  available={feedback.showStatus && slugAvailable}
                  onReset={canResetSlug && !creating ? onResetWorkspaceSlug : undefined}
                />
              </div>
              <Input
                id="workspace-slug"
                type="text"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder={t('organization.workspaceSlugPlaceholder', 'my-workspace')}
                value={workspaceSlug}
                onChange={(event) => {
                  feedback.onEdit();
                  onWorkspaceSlugChange(event.target.value);
                }}
                onBlur={feedback.onBlur}
                disabled={creating}
                aria-invalid={Boolean(feedback.error) || undefined}
                aria-describedby={WORKSPACE_SLUG_ERROR_ID}
                xstyle={styles.slug}
              />
              <WorkspaceSlugHint id={WORKSPACE_SLUG_ERROR_ID} error={feedback.error} />
            </div>

            {creationOptions}

            {paidRequired ? (
              <div {...stylex.props(styles.fieldStack)}>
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
              {creating && <Spinner size="small" />}
              <span {...stylex.props(styles.truncate)}>
                {creating
                  ? (creatingLabel ??
                    (paidRequired
                      ? t('billing.startingCheckout', 'Starting checkout…')
                      : t('common.creating', 'Creating…')))
                  : paidRequired
                    ? t('organization.continueToCheckout', 'Continue to checkout')
                    : name
                      ? t('organization.createWorkspaceNamed', { name })
                      : t('organization.createWorkspace', 'Create workspace')}
              </span>
              {!creating && <ArrowRight {...stylex.props(surface.smallIcon)} aria-hidden="true" />}
            </Button>
            {/* Below the button, which stays under the pointer for the next try. */}
            {error && (
              <Alert.Root tone="danger">
                <Alert.Description>{error}</Alert.Description>
              </Alert.Root>
            )}

            {paidRequired ? <SubscribeConsentNotice {...stylex.props(surface.center)} /> : null}
          </form>
        </Card.Root>
        {belowSubmit || (notInAny && onSwitchAccount) ? (
          <div {...stylex.props(styles.links)}>
            {belowSubmit}
            {notInAny && onSwitchAccount && (
              <Button variant="ghost" size="small" disabled={creating} onClick={onSwitchAccount}>
                {t('e2ee.team.switchAccount')}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const styles = stylex.create({
  card: {
    padding: { default: space[6], '@media (max-width: 420px)': space[4] },
    gap: space[6],
  },
  hero: {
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
    gap: field.gap,
    // Safari on a phone zooms into a field with smaller text.
    [field.text]: { default: text.subheadlineSize, '@media (max-width: 520px)': text.headlineSize },
  },
  labelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    // The label keeps its line, whatever its status says: a second one would move the form.
    whiteSpace: 'nowrap',
  },
  slug: { fontFamily: 'var(--font-mono)' },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
  submit: { marginTop: space[1] },
  links: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: space[2] },
  back: {
    alignSelf: 'flex-start',
    marginInlineStart: `calc(${space[2]} * -1)`,
    textAlign: 'start',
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
});

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CreditCard, Shield, User } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { getServerNow } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Select } from '@lody/ui/select';
import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { Dialog } from '@/ui/dialog';
import { SeatCostRow } from './seat-cost-row';
import { settingsSurface as surface } from './surface';
import { discountBadgeValues, resolvePromoCampaignName } from './discount-badge-values';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: space[4] },
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  /** A note inside the dialog's form is the region rung: a fill, no edge. */
  note: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  loading: { display: 'flex', alignItems: 'center', gap: space[2] },
  option: { display: 'flex', alignItems: 'center', gap: space[2] },
  optionIcon: { width: '14px', height: '14px', flexShrink: 0, color: colors.tertiaryLabel },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
  costLine: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[4],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  amount: { fontVariantNumeric: 'tabular-nums' },
  amountGroup: { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1.5] },
  amountRegular: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  /** The amounts of an approval, short enough to stay beside its buttons. */
  amounts: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space[2], margin: 0 },
  phrase: { display: 'block' },
  afterAmounts: { marginTop: space[2] },
  costNote: {
    margin: 0,
    marginTop: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  billingAction: {
    marginTop: space[2],
  },
  /** The renewal forecast is separated from the prorated charge lines by a hairline rule. */
  renewal: {
    marginTop: space[3],
    paddingTop: space[2],
    borderTopWidth: '0.5px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
});

export type InviteMemberRole = 'member' | 'admin';

/**
 * What accepting one more invitation costs, as resolved by
 * `billing:getWorkspaceSeatInvitePreview`. `not_billed` covers free workspaces
 * and gift/enterprise entitlements that are not billed per seat.
 */
export type { SeatInvitePreview } from '@lody/cloud-api';
import type { SeatInvitePreview } from '@lody/cloud-api';

export function isSeatInvitePreviewReady(preview?: SeatInvitePreview | null): boolean {
  return preview != null && (preview.status === 'not_billed' || preview.proratedAmount !== null);
}

/** A price estimate is enough to invite; admission also needs current payment readiness. */
export function isSeatAdmissionReady(preview?: SeatInvitePreview | null): boolean {
  return (
    isSeatInvitePreviewReady(preview) && (preview?.status !== 'billed' || !preview.paymentAction)
  );
}

export function SeatAdmissionActions({
  preview,
  pending,
  onRefresh,
  onOpenBilling,
}: {
  preview?: SeatInvitePreview | null;
  pending: boolean;
  onRefresh?: () => void;
  onOpenBilling?: () => void;
}) {
  const { t } = useTranslation();
  if (preview?.status !== 'billed' || !preview.paymentAction) return null;
  const blocked = preview.paymentAction !== 'refresh';
  return (
    <>
      {onRefresh && (
        <Button variant={blocked ? 'ghost' : 'primary'} disabled={pending} onClick={onRefresh}>
          {t('billing.seatRefreshPayment')}
        </Button>
      )}

      {blocked &&
        (onOpenBilling ? (
          <Button disabled={pending} onClick={onOpenBilling}>
            {t(
              preview.paymentAction === 'method_required'
                ? 'billing.seatResolveMethod'
                : 'billing.seatResolvePayment'
            )}
          </Button>
        ) : (
          <p>{t('billing.seatResolveOnWeb')}</p>
        ))}
    </>
  );
}

export type InviteDraft = { email: string; role: InviteMemberRole };

export interface InviteMemberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceName: string;
  /** Free-plan member cap; null when the workspace is paid. */
  memberLimit?: number | null;
  memberLimitReached?: boolean;
  /** Whether this surface may navigate to billing purchase controls. */
  billingUiAvailable?: boolean;
  hasAdminPermission?: boolean;
  /** `undefined` while loading; `null` when seat billing state is unavailable. */
  seatPreview?: SeatInvitePreview | null;
  onRefreshSeatPreview?: () => void;
  refreshingSeatPreview?: boolean;
  /** An invitation that failed, to correct and send again. */
  initial?: InviteDraft | null;
  /** Sends in the background; the caller closes the dialog. */
  onInvite: (email: string, role: InviteMemberRole) => void;
  onOpenBilling?: () => void;
}

/**
 * Invite dialog shared by the desktop and mobile account settings. A paid
 * workspace accrues a prorated fee when a member joins and collects it later.
 * Sending an invitation itself never incurs a charge.
 */
export function InviteMemberDialog({
  open,
  onOpenChange,
  workspaceName,
  memberLimit = null,
  memberLimitReached = false,
  billingUiAvailable = true,
  hasAdminPermission = false,
  seatPreview,
  onRefreshSeatPreview,
  refreshingSeatPreview = false,
  initial = null,
  onInvite,
  onOpenBilling,
}: InviteMemberDialogProps) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<InviteMemberRole>('member');
  const [emailTouched, setEmailTouched] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const emailInputRef = useRef<HTMLInputElement>(null);

  // Reopening the dialog must not resurrect the previous draft.
  useEffect(() => {
    if (!open) return;
    setEmail(initial?.email ?? '');
    setRole(initial?.role ?? 'member');
    setEmailTouched(false);
    setSubmitAttempted(false);
  }, [initial, open]);

  const trimmedEmail = email.trim();
  const emailInvalid = trimmedEmail.length > 0 && !EMAIL_PATTERN.test(trimmedEmail);
  const showEmailError = emailInvalid && (emailTouched || submitAttempted);

  const submit = () => {
    if (!trimmedEmail || !isSeatInvitePreviewReady(seatPreview)) return;
    if (emailInvalid) {
      setSubmitAttempted(true);
      emailInputRef.current?.focus();
      return;
    }
    onInvite(trimmedEmail, role);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content>
        <Dialog.Header>
          <Dialog.Title>
            {memberLimitReached
              ? t(
                  billingUiAvailable
                    ? 'workspace.invite.limitTitle'
                    : 'workspace.invite.mobileLimitTitle'
                )
              : t('workspace.invite.titleWithWorkspace', { workspace: workspaceName })}
          </Dialog.Title>
          <Dialog.Description>
            {memberLimitReached
              ? t('workspace.invite.limitDescription', { limit: memberLimit ?? 3 })
              : t('workspace.invite.description')}
          </Dialog.Description>
        </Dialog.Header>

        {memberLimitReached ? (
          <p {...stylex.props(surface.formBlock, styles.note)}>
            {t(
              billingUiAvailable
                ? 'workspace.invite.limitAlertDescription'
                : 'workspace.invite.mobileLimitAlertDescription'
            )}
          </p>
        ) : (
          <div {...stylex.props(styles.form)}>
            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor="invite-email">{t('workspace.invite.email')}</UiField.Label>
              <Input
                ref={emailInputRef}
                id="invite-email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                onBlur={() => {
                  if (email.trim().length > 0) setEmailTouched(true);
                }}
                onKeyDown={handleKeyDown}
                placeholder={t('workspace.invite.emailPlaceholder')}
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={showEmailError || undefined}
                aria-describedby={showEmailError ? 'invite-email-error' : undefined}
              />
              {showEmailError ? (
                <UiField.Error id="invite-email-error" role="alert">
                  {t('workspace.invite.invalidEmail')}
                </UiField.Error>
              ) : null}
            </div>

            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor="invite-role">{t('workspace.invite.role')}</UiField.Label>
              <Select.Root
                items={[
                  { value: 'member', label: t('organization.role.member') },
                  { value: 'admin', label: t('organization.role.admin') },
                ]}
                value={role}
                onValueChange={(value) => {
                  if (value != null) setRole(value as InviteMemberRole);
                }}
              >
                <Select.Trigger id="invite-role">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="member">
                    <div {...stylex.props(styles.option)}>
                      <User {...stylex.props(styles.optionIcon)} />
                      <span>{t('organization.role.member')}</span>
                    </div>
                  </Select.Item>
                  <Select.Item value="admin">
                    <div {...stylex.props(styles.option)}>
                      <Shield {...stylex.props(styles.optionIcon)} />
                      <span>{t('organization.role.admin')}</span>
                    </div>
                  </Select.Item>
                </Select.Content>
              </Select.Root>
              <UiField.Description>
                {role === 'admin'
                  ? t('workspace.invite.roleHintAdmin')
                  : t('workspace.invite.roleHintMember')}
              </UiField.Description>
            </div>

            <SeatCostNotice
              preview={seatPreview}
              onOpenBilling={billingUiAvailable ? onOpenBilling : undefined}
              onRefresh={onRefreshSeatPreview}
              refreshing={refreshingSeatPreview}
            />
          </div>
        )}

        <Dialog.Footer>
          <Button variant="secondary" size="small" onClick={() => onOpenChange(false)}>
            {memberLimitReached ? t('common.close') : t('common.cancel')}
          </Button>
          {memberLimitReached ? (
            hasAdminPermission &&
            billingUiAvailable &&
            onOpenBilling && (
              <Button
                size="small"
                onClick={() => {
                  onOpenChange(false);
                  onOpenBilling();
                }}
              >
                <CreditCard {...stylex.props(styles.icon)} />
                {t('workspace.invite.upgradeButton')}
              </Button>
            )
          ) : (
            <Button
              size="small"
              onClick={submit}
              disabled={!trimmedEmail || !isSeatInvitePreviewReady(seatPreview)}
            >
              {t('common.invite')}
            </Button>
          )}
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Admission accrues a daily-prorated charge; collection happens later. */
export function SeatCostNotice({
  preview,
  onOpenBilling,
  onRefresh,
  refreshing = false,
  mode = 'invite',
}: {
  preview?: SeatInvitePreview | null;
  onOpenBilling?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  mode?: 'invite' | 'approve' | 'approve-compact';
}) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n?.resolvedLanguage ?? i18n?.language);
  const [, refreshPromoBoundary] = useState(0);
  useReferralPolicyRefresh(
    preview?.status === 'billed' ? preview.promoEndsAt : undefined,
    refreshPromoBoundary
  );
  const compact = mode === 'approve-compact';
  const formatDate = (value: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(value);

  const renderUnavailable = () => {
    if (refreshing) {
      return (
        <div {...stylex.props(surface.formBlock, styles.note, styles.loading)}>
          <Spinner size="small" />
          {t('workspace.invite.seat.loading')}
        </div>
      );
    }
    if (!onRefresh) {
      return (
        <p role="status" {...stylex.props(surface.formBlock, styles.note)}>
          {t('workspace.invite.seat.unavailable')}
        </p>
      );
    }
    return (
      <div {...stylex.props(surface.formBlock)}>
        <p role="status" {...stylex.props(styles.note)}>
          {t('workspace.invite.seat.unavailable')}
        </p>
        <div {...stylex.props(styles.billingAction)}>
          <Button variant="secondary" size="small" onClick={onRefresh}>
            {t('common.refresh')}
          </Button>
        </div>
      </div>
    );
  };

  if (preview === null) return renderUnavailable();

  if (preview === undefined) {
    return (
      <div {...stylex.props(surface.formBlock, styles.note, styles.loading)}>
        <Spinner size="small" />
        {t('workspace.invite.seat.loading')}
      </div>
    );
  }

  if (preview.status === 'not_billed') {
    // A free workspace has no seat billing at all — say nothing rather than
    // adding an empty cost box below the form.
    if (preview.reason === 'free') return null;
    if (compact && preview.availableSeats !== 0)
      return (
        <dl {...stylex.props(surface.formBlock, styles.amounts)}>
          <SeatCostRow
            label={t(
              preview.availableSeats === undefined
                ? 'workspace.invite.seat.inPlan'
                : 'workspace.invite.seat.prepaidSeat'
            )}
            detail={
              preview.availableSeats !== undefined &&
              t('workspace.invite.seat.prepaidLeft', { count: preview.availableSeats })
            }
          >
            {t('workspace.invite.seat.noCharge')}
          </SeatCostRow>
        </dl>
      );
    return (
      <p {...stylex.props(surface.formBlock, styles.note)}>
        {preview.availableSeats !== undefined
          ? t('workspace.invite.seat.available', { count: preview.availableSeats })
          : t('workspace.invite.seat.covered')}
      </p>
    );
  }

  const formatAmount = (amount: number) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: preview.currency ?? 'usd',
      currencyDisplay: 'narrowSymbol',
    }).format(amount / 100);
  if (preview.proratedAmount === null) return renderUnavailable();
  const yearly = preview.interval === 'year';
  const promoExpired = preview.promoEndsAt != null && getServerNow() >= preview.promoEndsAt;
  const effectiveProratedAmount =
    promoExpired && preview.regularProratedAmount != null
      ? preview.regularProratedAmount
      : preview.proratedAmount;
  const promoPercent = promoExpired ? 0 : (preview.promoDiscountPercent ?? 0);
  const customPromoName =
    promoPercent > 0 ? resolvePromoCampaignName(preview.promoName, i18n?.language) : null;
  const showRegularProrated =
    promoPercent > 0 &&
    preview.regularProratedAmount != null &&
    preview.regularProratedAmount > effectiveProratedAmount;
  const paymentBlocked =
    preview.paymentAction === 'payment_required' || preview.paymentAction === 'method_required';
  const endDate = preview.currentPeriodEnd == null ? null : formatDate(preview.currentPeriodEnd);
  const invoiceDate = preview.invoiceAt == null ? null : formatDate(preview.invoiceAt);
  const billedAtRenewal =
    mode !== 'invite' && !yearly && endDate !== null && endDate === invoiceDate;
  const promoBadge =
    promoPercent > 0 ? (
      <Badge tone="success">
        {(() => {
          const badgeText = t(
            yearly ? 'billing.promoYearlyExtraBadge' : 'billing.promoMonthlyOfferBadge',
            discountBadgeValues(promoPercent)
          );
          return customPromoName ? `${customPromoName} · ${badgeText}` : badgeText;
        })()}
      </Badge>
    ) : null;
  const regularAmount = showRegularProrated ? (
    <s {...stylex.props(styles.amountRegular)}>{formatAmount(preview.regularProratedAmount!)}</s>
  ) : null;
  const amountDue = t('workspace.invite.seat.approxAmount', {
    amount: formatAmount(effectiveProratedAmount),
  });
  const paymentNote = preview.paymentAction && (
    <p role="status" {...stylex.props(styles.costNote, compact && styles.afterAmounts)}>
      {t(
        preview.paymentAction === 'method_required'
          ? 'workspace.invite.seat.methodRequired'
          : preview.paymentAction === 'payment_required'
            ? 'workspace.invite.seat.paymentRequired'
            : 'workspace.invite.seat.paymentCheck'
      )}
    </p>
  );
  const promoNote =
    promoPercent > 0 && preview.promoEndsAt != null ? (
      <p {...stylex.props(styles.costNote, compact && styles.afterAmounts)}>
        {t(
          yearly
            ? 'workspace.invite.seat.promoNoteYearlyUntil'
            : 'workspace.invite.seat.promoNoteUntil',
          {
            ...discountBadgeValues(promoPercent),
            date: formatDate(preview.promoEndsAt - 1),
          }
        )}
      </p>
    ) : null;
  if (compact)
    return (
      <div {...stylex.props(surface.formBlock)}>
        <dl {...stylex.props(styles.amounts)}>
          <SeatCostRow
            label={t('workspace.invite.seat.newSeats', { count: preview.addedSeats ?? 1 })}
            detail={
              <>
                <span>
                  {invoiceDate
                    ? t('workspace.invite.seat.due', { date: invoiceDate })
                    : t(
                        yearly
                          ? 'workspace.invite.seat.dueMonthlyBill'
                          : 'workspace.invite.seat.dueRenewal'
                      )}
                </span>
                {endDate && !billedAtRenewal ? (
                  <span {...stylex.props(styles.phrase)}>
                    {t('workspace.invite.seat.proratedThrough', { date: endDate })}
                  </span>
                ) : (
                  <> · {t('workspace.invite.seat.prorated')}</>
                )}
                {promoBadge && <> {promoBadge}</>}
              </>
            }
          >
            {regularAmount} {amountDue}
          </SeatCostRow>
          <SeatCostRow
            label={t(
              yearly
                ? 'workspace.invite.seat.newYearlyTotal'
                : 'workspace.invite.seat.newMonthlyTotal'
            )}
            detail={
              preview.nextRenewalAmount === null
                ? t('workspace.invite.seat.totalUnknownDetail')
                : t('workspace.invite.seat.memberCount', { count: preview.nextSeatCount })
            }
          >
            {preview.nextRenewalAmount === null
              ? t('workspace.invite.seat.totalUnknown')
              : formatAmount(preview.nextRenewalAmount)}
          </SeatCostRow>
        </dl>
        {paymentNote}
        {promoNote}
      </div>
    );
  return (
    <div {...stylex.props(surface.formBlock)}>
      <div {...stylex.props(styles.costLine)}>
        <span>{t('workspace.invite.seat.addsSeats', { count: preview.addedSeats ?? 1 })}</span>
        <span {...stylex.props(styles.amountGroup)}>
          {promoBadge}
          {regularAmount}
          <span {...stylex.props(styles.amount)}>{amountDue}</span>
        </span>
      </div>
      {paymentNote}
      {preview.paymentAction && onOpenBilling && (
        <div {...stylex.props(styles.billingAction)}>
          <Button variant="secondary" size="small" onClick={onOpenBilling}>
            {t('workspace.invite.seat.manageBilling')}
          </Button>
        </div>
      )}
      {!paymentBlocked && (
        <>
          {promoNote}
          {invoiceDate && endDate ? (
            <p {...stylex.props(styles.costNote)}>
              {t(
                yearly
                  ? mode === 'invite'
                    ? 'workspace.invite.seat.summaryInviteYear'
                    : 'workspace.invite.seat.summaryApproveYear'
                  : mode === 'invite'
                    ? 'workspace.invite.seat.summaryInviteMonth'
                    : billedAtRenewal
                      ? 'workspace.invite.seat.summaryApproveAtRenewal'
                      : 'workspace.invite.seat.summaryApproveMonth',
                { endDate, invoiceDate }
              )}
            </p>
          ) : (
            <>
              {mode === 'invite' && (
                <p {...stylex.props(styles.costNote)}>
                  {t('workspace.invite.seat.acceptanceNote')}
                </p>
              )}
              <p {...stylex.props(styles.costNote)}>
                {yearly
                  ? t('workspace.invite.seat.chargeNoteYear')
                  : t('workspace.invite.seat.chargeNoteMonth')}
              </p>
            </>
          )}
          {preview.nextRenewalAmount === null && (
            <p {...stylex.props(styles.costNote, styles.renewal)}>
              {t('workspace.invite.seat.renewalUnknown')}
            </p>
          )}
          {endDate && preview.nextRenewalAmount !== null && (
            <p {...stylex.props(styles.costNote, styles.renewal)}>
              {t(
                yearly
                  ? 'workspace.invite.seat.renewalYear'
                  : billedAtRenewal
                    ? 'workspace.invite.seat.renewalMonthlyTotal'
                    : 'workspace.invite.seat.renewalMonth',
                {
                  date: endDate,
                  amount: formatAmount(preview.nextRenewalAmount),
                  seats: preview.nextSeatCount,
                }
              )}
            </p>
          )}
        </>
      )}
    </div>
  );
}

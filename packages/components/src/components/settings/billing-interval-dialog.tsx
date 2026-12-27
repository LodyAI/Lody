import type { CloudApi } from '@lody/cloud-api';
import type { FunctionReturnType } from 'convex/server';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { Dialog } from '@/ui/dialog';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { settingsSurface } from './surface';
import { discountBadgeValues, resolvePromoCampaignName } from './discount-badge-values';

export type IntervalPreview = FunctionReturnType<
  CloudApi['billing']['previewSubscriptionIntervalChange']
>;
export type IntervalResult = FunctionReturnType<CloudApi['billing']['setSubscriptionInterval']>;
const styles = stylex.create({
  stack: { display: 'flex', flexDirection: 'column', gap: space[2] },
  line: {
    display: 'flex',
    justifyContent: 'space-between',
    gap: space[4],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  lineTotal: {
    paddingTop: space[2],
    borderTopWidth: '0.5px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontWeight: 500,
  },
  amount: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  note: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
  },
  error: { color: colors.destructive },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
});
const errorKeys: Record<string, string> = {
  payment_status_unavailable: 'billing.switchPaymentRefreshError',
  interval_preview_required: 'billing.switchQuoteChanged',
  billing_timeline_in_progress: 'billing.switchProcessing',
  billing_transfer_in_progress: 'billing.switchProcessing',
  managed_subscription_interval: 'billing.switchManaged',
  no_active_subscription: 'billing.switchNoSubscription',
  billing_payment_required: 'billing.switchPaymentRequired',
  billing_payment_method_required: 'billing.switchPaymentMethodRequired',
  billing_pending_update_exists: 'billing.switchPendingExists',
  billing_settlement_history_required: 'billing.switchSettlementHistoryRequired',
  billing_seat_settlement_required: 'billing.switchSeatSettlementRequired',
};

export function BillingIntervalDialog({
  open,
  onOpenChange,
  interval,
  preview,
  pending,
  result,
  errorCode,
  onConfirm,
  onRetry,
  onPaymentMethod,
  onViewInvoices,
  onCancelSwitch,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  interval: 'month' | 'year';
  preview?: IntervalPreview;
  pending: boolean;
  result?: IntervalResult | null;
  errorCode?: string | null;
  onConfirm: () => void;
  onRetry: () => void;
  onPaymentMethod: () => void;
  onViewInvoices: () => void;
  onCancelSwitch?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const money = (value: number, currency = preview?.currency ?? 'usd') =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
    }).format(value / 100);
  const date = (value: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(value);
  const payment = result?.payment;
  const isPendingSwitch = result?.pending === true;
  const pendingTargetInterval = result?.pendingTargetInterval ?? interval;
  const outstanding = payment?.outstandingInvoices ?? [];
  const pendingInvoiceMatch =
    isPendingSwitch && result?.pendingInvoiceId
      ? outstanding.find((invoice) => invoice.id === result.pendingInvoiceId)
      : undefined;
  // Never fall back to an unrelated open invoice when pendingInvoiceId is known
  // but absent from `outstandingInvoices`; only trust exact ID match (or
  // direct payment fields when `outstandingInvoices` was not supplied).
  const hasUnmatchedPendingId =
    isPendingSwitch &&
    Boolean(result?.pendingInvoiceId) &&
    outstanding.length > 0 &&
    !pendingInvoiceMatch;
  const pendingAmountRemaining = isPendingSwitch
    ? hasUnmatchedPendingId
      ? undefined
      : (pendingInvoiceMatch?.amountRemaining ?? payment?.amountRemaining)
    : payment?.amountRemaining;
  const pendingCurrency = isPendingSwitch
    ? hasUnmatchedPendingId
      ? undefined
      : (pendingInvoiceMatch?.currency ?? payment?.currency)
    : payment?.currency;
  const paymentUrl = isPendingSwitch
    ? hasUnmatchedPendingId
      ? null
      : (pendingInvoiceMatch?.invoiceUrl ?? payment?.invoiceUrl ?? null)
    : (payment?.invoiceUrl ?? outstanding.find((invoice) => invoice.invoiceUrl)?.invoiceUrl);
  const terminalError =
    errorCode === 'managed_subscription_interval' || errorCode === 'no_active_subscription';
  const paymentRequired =
    payment?.status === 'required' || errorCode === 'billing_payment_required';
  const methodRequired = !result && errorCode === 'billing_payment_method_required';
  const needsRecovery = !result && Boolean(errorCode || preview === null);
  const checking = payment?.status === 'checking';
  const confirmDisabled = pending || !preview || Boolean(errorCode);

  const rows: Array<{ key: string; label: string; amount: number; total?: boolean }> = [];
  if (preview) {
    rows.push({
      key: 'seats',
      label: t(
        interval === 'year' ? 'billing.switchLineSeatsYearly' : 'billing.switchLineSeatsMonthly',
        {
          count: preview.quantity,
          price: money(preview.unitAmount),
        }
      ),
      amount: preview.subtotalAmount,
    });
    if (preview.promoDiscountAmount) {
      const customPromoName =
        preview.promoKind === 'campaign_once'
          ? resolvePromoCampaignName(preview.promoName, i18n.language)
          : null;
      const promoLabel =
        preview.promoKind === 'campaign_once' && preview.promoDiscountPercent
          ? customPromoName
            ? `${customPromoName} (${t(
                'billing.promoYearlyOfferBadge',
                discountBadgeValues(preview.promoDiscountPercent)
              )})`
            : t(
                'billing.switchPromoDiscountWithPercent',
                discountBadgeValues(preview.promoDiscountPercent)
              )
          : t('billing.upcomingDiscount');
      rows.push({ key: 'promo', label: promoLabel, amount: preview.promoDiscountAmount });
    }
    if (preview.accruedSeatAmount)
      rows.push({
        key: 'accrued',
        label: t('billing.switchAccruedSeats'),
        amount: preview.accruedSeatAmount,
      });
    if (preview.creditAmount)
      rows.push({
        key: 'credit',
        label: t('billing.switchLineCredit'),
        amount: preview.creditAmount,
      });
    if (preview.deferredToBalanceAmount)
      rows.push({
        key: 'deferred',
        label: t('billing.switchLineDeferredCredit'),
        amount: preview.deferredToBalanceAmount,
      });
    if (preview.taxAmount)
      rows.push({ key: 'tax', label: t('billing.switchTax'), amount: preview.taxAmount });
    if (preview.balanceAmount)
      rows.push({
        key: 'balance',
        label: t('billing.switchBalance'),
        amount: preview.balanceAmount,
      });
    if (preview.adjustmentAmount)
      rows.push({
        key: 'adjustments',
        label: t('billing.switchAdjustments'),
        amount: preview.adjustmentAmount,
      });
    rows.push({
      key: 'dueNow',
      label: t('billing.switchLineDueNow'),
      amount: preview.amountDueNow,
      total: true,
    });
  }
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content>
        <Dialog.Header>
          <Dialog.Title>
            {t(
              isPendingSwitch
                ? 'billing.switchPendingTitle'
                : result
                  ? 'billing.switchCompletedTitle'
                  : 'billing.switchIntervalDialogTitle'
            )}
          </Dialog.Title>
          <Dialog.Description>
            {isPendingSwitch
              ? t(
                  pendingTargetInterval === 'year'
                    ? 'billing.switchPendingDescriptionYear'
                    : 'billing.switchPendingDescriptionMonth'
                )
              : result
                ? t(
                    result.billingInterval === 'month'
                      ? 'billing.switchCompletedMonth'
                      : 'billing.switchCompletedYear'
                  )
                : t('billing.switchReviewDescription')}
          </Dialog.Description>
        </Dialog.Header>
        <div {...stylex.props(styles.stack)}>
          {result ? (
            <>
              <p role="status" {...stylex.props(styles.note)}>
                {isPendingSwitch
                  ? payment?.status === 'required' && pendingAmountRemaining !== undefined
                    ? t('billing.switchPendingOutstanding', {
                        amount: money(pendingAmountRemaining, pendingCurrency),
                      })
                    : t('billing.switchPendingChecking')
                  : payment?.status === 'required'
                    ? payment.amountRemaining === undefined
                      ? t('billing.switchOutstandingUncombined')
                      : t('billing.switchOutstanding', {
                          amount: money(payment.amountRemaining, payment.currency),
                        })
                    : t(
                        payment?.status === 'checking'
                          ? 'billing.switchPaymentChecking'
                          : 'billing.switchPaymentSettled'
                      )}
              </p>
              {errorCode && (
                <p role="alert" {...stylex.props(styles.note, styles.error)}>
                  {t(errorKeys[errorCode] ?? 'billing.switchPaymentRefreshError')}
                </p>
              )}
              {paymentRequired && !paymentUrl && (
                <p role="status" {...stylex.props(styles.note)}>
                  {t('billing.switchPaymentLinkUnavailable')}
                </p>
              )}
              {!isPendingSwitch && (outstanding.length > 1 || payment?.hasMore) && (
                <div {...stylex.props(styles.stack)}>
                  <p {...stylex.props(styles.note)}>
                    {t(
                      payment?.hasMore
                        ? 'billing.switchMoreInvoices'
                        : 'billing.switchMultipleInvoices',
                      { count: outstanding.length }
                    )}
                  </p>
                  {outstanding.map((invoice, index) => (
                    <div key={invoice.id} {...stylex.props(styles.line)}>
                      <span>{t('billing.switchInvoiceNumber', { number: index + 1 })}</span>
                      {invoice.invoiceUrl ? (
                        <a href={invoice.invoiceUrl} target="_blank" rel="noopener noreferrer">
                          {money(invoice.amountRemaining, invoice.currency)}
                        </a>
                      ) : (
                        <span>{money(invoice.amountRemaining, invoice.currency)}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {payment?.status !== 'settled' && !isPendingSwitch && (
                <div {...stylex.props(styles.actions)}>
                  <Button variant="ghost" size="small" disabled={pending} onClick={onViewInvoices}>
                    {t('billing.switchViewInvoices')}
                  </Button>
                  {paymentRequired && (
                    <>
                      <Button
                        variant="ghost"
                        size="small"
                        disabled={pending}
                        onClick={onPaymentMethod}
                      >
                        {t('billing.switchUpdatePaymentMethod')}
                      </Button>
                      <Button variant="ghost" size="small" disabled={pending} onClick={onRetry}>
                        {t('billing.switchCheckPayment')}
                      </Button>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {preview === undefined ? (
                <p {...stylex.props(styles.note)}>
                  <Spinner size="small" /> {t('billing.historyLoading')}
                </p>
              ) : preview === null && !errorCode ? (
                <p {...stylex.props(styles.note, styles.error)}>
                  {t('billing.switchPreviewError')}
                </p>
              ) : !preview ? null : preview.continuation ? (
                <p role="status" {...stylex.props(styles.note)}>
                  {t('billing.switchResumeDescription')}
                </p>
              ) : (
                <div {...stylex.props(settingsSurface.formBlock, styles.stack)}>
                  {rows.map((row) => (
                    <div
                      key={row.key}
                      data-billing-line={row.total ? 'due-now' : undefined}
                      {...stylex.props(styles.line, row.total && styles.lineTotal)}
                    >
                      <span>{row.label}</span>
                      <span {...stylex.props(styles.amount)}>{money(Number(row.amount))}</span>
                    </div>
                  ))}
                  {preview.nextRenewalAt && (
                    <p {...stylex.props(styles.note)}>
                      {preview.promoKind === 'campaign_once' && interval === 'year'
                        ? t('billing.switchRenewalDateStandardYearly', {
                            date: date(preview.nextRenewalAt),
                            amount: money(preview.subtotalAmount),
                          })
                        : t('billing.switchRenewalDate', { date: date(preview.nextRenewalAt) })}
                    </p>
                  )}
                  {preview.remainingCredit > 0 && (
                    <p {...stylex.props(styles.note)}>
                      {t('billing.switchCreditGenericNote', {
                        amount: money(preview.remainingCredit),
                      })}
                    </p>
                  )}
                </div>
              )}
              {errorCode && (
                <p role="alert" {...stylex.props(styles.note, styles.error)}>
                  {t(errorKeys[errorCode] ?? 'billing.switchRetryError')}
                </p>
              )}
              {needsRecovery && !terminalError && (
                <div {...stylex.props(styles.actions)}>
                  <Button variant="ghost" size="small" disabled={pending} onClick={onViewInvoices}>
                    {t('billing.switchViewInvoices')}
                  </Button>
                  {(paymentRequired || methodRequired) && (
                    <Button variant="ghost" size="small" disabled={pending} onClick={onRetry}>
                      {t('billing.switchRecheck')}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        <Dialog.Footer>
          {!(isPendingSwitch && onCancelSwitch) && (
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              {t(result ? 'common.close' : 'common.cancel')}
            </Button>
          )}
          {isPendingSwitch && onCancelSwitch && (
            <Button variant="secondary" disabled={pending} onClick={onCancelSwitch}>
              {t('billing.switchCancelPending')}
            </Button>
          )}
          {!result && needsRecovery && !terminalError && (
            <Button variant="secondary" disabled>
              {t('billing.switchIntervalConfirm')}
            </Button>
          )}
          {paymentRequired ? (
            paymentUrl ? (
              <Button
                disabled={pending}
                nativeButton={false}
                render={<a href={paymentUrl} target="_blank" rel="noopener noreferrer" />}
              >
                {t(
                  isPendingSwitch
                    ? 'billing.invoicePay'
                    : outstanding.length > 1
                      ? 'billing.switchPayNextInvoice'
                      : 'billing.switchPayInvoice'
                )}
              </Button>
            ) : (
              <Button disabled={pending} onClick={onViewInvoices}>
                {t('billing.switchViewOutstanding')}
              </Button>
            )
          ) : methodRequired ? (
            <Button disabled={pending} onClick={onPaymentMethod}>
              {t('billing.switchUpdatePaymentMethod')}
            </Button>
          ) : checking ? (
            <Button disabled={pending} onClick={onRetry}>
              {pending && <Spinner size="small" />}
              {t('billing.switchCheckPayment')}
            </Button>
          ) : needsRecovery && !terminalError ? (
            <Button disabled={pending} onClick={onRetry}>
              {t('billing.switchRecalculate')}
            </Button>
          ) : !result && !terminalError ? (
            <Button
              disabled={confirmDisabled}
              onClick={() => {
                if (!confirmDisabled) onConfirm();
              }}
            >
              {pending && <Spinner size="small" />}
              {t(preview?.continuation ? 'billing.switchResume' : 'billing.switchIntervalConfirm')}
            </Button>
          ) : null}
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

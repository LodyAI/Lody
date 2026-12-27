import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Check, ChevronRight, Copy, Share, User } from 'lucide-react';
import type {
  BillingInterval,
  PromoCheckoutOffer,
  PromoPolicy,
  ReferralLedgerEntry,
  ReferralOverview,
  ReferralPolicy,
} from '@lody/cloud-api';
import { Avatar } from '@lody/ui/avatar';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Skeleton } from '@lody/ui/skeleton';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { Dialog } from '@/ui/dialog';
import { CompactSection } from './compact-layout';
import type {
  CheckoutOfferNoticeModel,
  CheckoutReferralOffer,
  ReferralNonDiscountStatus,
} from './checkout-offer';
import { discountBadgeValues, resolvePromoCampaignName } from './discount-badge-values';
export { resolvePromoCampaignName };
import { formatUsd } from './billing-setting-pure';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';

/**
 * Referrals on the billing page are one card under the plan: the link to share and
 * the credit it has earned. Everything else — the breakdown, the history and the
 * rules — waits behind a quiet "Details" link, in a dialog. Money is integer USD
 * cents; the copy never names ledger mechanics (reservations, wallets, claims).
 */
const styles = stylex.create({
  block: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[3],
    minWidth: 0,
  },
  head: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[4],
  },
  text: { minWidth: 0 },
  credit: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 },
  creditValue: {
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    letterSpacing: text.headingTracking,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  creditMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  detailsLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    letterSpacing: text.controlTracking,
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    cursor: 'pointer',
  },
  detailsMark: { width: '12px', height: '12px', flexShrink: 0 },
  linkRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2], minWidth: 0 },
  linkField: { flexGrow: 1, flexBasis: '240px', minWidth: 0 },
  linkActions: { display: 'flex', flexShrink: 0, gap: space[2] },
  note: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },

  dialogBody: { display: 'flex', flexDirection: 'column', gap: space[4], minWidth: 0 },
  group: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  groupDivided: {
    paddingTop: space[3],
    borderTopWidth: '0.5px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  groupTitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  figures: { display: 'flex', flexDirection: 'column', gap: space[2], margin: 0 },
  figure: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[4],
  },
  figureLabel: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  figurePrimary: {
    fontWeight: 500,
  },
  figureHelp: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  amount: {
    flexShrink: 0,
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  amountGain: { color: colors.success },
  amountMuted: { color: colors.secondaryLabel },
  perks: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    margin: 0,
    padding: 0,
    listStyleType: 'none',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  perk: { display: 'flex', alignItems: 'flex-start', gap: space[1.5], minWidth: 0 },
  perkMark: {
    width: '14px',
    height: '14px',
    marginTop: '2px',
    flexShrink: 0,
    color: colors.accent,
  },
  entries: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '280px',
    overflowY: 'auto',
    margin: 0,
    padding: 0,
    listStyleType: 'none',
  },
  entry: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
    paddingBlock: space[2],
  },
  pager: { display: 'flex', justifyContent: 'flex-end', gap: space[2] },
  /**
   * Flat, hairline-ruled checkout summary strip — sits directly on the parent
   * card without creating a nested gray box.
   */
  offerNotice: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingBlock: '10px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    minWidth: 0,
  },
  offerAvatar: { marginTop: '1px' },
  offerMain: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flex: 1,
    minWidth: 0,
  },
  offerHeadline: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[1.5],
    rowGap: '2px',
    minWidth: 0,
  },
  offerPrimary: {
    margin: 0,
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  offerBadge: { maxWidth: '100%' },
  offerRemove: {
    flexShrink: 0,
    margin: 0,
    marginInlineStart: 'auto',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    letterSpacing: text.controlTracking,
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': 0.5 },
  },
  offerMeta: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  offerSep: { marginInline: '4px', opacity: 0.6 },
});

type EntryTone = 'gain' | 'loss' | 'hold';

/** The ledger stores signed deltas; a person reads a named event and a signed amount. */
export function describeReferralEntry(entry: ReferralLedgerEntry): {
  key: string;
  amount: number;
  tone: EntryTone;
} {
  switch (entry.kind) {
    case 'reward':
      return { key: 'referral.entry.reward', amount: entry.amount, tone: 'gain' };
    case 'adjustment':
      return { key: 'referral.entry.reversal', amount: entry.amount, tone: 'loss' };
    case 'use':
      return { key: 'referral.entry.use', amount: entry.amount, tone: 'loss' };
    case 'release':
      return { key: 'referral.entry.release', amount: entry.amount, tone: 'gain' };
    case 'freeze':
      return entry.frozen >= 0
        ? { key: 'referral.entry.hold', amount: entry.frozen, tone: 'hold' }
        : { key: 'referral.entry.unhold', amount: -entry.frozen, tone: 'hold' };
  }
  return assertNever(entry.kind);
}

function assertNever(value: never): never {
  throw new Error(`Unhandled referral value: ${String(value)}`);
}

function signedUsd(amount: number, tone: EntryTone) {
  if (tone === 'hold') return formatUsd(Math.abs(amount));
  return `${amount < 0 ? '−' : '+'}${formatUsd(Math.abs(amount))}`;
}

export interface ReferralSettingsViewProps {
  /** `undefined` while loading. */
  overview: ReferralOverview | undefined;
  /** Admins and owners create the link; every member can copy an existing one. */
  canManage: boolean;
  linkPending?: boolean;
  /** The link was just copied: the button says so for a moment. */
  copied?: boolean;
  onCopy: () => void;
  /** Present where the platform has a native share sheet. */
  onShare?: () => void;
  onOpenDetails: () => void;
}

/** The referral card under the plan: the link and the credit, with details one click away. */
export function ReferralSettingsView({
  overview,
  canManage,
  linkPending = false,
  copied = false,
  onCopy,
  onShare,
  onOpenDetails,
}: ReferralSettingsViewProps) {
  const { t } = useTranslation();
  if (!overview) {
    return (
      <CompactSection>
        <div {...stylex.props(styles.block)} aria-busy="true">
          <Skeleton width="40%" height="16px" />
          <Skeleton width="100%" height="28px" />
        </div>
      </CompactSection>
    );
  }
  const hasActivity =
    overview.code !== null || overview.issued > 0 || overview.spent > 0 || overview.adjustment > 0;
  // Every plan may refer; only a busy account (billing transfer or deletion) is ineligible.
  if (!overview.eligible && !hasActivity) return null;

  const url = overview.url;
  let action;
  if (!overview.eligible) {
    action = <p {...stylex.props(styles.note)}>{t('referral.ineligible')}</p>;
  } else if (url) {
    action = (
      <div {...stylex.props(styles.linkRow)}>
        <div {...stylex.props(styles.linkField)}>
          <Input
            size="small"
            readOnly
            value={url}
            aria-label={t('referral.link')}
            onFocus={(event) => event.currentTarget.select()}
            spellCheck={false}
          />
        </div>
        <div {...stylex.props(styles.linkActions)}>
          <Button size="small" variant="secondary" onClick={onCopy} aria-live="polite">
            {copied ? (
              <Check aria-hidden="true" {...stylex.props(catalog.icon)} />
            ) : (
              <Copy aria-hidden="true" {...stylex.props(catalog.icon)} />
            )}
            {copied ? t('referral.copied') : t('referral.copy')}
          </Button>
          {onShare ? (
            <Button size="small" variant="secondary" onClick={onShare}>
              <Share aria-hidden="true" {...stylex.props(catalog.icon)} />
              {t('referral.share')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  } else if (canManage) {
    action = (
      <div {...stylex.props(styles.linkRow)}>
        <Button size="small" variant="secondary" disabled={linkPending} onClick={onCopy}>
          {linkPending ? <Spinner size="small" /> : null}
          {t('referral.generate')}
        </Button>
      </div>
    );
  } else {
    action = <p {...stylex.props(styles.note)}>{t('referral.memberHint')}</p>;
  }

  return (
    <CompactSection>
      <div {...stylex.props(styles.block)}>
        <div {...stylex.props(styles.head)}>
          <div {...stylex.props(styles.text)}>
            <p {...stylex.props(surface.rowLabel)}>{t('referral.title')}</p>
            <p {...stylex.props(surface.rowHelper)}>
              <Trans
                t={t}
                i18nKey="referral.description"
                values={policyValues(overview.policy)}
                components={{
                  discount: (
                    <ReferralComparedValue
                      previous={
                        (overview.policy?.discountPercent ?? 10) > 10
                          ? t('referral.discount', policyValues())
                          : undefined
                      }
                    />
                  ),
                  reward: (
                    <ReferralComparedValue
                      previous={(overview.policy?.rewardPercent ?? 20) > 20 ? '20%' : undefined}
                    />
                  ),
                }}
              />
            </p>
            <ReferralCampaignDates policy={overview?.policy} />
          </div>
          <div {...stylex.props(styles.credit)}>
            <span {...stylex.props(styles.creditValue)}>{formatUsd(overview.available)}</span>
            <span {...stylex.props(styles.creditMeta)}>
              {t('referral.available')}
              <span aria-hidden="true">·</span>
              <button type="button" onClick={onOpenDetails} {...stylex.props(styles.detailsLink)}>
                {t('referral.details')}
                <ChevronRight aria-hidden="true" {...stylex.props(styles.detailsMark)} />
              </button>
            </span>
          </div>
        </div>
        {action}
      </div>
    </CompactSection>
  );
}

function Figure({
  label,
  help,
  value,
  muted = false,
  emphasize = false,
}: {
  label: string;
  help?: string;
  value: string;
  muted?: boolean;
  emphasize?: boolean;
}) {
  return (
    <div {...stylex.props(styles.figure)}>
      <div {...stylex.props(styles.text)}>
        <dt {...stylex.props(styles.figureLabel, emphasize && styles.figurePrimary)}>{label}</dt>
        {help ? <p {...stylex.props(styles.figureHelp)}>{help}</p> : null}
      </div>
      <dd
        {...stylex.props(
          styles.amount,
          emphasize && styles.figurePrimary,
          muted && styles.amountMuted
        )}
      >
        {value}
      </dd>
    </div>
  );
}

export interface ReferralDetailsDialogProps {
  overview: ReferralOverview;
  /** `undefined` while the current history page loads. */
  entries: ReferralLedgerEntry[] | undefined;
  onNewer?: () => void;
  onOlder?: () => void;
  onClose: () => void;
}

/** The credit's breakdown, the history and the rules, opened from the card's "Details". */
export function ReferralDetailsDialog({
  overview,
  entries,
  onNewer,
  onOlder,
  onClose,
}: ReferralDetailsDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n?.resolvedLanguage ?? i18n?.language);
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  const perks = [
    t('referral.perkDiscount', policyValues(overview.policy)),
    t('referral.perkReward', policyValues(overview.policy)),
    t('referral.perkShared'),
  ];
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content>
        <Dialog.Header>
          <Dialog.Title>{t('referral.detailsTitle')}</Dialog.Title>
          <Dialog.Description>{t('referral.availableHelp')}</Dialog.Description>
        </Dialog.Header>
        <div {...stylex.props(styles.dialogBody)}>
          <dl {...stylex.props(styles.figures)}>
            <Figure
              label={t('referral.available')}
              value={formatUsd(overview.available)}
              emphasize
            />
            <Figure label={t('referral.earned')} value={formatUsd(overview.issued)} muted />
            <Figure
              label={t('referral.used')}
              value={overview.spent > 0 ? `−${formatUsd(overview.spent)}` : formatUsd(0)}
              muted
            />
            {overview.frozen > 0 ? (
              <Figure
                label={t('referral.frozen')}
                help={t('referral.frozenHelp')}
                value={formatUsd(overview.frozen)}
                muted
              />
            ) : null}
            {overview.adjustment > 0 ? (
              <Figure
                label={t('referral.adjustment')}
                help={t('referral.adjustmentHelp')}
                value={formatUsd(overview.adjustment)}
                muted
              />
            ) : null}
          </dl>

          <section {...stylex.props(styles.group, styles.groupDivided)}>
            <p {...stylex.props(styles.groupTitle)}>{t('referral.history')}</p>
            {entries === undefined ? (
              <div {...stylex.props(styles.figures)} aria-busy="true">
                <Skeleton width="100%" height="16px" />
                <Skeleton width="100%" height="16px" />
              </div>
            ) : entries.length === 0 ? (
              <p {...stylex.props(styles.note)}>{t('referral.historyEmpty')}</p>
            ) : (
              <ul {...stylex.props(styles.entries)}>
                {entries.map((entry, index) => {
                  const { key, amount, tone } = describeReferralEntry(entry);
                  return (
                    <li
                      key={entry.id}
                      {...stylex.props(styles.entry, index > 0 && surface.lineRuled)}
                    >
                      <div {...stylex.props(styles.text)}>
                        <p {...stylex.props(styles.figureLabel)}>{t(key)}</p>
                        <p {...stylex.props(styles.figureHelp)}>
                          {dateFormat.format(new Date(entry.createdAt))}
                        </p>
                      </div>
                      <span
                        {...stylex.props(
                          styles.amount,
                          tone === 'gain' && styles.amountGain,
                          tone === 'hold' && styles.amountMuted
                        )}
                      >
                        {signedUsd(amount, tone)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {onNewer || onOlder ? (
              <div {...stylex.props(styles.pager)}>
                <Button size="small" variant="ghost" disabled={!onNewer} onClick={onNewer}>
                  {t('referral.newer')}
                </Button>
                <Button size="small" variant="ghost" disabled={!onOlder} onClick={onOlder}>
                  {t('referral.older')}
                </Button>
              </div>
            ) : null}
          </section>

          <section {...stylex.props(styles.group, styles.groupDivided)}>
            <p {...stylex.props(styles.groupTitle)}>{t('referral.rulesTitle')}</p>
            <ul {...stylex.props(styles.perks)}>
              {perks.map((perk) => (
                <li key={perk} {...stylex.props(styles.perk)}>
                  <Check aria-hidden="true" {...stylex.props(styles.perkMark)} />
                  <span>{perk}</span>
                </li>
              ))}
            </ul>
            <p {...stylex.props(styles.note)}>{t('referral.terms')}</p>
          </section>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function sanitizeReferrerAvatarUrl(url: string | null | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
  } catch {
    return undefined;
  }
  return undefined;
}

function extractReferrerInitial(maskedEmail: string | null | undefined): string | null {
  const trimmed = maskedEmail?.trim();
  if (!trimmed) return null;
  const first = Array.from(trimmed)[0];
  if (!first || !/[\p{L}\p{N}]/u.test(first)) return null;
  return first.toLocaleUpperCase();
}

function describeNonDiscountStatus(
  status: ReferralNonDiscountStatus,
  t: (key: string) => string
): { badge: string; tone: 'neutral' | 'warning'; description: string } {
  switch (status) {
    case 'already_paid':
      return {
        badge: t('referral.statusBadge.notApplicable'),
        tone: 'neutral',
        description: t('referral.statusDescription.alreadyPaid'),
      };
    case 'ineligible':
      return {
        badge: t('referral.statusBadge.notApplicable'),
        tone: 'neutral',
        description: t('referral.statusDescription.ineligible'),
      };
    case 'expired':
      return {
        badge: t('referral.statusBadge.expired'),
        tone: 'warning',
        description: t('referral.statusDescription.expired'),
      };
    case 'self':
      return {
        badge: t('referral.statusBadge.notApplicable'),
        tone: 'neutral',
        description: t('referral.statusDescription.self'),
      };
    case 'invalid':
      return {
        badge: t('referral.statusBadge.invalid'),
        tone: 'warning',
        description: t('referral.statusDescription.invalid'),
      };
    case 'unavailable':
      return {
        badge: t('referral.statusBadge.unavailable'),
        tone: 'neutral',
        description: t('referral.statusDescription.unavailable'),
      };
    case 'checkout_in_progress':
      return {
        badge: t('referral.statusBadge.checkoutInProgress'),
        tone: 'neutral',
        description: t('referral.statusDescription.checkoutInProgress'),
      };
  }
  return assertNever(status);
}

/**
 * Compact, borderless referral summary for checkout confirmation surfaces:
 * displays the referrer avatar/masked email, discount or real non-discount
 * status, concise price line, and intention vs. workspace-bound state without
 * wrapping in a nested card.
 */
export function ReferralOfferNotice({
  interval,
  regularCents,
  offer,
  disabled = false,
}: {
  interval: BillingInterval;
  /** Regular per-seat price for one billing period (cents). */
  regularCents: number;
  offer: CheckoutReferralOffer;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const isBound = offer.kind === 'bound' || (offer.kind === 'status' && offer.bound);
  const removeHandler =
    offer.kind === 'eligible' || (offer.kind === 'status' && !offer.bound)
      ? offer.onRemove
      : undefined;

  const maskedEmail = offer.referrer?.maskedEmail?.trim() || null;
  const safeAvatarUrl = sanitizeReferrerAvatarUrl(offer.referrer?.avatarUrl);
  const referrerInitial = extractReferrerInitial(maskedEmail);
  const showReferrer = Boolean(offer.referrer);
  const primaryLabel = showReferrer
    ? (maskedEmail ?? t('referral.referrerUnknown'))
    : offer.kind === 'status'
      ? t('referral.offerStatusTitle')
      : t('referral.offerTitle');
  const stateLabel =
    offer.kind === 'bound' && offer.ignoredDifferentCode
      ? t('referral.ignoredDifferentCode')
      : isBound
        ? t('referral.offerStateBound')
        : t('referral.offerStateEligible');

  let badge: ReactNode;
  let details: ReactNode;
  if (offer.kind === 'status') {
    const meta = describeNonDiscountStatus(offer.status, t);
    badge = (
      <Badge tone={meta.tone} className={stylex.props(styles.offerBadge).className}>
        {meta.badge}
      </Badge>
    );
    details = (
      <p {...stylex.props(styles.offerMeta)}>
        {isBound ? (
          <>
            <span>{stateLabel}</span>
            <span {...stylex.props(styles.offerSep)} aria-hidden="true">
              ·
            </span>
          </>
        ) : null}
        <span>{meta.description}</span>
      </p>
    );
  } else {
    const discountPercent = offer.policy?.discountPercent ?? 10;
    const badgeValues = policyValues(offer.policy);
    const values = {
      ...badgeValues,
      first: formatUsd(Math.round((regularCents * (100 - discountPercent)) / 100)),
      regular: formatUsd(regularCents),
    };
    const priceLine =
      interval === 'year'
        ? t('referral.offerYearlyCompact', values)
        : t('referral.offerMonthlyCompact', values);
    const retained = offer.kind === 'bound' ? offer.retained : undefined;
    badge = (
      <Badge tone="success" className={stylex.props(styles.offerBadge).className}>
        {t(interval === 'year' ? 'referral.offerYearlyBadge' : 'referral.offerBadge', badgeValues)}
      </Badge>
    );
    details = (
      <>
        <p {...stylex.props(styles.offerMeta)}>
          <span>{stateLabel}</span>
          <span {...stylex.props(styles.offerSep)} aria-hidden="true">
            ·
          </span>
          <span>{priceLine}</span>
        </p>
        {retained && retained.policy.discountPercent !== discountPercent ? (
          <p {...stylex.props(styles.offerMeta)}>
            {t(
              interval === 'year' ? 'referral.retainedCheckoutYearly' : 'referral.retainedCheckout',
              {
                ...policyValues(retained.policy),
                first: formatUsd(
                  Math.round((regularCents * (100 - retained.policy.discountPercent)) / 100)
                ),
              }
            )}
          </p>
        ) : null}
        <ReferralCampaignDates policy={offer.policy} />
      </>
    );
  }

  return (
    <div {...stylex.props(styles.offerNotice)} role="status">
      {showReferrer ? (
        <Avatar.Root
          size="medium"
          shape="circle"
          aria-hidden="true"
          className={stylex.props(styles.offerAvatar).className}
        >
          {safeAvatarUrl ? (
            <Avatar.Image
              key={safeAvatarUrl}
              src={safeAvatarUrl}
              alt=""
              referrerPolicy="no-referrer"
            />
          ) : null}
          <Avatar.Fallback>
            {referrerInitial ? (
              referrerInitial
            ) : (
              <Avatar.Glyph>
                <User />
              </Avatar.Glyph>
            )}
          </Avatar.Fallback>
        </Avatar.Root>
      ) : null}

      <div {...stylex.props(styles.offerMain)}>
        <div {...stylex.props(styles.offerHeadline)}>
          <span
            {...stylex.props(styles.offerPrimary)}
            title={maskedEmail ?? undefined}
            data-testid={showReferrer ? 'checkout-referral-email' : undefined}
          >
            {primaryLabel}
          </span>
          {badge}
          {removeHandler ? (
            <button
              type="button"
              disabled={disabled}
              onClick={removeHandler}
              {...stylex.props(styles.offerRemove)}
            >
              {offer.kind === 'status' ? t('referral.clearLink') : t('referral.remove')}
            </button>
          ) : null}
        </div>
        {details}
      </div>
    </div>
  );
}

/** Unified checkout offer strip for promo or referral states resolved by `resolveCheckoutOffer`. */
export function CheckoutOfferNotice({
  notice,
  disabled = false,
}: {
  notice: CheckoutOfferNoticeModel | null;
  disabled?: boolean;
}) {
  if (!notice) return null;
  if (notice.kind === 'promo') {
    return (
      <PromoOfferNotice
        interval={notice.interval}
        regularCents={notice.regularCents}
        discountPercent={notice.discountPercent}
        policy={notice.policy}
        retained={notice.retained}
      />
    );
  }
  return (
    <ReferralOfferNotice
      interval={notice.interval}
      regularCents={notice.regularCents}
      offer={notice.offer}
      disabled={disabled}
    />
  );
}

/**
 * Referral credit paying toward the first subscription. `creditCents` is what the
 * credit covers of `firstPaymentCents` (both pre-tax); Stripe shows the final total.
 */
export function ReferralCreditNotice({
  creditCents,
  firstPaymentCents,
}: {
  creditCents: number;
  firstPaymentCents: number;
}) {
  const { t } = useTranslation();
  const covered = creditCents >= firstPaymentCents;
  return (
    <div {...stylex.props(surface.formBlock, styles.head)} role="status">
      <div {...stylex.props(styles.text)}>
        <p {...stylex.props(surface.rowLabel)}>{t('referral.creditTitle')}</p>
        <p {...stylex.props(surface.rowHelper)}>
          {covered
            ? t('referral.creditCovered')
            : t('referral.creditPartial', {
                remaining: formatUsd(firstPaymentCents - creditCents),
              })}
        </p>
      </div>
      <span {...stylex.props(styles.creditValue)}>−{formatUsd(creditCents)}</span>
    </div>
  );
}

function ReferralComparedValue({
  previous,
  children,
}: {
  previous?: string;
  children?: ReactNode;
}) {
  if (!previous) return <>{children}</>;
  return (
    <>
      <s {...stylex.props(styles.amountMuted)}>{previous}</s> <strong>{children}</strong>
    </>
  );
}

function policyValues(policy?: ReferralPolicy) {
  return {
    ...discountBadgeValues(policy?.discountPercent ?? 10),
    reward: policy?.rewardPercent ?? 20,
  };
}

export { discountBadgeValues };

/**
 * Time-bound promotional first-payment discount, using the same layout and
 * phrasing as `ReferralOfferNotice` so checkout surfaces speak with one voice.
 */
export function PromoOfferNotice({
  interval,
  regularCents,
  discountPercent,
  policy,
  retained,
}: {
  interval: 'month' | 'year';
  regularCents: number;
  discountPercent: number;
  policy?: PromoPolicy | null;
  retained?: PromoCheckoutOffer['retained'];
}) {
  const { t, i18n } = useTranslation();
  const activeRetained = retained && retained.interval === interval ? retained : null;
  const effectivePercent =
    discountPercent > 0 ? discountPercent : (activeRetained?.discountPercent ?? 0);
  if (effectivePercent <= 0) return null;
  const badgeValues = discountBadgeValues(effectivePercent);
  const values = {
    ...badgeValues,
    first: formatUsd(Math.round((regularCents * (100 - effectivePercent)) / 100)),
    regular: formatUsd(regularCents),
  };
  const rawName =
    discountPercent > 0 && policy
      ? (policy.name ?? activeRetained?.name)
      : (activeRetained?.name ?? policy?.name);
  const customTitle = resolvePromoCampaignName(rawName, i18n.language);
  const dateRange =
    discountPercent > 0 && policy
      ? { startsAt: policy.startsAt, endsAt: policy.endsAt }
      : activeRetained
        ? { startsAt: activeRetained.startsAt, endsAt: activeRetained.endsAt }
        : undefined;
  return (
    <div {...stylex.props(surface.formBlock, styles.head)} role="status">
      <div {...stylex.props(styles.text)}>
        <p {...stylex.props(surface.rowLabel)}>
          {customTitle ?? t('billing.promoOfferTitle')}{' '}
          <Badge tone="success">
            {t(
              interval === 'year'
                ? 'billing.promoYearlyOfferBadge'
                : 'billing.promoMonthlyOfferBadge',
              badgeValues
            )}
          </Badge>
        </p>
        {activeRetained &&
        discountPercent > 0 &&
        activeRetained.discountPercent !== discountPercent ? (
          <p {...stylex.props(surface.rowHelper)}>
            {t(interval === 'year' ? 'billing.promoRetainedYearly' : 'referral.retainedCheckout', {
              ...discountBadgeValues(activeRetained.discountPercent),
              first: formatUsd(
                Math.round((regularCents * (100 - activeRetained.discountPercent)) / 100)
              ),
            })}
          </p>
        ) : null}
        <ReferralCampaignDates policy={dateRange} />
        <p {...stylex.props(surface.rowHelper)}>
          {interval === 'year'
            ? t('billing.promoOfferYearly', values)
            : t('referral.offerMonthly', values)}
        </p>
      </div>
    </div>
  );
}

function ReferralCampaignDates({ policy }: { policy?: { startsAt?: number; endsAt?: number } }) {
  const { t, i18n } = useTranslation();
  if (!policy?.startsAt || !policy.endsAt) return null;
  const format = (time: number) =>
    new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n.language), {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(time);
  return (
    <p {...stylex.props(surface.rowHelper)}>
      {t('referral.campaignDates', {
        start: format(policy.startsAt),
        // The server's exclusive deadline maps to the last included calendar date.
        end: format(policy.endsAt - 1),
      })}
    </p>
  );
}

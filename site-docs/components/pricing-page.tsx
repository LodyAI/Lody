'use client';

import { SiteAnchor } from '@site/components/site-anchor';
import type { SiteLocale } from '@site/src/site-pages/shared';

/**
 * Public pricing page (`/price` and localized equivalents).
 *
 * Prerendered HTML displays standard list pricing ($96 yearly or $10 monthly per
 * seat); client mount progressively overlays active time-bound first-period
 * promotions returned by `/api/billing/public-promo`.
 */

import '@site/app/pricing.css';
import {
  computeDiscountedPlusPricing,
  formatPublicPromoBadge,
  formatPublicPromoNote,
  resolvePublicPromoName,
  type PublicPromoActive,
} from '@site/lib/public-promo';
import NumberFlow from '@number-flow/react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { PRICING_COPY, type FeatureSection, type PricingPlan } from './pricing-copy';
import { SiteHeading, SitePage } from './site-page';
import { usePublicPromo } from './use-public-promo';

/** Spring-ish easing matched to pricing card motion tokens. */
const PRICE_NUMBER_TIMING = {
  duration: 520,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
} as const;

const PRICE_OPACITY_TIMING = {
  duration: 280,
  easing: 'ease-out',
} as const;

export type PricingLocale = SiteLocale;

type BillingCycle = 'yearly' | 'monthly';

export function PricingPage({ locale }: { locale: PricingLocale }) {
  const page = PRICING_COPY[locale];
  // Native radios and the two list prices work before the app loads. Read the
  // visitor's choice before replacing the static amount with the odometer.
  const monthly = useRef<HTMLInputElement>(null);
  const [billingCycle, setBillingCycle] = useState<BillingCycle | null>(null);
  useLayoutEffect(() => {
    setBillingCycle(monthly.current?.checked ? 'monthly' : 'yearly');
  }, []);
  const promo = usePublicPromo();
  return (
    <SitePage locale={locale}>
      <main className="pricing-page" data-billing={billingCycle ?? undefined}>
        <SiteHeading title={page.title} lead={page.lead} />
        <section aria-label={page.plansLabel} className="pricing-plans">
          <div className="pricing-toolbar">
            <div
              className="pricing-toolbar-shell"
              role="radiogroup"
              aria-label={page.billing.toggleLabel}
            >
              <div aria-hidden="true" className="pricing-toolbar-track">
                <span className="pricing-toolbar-thumb" />
              </div>
              <label className="pricing-toolbar-option">
                <input
                  ref={monthly}
                  name="billing-cycle"
                  type="radio"
                  value="monthly"
                  onChange={() => setBillingCycle('monthly')}
                />
                {page.billing.monthly}
              </label>
              <label className="pricing-toolbar-option">
                <input
                  name="billing-cycle"
                  type="radio"
                  value="yearly"
                  defaultChecked
                  onChange={() => setBillingCycle('yearly')}
                />
                {page.billing.yearly}
                <span className="pricing-toolbar-tag">{page.billing.save}</span>
              </label>
            </div>
          </div>

          <div className="pricing-grid">
            {page.plans.map((plan) => (
              <PricingCard
                billingCycle={billingCycle}
                key={plan.id}
                locale={locale}
                plan={plan}
                promo={billingCycle !== null && plan.id === 'plus' ? promo : null}
              />
            ))}
          </div>

          <p className="pricing-fineprint">{page.finePrint}</p>
        </section>

        <section
          aria-label={page.featuresLabel}
          className="pricing-included"
          id="included-features"
        >
          <div className="pricing-section-heading">
            <h2>{page.featuresHeading}</h2>
            <p>
              <span className="pricing-section-lead-prefix">{page.featuresLeadPrefix}</span>{' '}
              <span className="pricing-section-lead-rest">{page.featuresLeadRest}</span>
            </p>
          </div>

          <div className="pricing-feature-table-wrap">
            <table className="pricing-feature-table" aria-label={page.featuresLabel}>
              <colgroup>
                <col className="pricing-feature-col-name" />
                {page.comparisonColumns.map((column) => (
                  <col className="pricing-feature-col-plan" key={column} />
                ))}
              </colgroup>
              <thead>
                <tr className="pricing-feature-table-head">
                  <th className="pricing-feature-table-cell pricing-feature-name" scope="col">
                    {page.comparisonFeatureLabel}
                  </th>
                  {page.comparisonColumns.map((column) => (
                    <th
                      className="pricing-feature-table-cell pricing-feature-plan"
                      key={column}
                      scope="col"
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {page.featureSections.map((section) => (
                  <FeatureSectionBlock
                    columnCount={page.comparisonColumns.length + 1}
                    includedLabel={page.includedLabel}
                    key={section.title}
                    section={section}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section aria-label={page.faqLabel} className="pricing-faq">
          {/* No on FAQ items: IO opacity toggles felt like collapse. */}
          <div className="pricing-section-heading">
            <h2>{page.faqHeading}</h2>
            {page.faqLead ? <p>{page.faqLead}</p> : null}
          </div>

          <div className="pricing-faq-list">
            {page.faqs.map((faq, index) => (
              <details className="pricing-faq-item" key={faq.question} open={index === 0}>
                <summary>
                  <span className="pricing-faq-question">{faq.question}</span>
                  <span aria-hidden="true" className="pricing-faq-marker">
                    <span />
                    <span />
                  </span>
                </summary>
                <div className="pricing-faq-answer">
                  <p>{faq.answer}</p>
                </div>
              </details>
            ))}
          </div>
        </section>
      </main>
    </SitePage>
  );
}

function FeatureSectionBlock({
  columnCount,
  section,
  includedLabel,
}: {
  columnCount: number;
  section: FeatureSection;
  includedLabel: string;
}) {
  return (
    <>
      <tr className="pricing-feature-section-row">
        <th className="pricing-feature-section-title" colSpan={columnCount} scope="colgroup">
          {section.title}
        </th>
      </tr>
      {section.rows.map((row) => (
        <tr className="pricing-feature-row" key={row.feature}>
          <th className="pricing-feature-table-cell pricing-feature-name" scope="row">
            {row.feature}
          </th>
          {row.availability.map((value, index) => (
            <td
              className="pricing-feature-table-cell pricing-feature-value"
              key={`${row.feature}-${index}`}
            >
              {value === true ? (
                <span className="pricing-feature-check">
                  <CheckIcon />
                  <span className="sr-only">{includedLabel}</span>
                </span>
              ) : (
                <span className="pricing-feature-value-text">{value as ReactNode}</span>
              )}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

function BillingText({ yearly, monthly }: { yearly: string; monthly: string }) {
  if (yearly === monthly) return yearly;
  return (
    <>
      <span data-cycle="yearly">{yearly}</span>
      <span data-cycle="monthly">{monthly}</span>
    </>
  );
}

function PricingCard({
  billingCycle,
  locale,
  plan,
  promo,
}: {
  billingCycle: BillingCycle | null;
  locale: PricingLocale;
  plan: PricingPlan;
  promo: PublicPromoActive | null;
}) {
  const isYearly = billingCycle !== 'monthly';
  const regularPrice = isYearly ? plan.yearly : plan.monthly;
  const promoPricing = promo ? computeDiscountedPlusPricing(promo) : null;
  const activePromoPercent = promoPricing
    ? isYearly
      ? promoPricing.yearlyPercent
      : promoPricing.monthlyPercent
    : 0;
  const discountedNumeric =
    activePromoPercent > 0 && promoPricing
      ? isYearly
        ? promoPricing.yearlyPerMonth
        : promoPricing.monthlyPerMonth
      : null;
  const baseNumeric =
    isNumeric(plan.yearly) && isNumeric(plan.monthly) ? Number(regularPrice) : null;
  const numericPrice = discountedNumeric ?? baseNumeric;
  const animated = billingCycle !== null && numericPrice !== null;
  const currentPriceLabel =
    numericPrice !== null
      ? Number.isInteger(numericPrice)
        ? String(numericPrice)
        : numericPrice.toFixed(2)
      : regularPrice;
  const promoNote =
    promo && activePromoPercent > 0 ? formatPublicPromoNote({ isYearly, promo, locale }) : null;
  const note = promoNote ?? (isYearly ? plan.yearlyNote : plan.monthlyNote);
  const customPromoName =
    promo && activePromoPercent > 0 ? resolvePublicPromoName(promo, locale) : null;
  const promoBadge =
    activePromoPercent > 0
      ? customPromoName
        ? `${customPromoName} · ${formatPublicPromoBadge(activePromoPercent, locale, { isYearly })}`
        : formatPublicPromoBadge(activePromoPercent, locale, { isYearly })
      : null;
  const isMailto = plan.href.startsWith('mailto:');
  return (
    <article
      className={[
        'pricing-card',
        `pricing-card-${plan.tone}`,
        plan.featured ? 'pricing-card-featured' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-billing={billingCycle ?? undefined}
    >
      <header className="pricing-card-head">
        <span
          className={`pricing-plan-eyebrow${plan.featured ? '' : ' is-placeholder'}`}
          aria-hidden={plan.featured ? undefined : true}
        >
          {plan.featured ? plan.eyebrow : ''}
          {promoBadge ? <span className="pricing-promo-badge">{promoBadge}</span> : null}
        </span>
        <h2 className="pricing-plan-name">{plan.name}</h2>
        <p className="pricing-plan-desc">{plan.description}</p>
      </header>

      <div className="pricing-price-row">
        {animated ? (
          <span className="sr-only">
            {`${plan.prefix}${currentPriceLabel}${plan.unit ? ` ${plan.unit}` : ''}`}
          </span>
        ) : null}
        {plan.prefix ? (
          <span aria-hidden={animated || undefined} className="pricing-price-prefix">
            {plan.prefix}
          </span>
        ) : null}
        {animated ? (
          <NumberFlow
            aria-hidden="true"
            className="pricing-price-value"
            format={{
              useGrouping: false,
              minimumFractionDigits: Number.isInteger(numericPrice) ? 0 : 2,
              maximumFractionDigits: Number.isInteger(numericPrice) ? 0 : 2,
            }}
            opacityTiming={PRICE_OPACITY_TIMING}
            spinTiming={PRICE_NUMBER_TIMING}
            transformTiming={PRICE_NUMBER_TIMING}
            value={numericPrice}
          />
        ) : (
          <span className={numericPrice === null ? 'pricing-price-custom' : 'pricing-price-value'}>
            <BillingText yearly={plan.yearly} monthly={plan.monthly} />
          </span>
        )}
        {discountedNumeric !== null ? (
          <s className="pricing-price-strike">
            {plan.prefix}
            {regularPrice}
          </s>
        ) : null}
        {plan.unit ? (
          <span aria-hidden={animated || undefined} className="pricing-price-unit">
            {plan.unit}
          </span>
        ) : null}
      </div>

      <p className="pricing-price-note">
        <span className="pricing-price-note-text" key={note}>
          {billingCycle ? (
            note
          ) : (
            <BillingText yearly={plan.yearlyNote} monthly={plan.monthlyNote} />
          )}
        </span>
      </p>

      <SiteAnchor
        className={`pricing-card-cta${plan.featured ? ' pricing-card-cta-primary' : ''}`}
        href={plan.href}
        rel={isMailto ? 'noopener' : undefined}
        target={isMailto ? '_blank' : '_self'}
      >
        <span>{plan.cta}</span>
        <ArrowIcon />
      </SiteAnchor>

      <ul className="pricing-card-features">
        {plan.features.map((feature) => {
          const key = typeof feature === 'string' ? feature : feature.label;
          return (
            <li key={key}>
              <CheckIcon className="pricing-card-check" />
              {typeof feature === 'string' ? (
                <span>{feature}</span>
              ) : (
                <SiteAnchor className="pricing-card-feature-link" href={feature.href}>
                  {feature.label}
                </SiteAnchor>
              )}
            </li>
          );
        })}
      </ul>
    </article>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="none" viewBox="0 0 16 16">
      <path
        d="M3.5 8.5l3 3 6-7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg aria-hidden="true" className="pricing-card-cta-arrow" fill="none" viewBox="0 0 16 16">
      <path
        d="M3 8h10M9 4l4 4-4 4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.75"
      />
    </svg>
  );
}

function isNumeric(value: string): boolean {
  return /^[0-9]+$/.test(value);
}

export default PricingPage;

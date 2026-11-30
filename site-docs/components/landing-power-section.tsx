'use client';

/**
 * Landing post-demo — team collaboration surfaces that already ship:
 * usage by member + in-session PR/CI/merge demos, plus short team points
 * (shared sessions, private machines). Diff review stays in the play stage.
 */

import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { PowerDemoId } from './landing-power-demos';
import { LandingSectionHead } from './landing-section-head';

const LandingPowerDemo = lazy(() =>
  import('./landing-power-demos').then((module) => ({ default: module.LandingPowerDemo }))
);

export type PowerSectionCopy = {
  /** Optional category label, e.g. Team. */
  eyebrow?: string;
  title: string;
  body: string;
  /**
   * Compact team beats that don't need a product demo (e.g. shared sessions).
   * Rendered as a short list under the header — no pills / media.
   */
  points?: readonly string[];
  docsLink?: { href: string; label: string };
  features: readonly {
    id: PowerDemoId;
    title: string;
    /** Optional; omit or empty when the demo already carries the story. */
    body?: string;
  }[];
};

/**
 * The live demos load lazily once the section approaches, so the landing's first
 * paint never pays for them; until then (and in static HTML) the SSR placeholder
 * carries the feature title and summary.
 */
function ClientPowerDemo({
  id,
  locale,
  title,
  summary,
  ready,
}: {
  id: PowerDemoId;
  locale: SiteLocale;
  title: string;
  /** SSR-visible summary so crawlers still get the feature without hydrate. */
  summary?: string;
  ready: boolean;
}) {
  const placeholder = (
    <div className="home-power__demo home-power__demo--ssr lody-app-preview" aria-hidden inert>
      <p className="home-power__ssr-title">{title}</p>
      {summary ? <p className="home-power__ssr-body">{summary}</p> : null}
    </div>
  );
  if (!ready) {
    return placeholder;
  }
  return (
    <Suspense fallback={placeholder}>
      <LandingPowerDemo id={id} locale={locale} />
    </Suspense>
  );
}

export function LandingPowerSection({
  copy,
  locale,
}: {
  copy: PowerSectionCopy;
  locale: SiteLocale;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const [demosReady, setDemosReady] = useState(false);

  useEffect(() => {
    const section = sectionRef.current;
    const arm = () => setDemosReady(true);
    if (!section || typeof IntersectionObserver === 'undefined') {
      return scheduleAfterLoadIdle(arm, { timeoutMs: 10_000 });
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) arm();
      },
      { rootMargin: '0px 0px 50% 0px' }
    );
    io.observe(section);
    return () => io.disconnect();
  }, []);

  return (
    <section
      ref={sectionRef}
      className="home-section home-power"
      aria-labelledby="home-power-title"
    >
      <div className="home-shell">
        <div className="home-split home-power__head">
          <LandingSectionHead
            index="05"
            eyebrow={copy.eyebrow}
            title={copy.title}
            titleId="home-power-title"
            body={copy.body}
            docsLink={copy.docsLink}
          />
          {copy.points && copy.points.length > 0 ? (
            <ul className="home-checks">
              {copy.points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="home-power__grid">
          {copy.features.map((feature) => (
            <article key={feature.id} className="home-power__card">
              <div className="home-power__frame" data-glow="">
                <ClientPowerDemo
                  id={feature.id}
                  locale={locale}
                  title={feature.title}
                  summary={feature.body}
                  ready={demosReady}
                />
              </div>
              <h3 className="home-h3">{feature.title}</h3>
              {feature.body ? <p className="home-body home-body--sm">{feature.body}</p> : null}
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

export default LandingPowerSection;

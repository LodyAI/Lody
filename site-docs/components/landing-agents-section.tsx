'use client';

import { useId, useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingAgentBanner } from './landing-agent-banner';
import {
  BUILTIN_HARNESS_IDS,
  getAgentsInspectorData,
  type BuiltinHarnessId,
  type BuiltinHarnessKind,
} from './landing-agents-data';
import { LANDING_AGENTS } from './landing-agents.generated';
import { LandingSectionHead } from './landing-section-head';

export type AgentsSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  footnote: string;
  docsLink: { href: string; label: string };
  migrateLink: { href: string; label: string };
  wall: {
    title: string;
    body: string;
    label: string;
  };
};

const GLYPH_BY_ID = new Map(LANDING_AGENTS.map((agent) => [agent.id, agent.svg]));

const KIND_PILL_CLASS: Record<BuiltinHarnessKind, string> = {
  managed: 'ui-pill ui-pill--green',
  extension: 'ui-pill ui-pill--blue',
  local: 'ui-pill ui-pill--subtle',
};

function BuiltinHarnessInspector({ locale }: { locale: ShowcaseLocale }) {
  const data = getAgentsInspectorData(locale);
  const [selectedId, setSelectedId] = useState<BuiltinHarnessId>('claude-code');
  const baseId = useId();

  const active = data.harnesses.find((harness) => harness.id === selectedId) ?? data.harnesses[0];
  const activeGlyph = GLYPH_BY_ID.get(active.id);
  const activeTabId = `${baseId}-tab-${active.id}`;
  const activePanelId = `${baseId}-panel-${active.id}`;

  return (
    <figure className="home-panel" data-glow="" data-inview="">
      <div className="home-panel__bar">
        <span className="ui-traffic" aria-hidden="true" />
        <span className="home-panel__title">{data.chromeTitle}</span>
        <span className="ui-pill ui-pill--subtle ui-panel__status">{data.countBadge}</span>
      </div>

      <div className="ui-harness">
        <div className="ui-harness__picker" role="tablist" aria-label={data.chromeTitle}>
          {data.harnesses.map((harness) => {
            const isSelected = harness.id === active.id;
            const svg = GLYPH_BY_ID.get(harness.id);
            return (
              <button
                key={harness.id}
                id={`${baseId}-tab-${harness.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`${baseId}-panel-${harness.id}`}
                className={`ui-harness__tab${isSelected ? ' ui-harness__tab--active' : ''}`}
                onClick={() => setSelectedId(harness.id)}
              >
                {svg ? (
                  <span
                    className="ui-harness__glyph"
                    aria-hidden="true"
                    // Build-time trusted SVG marks from landing-agents.generated.ts
                    dangerouslySetInnerHTML={{ __html: svg }}
                  />
                ) : null}
                <span>{harness.shortName}</span>
              </button>
            );
          })}
        </div>

        <div
          id={activePanelId}
          role="tabpanel"
          aria-labelledby={activeTabId}
          className="ui-harness__panel"
        >
          <div className="ui-harness__panel-head">
            <div className="ui-harness__identity">
              {activeGlyph ? (
                <span className="ui-harness__badge" aria-hidden="true">
                  <span
                    className="ui-harness__badge-glyph"
                    // Build-time trusted SVG marks from landing-agents.generated.ts
                    dangerouslySetInnerHTML={{ __html: activeGlyph }}
                  />
                </span>
              ) : null}
              <div className="ui-harness__titles">
                <span className="ui-harness__panel-title">{active.name}</span>
                <span className="ui-harness__tagline">{active.tagline}</span>
              </div>
            </div>
            <span className={`${KIND_PILL_CLASS[active.kind]} ui-harness__kind`}>
              {data.kindLabels[active.kind]}
            </span>
          </div>

          <ul className="ui-harness__caps">
            {active.caps.map((cap) => (
              <li className="ui-harness__cap" key={cap}>
                <span className="ui-harness__check" aria-hidden="true">
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                    <path
                      d="M2.5 6.3 5 8.8 9.5 3.6"
                      stroke="currentColor"
                      strokeWidth="1.65"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span>{cap}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="ui-harness__acp">
          <span className="ui-harness__acp-label">{data.acpLayerLabel}</span>
          <span className="ui-harness__acp-tags">
            <span className="ui-mono-label">ACP Registry</span>
            <span className="ui-mono-label">Custom stdio</span>
            <span className="ui-mono-label">Magpie</span>
            <span className="ui-mono-label">BYO</span>
          </span>
        </div>
      </div>
    </figure>
  );
}

export function LandingAgentsSection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: AgentsSectionCopy;
}) {
  return (
    <section className="home-section home-subs" aria-labelledby="home-agents-title">
      <div className="home-shell">
        <div className="home-split">
          <div>
            <LandingSectionHead
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-agents-title"
              body={copy.body}
              docsLink={copy.docsLink}
            >
              <p className="home-docs-link home-docs-link--secondary">
                <SiteAnchor href={copy.migrateLink.href}>{copy.migrateLink.label}</SiteAnchor>
                <span aria-hidden="true">→</span>
              </p>
              <p className="home-footnote">{copy.footnote}</p>
            </LandingSectionHead>
          </div>

          <BuiltinHarnessInspector locale={locale} />
        </div>

        <div className="home-subs__wall">
          <div className="home-subs__wall-head">
            <h3 className="home-h3">{copy.wall.title}</h3>
            <p className="home-body home-body--sm">{copy.wall.body}</p>
          </div>
          <LandingAgentBanner label={copy.wall.label} excludeIds={BUILTIN_HARNESS_IDS} />
        </div>
      </div>
    </section>
  );
}

export default LandingAgentsSection;

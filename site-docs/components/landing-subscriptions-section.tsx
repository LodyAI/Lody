'use client';

/**
 * Landing post-demo — bring your own agent subscriptions / logins.
 *
 * Beats:
 *   1. Featured providers you already pay for
 *   2. ACP logo wall — any coding agent that speaks ACP
 * Team collaboration lives under the power (usage / PR) section.
 */

import { LandingAgentBanner } from './landing-agent-banner';
import { LandingSectionHead } from './landing-section-head';
import { LANDING_AGENTS } from './landing-agents.generated';

export type SubscriptionsSectionCopy = {
  /** Optional category label. Omit when the title already carries the meaning. */
  eyebrow?: string;
  title: string;
  body: string;
  note: string;
  providers: readonly { id: string; label: string; hint: string }[];
  /** ACP-openness logo wall: any coding agent that adapts ACP plugs in. */
  wall: {
    title: string;
    body: string;
    /** Accessible region name for the decorative logo marquee. */
    label: string;
  };
};

const MARK_BY_ID = new Map(LANDING_AGENTS.map((agent) => [agent.id, agent]));

/** Map marketing provider ids → mark ids in landing-agents.generated. */
const MARK_ALIASES: Record<string, string> = {
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  grok: 'grok',
  kimi: 'kimi',
};

export function LandingSubscriptionsSection({ copy }: { copy: SubscriptionsSectionCopy }) {
  return (
    <section className="home-section home-subs" aria-labelledby="home-subs-title">
      <div className="home-shell">
        <div className="home-split">
          <LandingSectionHead
            index="02"
            eyebrow={copy.eyebrow}
            title={copy.title}
            titleId="home-subs-title"
            body={copy.body}
          >
            <p className="home-footnote">{copy.note}</p>
          </LandingSectionHead>

          <ul className="home-subs__providers">
            {copy.providers.map((provider) => {
              const markId = MARK_ALIASES[provider.id] ?? provider.id;
              const mark = MARK_BY_ID.get(markId);
              return (
                <li key={provider.id} className="home-card home-subs__provider" data-glow="">
                  <span className="home-subs__mark" aria-hidden="true">
                    {mark ? (
                      <span
                        className="home-subs__glyph"
                        // Registry marks are trusted build-time assets.
                        dangerouslySetInnerHTML={{ __html: mark.svg }}
                      />
                    ) : (
                      <span>{provider.label.slice(0, 1)}</span>
                    )}
                  </span>
                  <span className="home-subs__label">{provider.label}</span>
                  <span className="home-subs__hint">{provider.hint}</span>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="home-subs__wall">
          <div className="home-subs__wall-head">
            <h3 className="home-h3">{copy.wall.title}</h3>
            <p className="home-body">{copy.wall.body}</p>
          </div>
          <LandingAgentBanner label={copy.wall.label} />
        </div>
      </div>
    </section>
  );
}

export default LandingSubscriptionsSection;

'use client';

/**
 * Landing — one agent runs the others.
 * Scannable claim + short use cases + an ASCII session tree (no MCP diagram, no CLI).
 */

import { LANDING_AGENTS } from './landing-agents.generated';
import { LandingSectionHead } from './landing-section-head';

const MARK_BY_ID = new Map(LANDING_AGENTS.map((agent) => [agent.id, agent]));

export type OrchestrationSectionCopy = {
  title: string;
  body: string;
  docsLink?: { href: string; label: string };
  useCases: readonly { title: string; body: string }[];
  hubLabel: string;
  sessions: readonly { task: string; agentId: string }[];
};

export function LandingOrchestrationSection({ copy }: { copy: OrchestrationSectionCopy }) {
  const last = copy.sessions.length - 1;
  return (
    <section className="home-section home-orch" aria-labelledby="home-orch-title">
      <div className="home-shell home-split">
        <div>
          <LandingSectionHead
            index="03"
            title={copy.title}
            titleId="home-orch-title"
            body={copy.body}
            docsLink={copy.docsLink}
          />
          <ol className="home-list">
            {copy.useCases.map((item, index) => (
              <li key={item.title} className="home-list__item">
                <span className="home-list__index" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <span>
                  <strong className="home-list__title">{item.title}</strong>
                  <span className="home-list__body">{item.body}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>

        <figure className="home-panel home-orch__tree" aria-label={copy.title} data-glow="">
          <div className="home-panel__bar" aria-hidden="true">
            <span className="home-panel__dots" />
            <span>sessions</span>
          </div>
          <div className="home-orch__hub">
            <span className="home-orch__pulse" aria-hidden="true" />
            <span>{copy.hubLabel}</span>
          </div>
          <ul className="home-orch__sessions">
            {copy.sessions.map((session, index) => {
              const mark = MARK_BY_ID.get(session.agentId);
              return (
                <li key={session.task} className="home-orch__session" data-last={index === last}>
                  <span className="home-orch__branch" aria-hidden="true">
                    {index === last ? '└──' : '├──'}
                  </span>
                  <span className="home-orch__task">{session.task}</span>
                  <span className="home-orch__leader" aria-hidden="true" />
                  {mark ? (
                    <span className="home-orch__agent">
                      <span
                        className="home-orch__glyph"
                        aria-hidden="true"
                        dangerouslySetInnerHTML={{ __html: mark.svg }}
                      />
                      {mark.name}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </figure>
      </div>
    </section>
  );
}

export default LandingOrchestrationSection;

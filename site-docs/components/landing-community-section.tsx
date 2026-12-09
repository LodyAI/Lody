'use client';

import { useState } from 'react';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import {
  getCommunityColumns,
  type CommunityPost,
  type CommunitySource,
} from './landing-community-data';
import { LandingSectionHead } from './landing-section-head';

const X_HREF = 'https://x.com/lody_ai';
const DISCORD_HREF = 'https://discord.gg/E8mZtMu38s';

export type CommunitySectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  wallAriaLabel: string;
  pauseLabel: string;
  playLabel: string;
  followXLabel: string;
  joinDiscordLabel: string;
};

function SourceIcon({ source }: { source: CommunitySource }) {
  if (source === 'x') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
      </svg>
    );
  }
  if (source === 'discord') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M20.317 4.37a19.8 19.8 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.11.79-.25.79-.55v-2.15c-3.2.7-3.87-1.35-3.87-1.35-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.47.11-3.06 0 0 .97-.31 3.18 1.18a11.05 11.05 0 0 1 5.8 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.77.11 3.06.74.81 1.19 1.84 1.19 3.1 0 4.43-2.7 5.4-5.27 5.69.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.55A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function QuoteText({ text }: { text: string }) {
  const parts = text.split(/(@lody_ai)/g);
  return (
    <p className="home-community__quote">
      {parts.map((part, index) =>
        part === '@lody_ai' ? (
          <span className="home-community__mention" key={index}>
            {part}
          </span>
        ) : (
          part
        )
      )}
    </p>
  );
}

function CommunityCard({ post, duplicate }: { post: CommunityPost; duplicate: boolean }) {
  const inner = (
    <>
      <div className="home-community__card-head">
        <picture className="home-community__avatar">
          <source srcSet={`${post.avatarBase}.avif`} type="image/avif" />
          <img
            src={`${post.avatarBase}.webp`}
            alt={duplicate ? '' : post.author}
            width={36}
            height={36}
            loading="lazy"
            decoding="async"
          />
        </picture>
        <div className="home-community__author">
          <span className="home-community__name">{post.author}</span>
          <span className="home-community__handle">{post.handle}</span>
        </div>
        <span className="home-community__source" aria-hidden="true">
          <SourceIcon source={post.source} />
        </span>
      </div>

      <QuoteText text={post.quote} />

      <div className="home-community__foot">
        <span className="home-community__tag">{post.tag}</span>
        <span className="home-community__date">{post.date}</span>
      </div>
    </>
  );

  if (post.href) {
    return (
      <a
        className="home-card home-community__card home-community__card--link"
        href={post.href}
        target="_blank"
        rel="noopener noreferrer"
        tabIndex={duplicate ? -1 : undefined}
        data-glow=""
      >
        {inner}
      </a>
    );
  }

  return (
    <article className="home-card home-community__card" data-glow="">
      {inner}
    </article>
  );
}

export function LandingCommunitySection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: CommunitySectionCopy;
}) {
  const [paused, setPaused] = useState(false);
  const columns = getCommunityColumns(locale);

  return (
    <section className="home-section home-community" aria-labelledby="home-community-title">
      <div className="home-shell">
        <div className="home-community__head">
          <LandingSectionHead
            eyebrow={copy.eyebrow}
            title={copy.title}
            titleId="home-community-title"
            body={copy.body}
          />

          <div className="home-community__controls">
            <a
              className="home-community__social"
              href={X_HREF}
              target="_blank"
              rel="noopener noreferrer"
            >
              <SourceIcon source="x" />
              <span>{copy.followXLabel}</span>
            </a>
            <a
              className="home-community__social"
              href={DISCORD_HREF}
              target="_blank"
              rel="noopener noreferrer"
            >
              <SourceIcon source="discord" />
              <span>{copy.joinDiscordLabel}</span>
            </a>
            <button
              type="button"
              className="home-community__toggle"
              aria-pressed={paused}
              aria-label={paused ? copy.playLabel : copy.pauseLabel}
              title={paused ? copy.playLabel : copy.pauseLabel}
              onClick={() => setPaused((prev) => !prev)}
            >
              {paused ? (
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 12 12"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M3.1 1.9a.7.7 0 0 1 1.05-.6l6.1 3.7a.7.7 0 0 1 0 1.2l-6.1 3.7A.7.7 0 0 1 3.1 9.3V1.9Z" />
                </svg>
              ) : (
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 12 12"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <rect x="2.2" y="1.8" width="2.5" height="8.4" rx="0.8" />
                  <rect x="7.3" y="1.8" width="2.5" height="8.4" rx="0.8" />
                </svg>
              )}
              <span>{paused ? copy.playLabel : copy.pauseLabel}</span>
            </button>
          </div>
        </div>

        <div
          className="home-community__wall"
          data-inview=""
          data-paused={paused ? 'true' : 'false'}
          role="region"
          aria-label={copy.wallAriaLabel}
        >
          <div className="home-community__grid">
            {columns.map((col, colIndex) => (
              <div
                key={colIndex}
                className={`home-community__col home-community__col--${colIndex + 1}`}
              >
                <div className="home-community__track">
                  <div className="home-community__group">
                    {col.map((post) => (
                      <CommunityCard key={post.id} post={post} duplicate={false} />
                    ))}
                  </div>
                  <div
                    className="home-community__group home-community__group--dup"
                    aria-hidden="true"
                  >
                    {col.map((post) => (
                      <CommunityCard key={`${post.id}-dup`} post={post} duplicate={true} />
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export default LandingCommunitySection;

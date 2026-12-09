'use client';

import { useId, useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import { LandingSectionHead } from './landing-section-head';

export type SyncDeviceId = 'macbook' | 'studio' | 'iphone' | 'linux' | 'android' | 'cloud';

export type RemoteSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  diagram: {
    barTitle: string;
    liveStatus: string;
    engineName: string;
    unlimitedBadge: string;
    e2eeBadge: string;
    localFirstTag: string;
    syncedTag: string;
    ariaLabel: string;
    devices: Record<SyncDeviceId, { name: string; meta: string }>;
  };
  cliCommand: string;
  pillars: readonly [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string },
  ];
};

type HeroDeviceSpec = {
  id: SyncDeviceId;
  /** Top-left X, Y of the 138x40 device chip inside the 720x268 SVG viewBox. */
  x: number;
  y: number;
  /** Smooth S-curve conduit from the chip edge into the center Lody hub (360, 134). */
  path: string;
  /** Staggered animation timing so signal pulses glide organically. */
  beamClass: string;
};

const HERO_DEVICES: readonly HeroDeviceSpec[] = [
  {
    id: 'macbook',
    x: 52,
    y: 26,
    path: 'M 190 46 C 258 46, 276 118, 326 123',
    beamClass: 'sync-svg__beam--1',
  },
  {
    id: 'iphone',
    x: 24,
    y: 114,
    path: 'M 162 134 L 326 134',
    beamClass: 'sync-svg__beam--2',
  },
  {
    id: 'android',
    x: 52,
    y: 202,
    path: 'M 190 222 C 258 222, 276 150, 326 145',
    beamClass: 'sync-svg__beam--3',
  },
  {
    id: 'studio',
    x: 530,
    y: 26,
    path: 'M 530 46 C 462 46, 444 118, 394 123',
    beamClass: 'sync-svg__beam--4',
  },
  {
    id: 'linux',
    x: 558,
    y: 114,
    path: 'M 558 134 L 394 134',
    beamClass: 'sync-svg__beam--5',
  },
  {
    id: 'cloud',
    x: 530,
    y: 202,
    path: 'M 530 222 C 462 222, 444 150, 394 145',
    beamClass: 'sync-svg__beam--6',
  },
];

/** Subtle fading horizon stems hinting at unbounded multi-device scale. */
const HORIZON_STEMS: readonly {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dotX: number;
  dotY: number;
}[] = [
  { x1: 52, y1: 46, x2: 12, y2: 46, dotX: 10, dotY: 46 },
  { x1: 24, y1: 134, x2: 4, y2: 134, dotX: 4, dotY: 134 },
  { x1: 52, y1: 222, x2: 12, y2: 222, dotX: 10, dotY: 222 },
  { x1: 668, y1: 46, x2: 708, y2: 46, dotX: 710, dotY: 46 },
  { x1: 696, y1: 134, x2: 716, y2: 134, dotX: 716, dotY: 134 },
  { x1: 668, y1: 222, x2: 708, y2: 222, dotX: 710, dotY: 222 },
];

function DeviceGlyph({ id }: { id: SyncDeviceId }) {
  switch (id) {
    case 'macbook':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-7.5" y="-5" width="15" height="9.8" rx="1.6" />
          <path d="M -9.5 6.8 H 9.5" />
        </g>
      );
    case 'studio':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-7.2" y="-4.8" width="14.4" height="9.6" rx="2.4" />
          <path d="M -3.6 1.5 H 0.4" />
          <circle cx="3.6" cy="1.5" r="0.8" fill="currentColor" stroke="none" />
        </g>
      );
    case 'iphone':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-4.5" y="-7.5" width="9" height="15" rx="2.1" />
          <path d="M -1.6 -5.1 H 1.6" strokeWidth="1.2" />
        </g>
      );
    case 'linux':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-7.5" y="-6.4" width="15" height="5.4" rx="1.4" />
          <rect x="-7.5" y="1" width="15" height="5.4" rx="1.4" />
          <circle cx="-4.3" cy="-3.7" r="0.75" fill="currentColor" stroke="none" />
          <circle cx="-4.3" cy="3.7" r="0.75" fill="currentColor" stroke="none" />
          <path d="M 0.8 -3.7 H 4.8 M 0.8 3.7 H 4.8" />
        </g>
      );
    case 'android':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-4.8" y="-7.5" width="9.6" height="15" rx="1.8" />
          <circle cx="0" cy="-5.1" r="0.75" fill="currentColor" stroke="none" />
          <path d="M -2 5.1 H 2" strokeWidth="1.1" />
        </g>
      );
    case 'cloud':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d="M -4.4 5 H 4.8 A 3.2 3.2 0 0 0 5.2 -1.2 A 4.4 4.4 0 0 0 -3.3 -2.5 A 3.5 3.5 0 0 0 -4.4 5 Z" />
        </g>
      );
  }
}

function SyncConstellationSvg({
  diagram,
  activeId,
  onSelect,
}: {
  diagram: RemoteSectionCopy['diagram'];
  activeId: SyncDeviceId;
  onSelect: (id: SyncDeviceId) => void;
}) {
  const uid = useId().replace(/:/g, '');
  const coreGlowId = `sync-glow-${uid}`;
  const hubGradId = `sync-hub-${uid}`;

  return (
    <svg className="sync-svg" viewBox="0 0 720 268" role="img" aria-label={diagram.ariaLabel}>
      <defs>
        <radialGradient id={coreGlowId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="hsl(var(--landing-ink))" stopOpacity="0.06" />
          <stop offset="55%" stopColor="hsl(var(--ui-green))" stopOpacity="0.03" />
          <stop offset="100%" stopColor="hsl(var(--landing-ink))" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={hubGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="hsl(var(--landing-surface-2))" />
          <stop offset="100%" stopColor="hsl(var(--landing-surface-1))" />
        </linearGradient>
      </defs>

      {/* Whisper-quiet ambient center depth */}
      <circle cx="360" cy="134" r="118" fill={`url(#${coreGlowId})`} />

      {/* Minimal architectural concentric rings */}
      <circle className="sync-svg__orbit sync-svg__orbit--outer" cx="360" cy="134" r="106" />
      <circle className="sync-svg__orbit sync-svg__orbit--mid" cx="360" cy="134" r="56" />

      {/* Quiet outward continuation stems implying unbounded device scale */}
      <g className="sync-svg__horizon" aria-hidden="true">
        {HORIZON_STEMS.map((stem, idx) => (
          <g key={idx}>
            <line
              className="sync-svg__horizon-line"
              x1={stem.x1}
              y1={stem.y1}
              x2={stem.x2}
              y2={stem.y2}
            />
            <circle className="sync-svg__horizon-dot" cx={stem.dotX} cy={stem.dotY} r="2" />
          </g>
        ))}
      </g>

      {/* Clean hairline S-curve conduits + restrained traveling pulses */}
      <g>
        {HERO_DEVICES.map((device) => {
          const isActive = device.id === activeId;
          return (
            <g key={device.id}>
              <path
                className={`sync-svg__rail${isActive ? ' sync-svg__rail--active' : ''}`}
                d={device.path}
              />
              <path
                className={`sync-svg__beam ${device.beamClass}${isActive ? ' sync-svg__beam--active' : ''}`}
                d={device.path}
                pathLength={100}
              />
            </g>
          );
        })}
      </g>

      {/* Center Lody Sync Hub */}
      <g className="sync-svg__core">
        <rect
          className="sync-svg__hub-outer"
          x="326"
          y="100"
          width="68"
          height="68"
          rx="17"
          fill={`url(#${hubGradId})`}
        />
        <image
          href="/landing/icon-transparent.png"
          x="340"
          y="114"
          width="40"
          height="40"
          preserveAspectRatio="xMidYMid meet"
        />
        <text className="sync-svg__hub-label" x="360" y="187" textAnchor="middle">
          {diagram.engineName}
        </text>
      </g>

      {/* 6 Interactive Compact Device Chips */}
      {HERO_DEVICES.map((device) => {
        const meta = diagram.devices[device.id];
        const isActive = device.id === activeId;
        return (
          <g
            key={device.id}
            className={`sync-svg__device${isActive ? ' sync-svg__device--active' : ''}`}
            transform={`translate(${device.x}, ${device.y})`}
            role="button"
            tabIndex={0}
            aria-pressed={isActive}
            aria-label={`${meta.name} ${meta.meta}`}
            onMouseEnter={() => onSelect(device.id)}
            onFocus={() => onSelect(device.id)}
            onClick={() => onSelect(device.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(device.id);
              }
            }}
          >
            <rect className="sync-svg__device-card" x="0" y="0" width="138" height="40" rx="10" />
            <g className="sync-svg__device-glyph" transform="translate(19, 20)">
              <DeviceGlyph id={device.id} />
            </g>
            <circle className="sync-svg__device-dot" cx="127" cy="20" r="2.2" />
            <text className="sync-svg__device-name" x="36" y="18">
              {meta.name}
            </text>
            <text className="sync-svg__device-meta" x="36" y="30.5">
              {meta.meta}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function LandingRemoteSection({ copy }: { copy: RemoteSectionCopy }) {
  const [activeDeviceId, setActiveDeviceId] = useState<SyncDeviceId>('macbook');

  return (
    <section className="home-section home-remote home-cli" aria-labelledby="home-remote-title">
      <div className="home-shell">
        <div className="home-sync__layout">
          <div className="home-sync__head">
            <LandingSectionHead
              align="center"
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-remote-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
          </div>

          <figure className="home-sync__panel" data-inview="">
            <div className="home-sync__stage">
              <SyncConstellationSvg
                diagram={copy.diagram}
                activeId={activeDeviceId}
                onSelect={setActiveDeviceId}
              />
            </div>

            <figcaption className="home-sync__foot">
              <div className="home-sync__meta">
                <span className="home-sync__meta-item">
                  <span className="home-sync__meta-symbol" aria-hidden="true">
                    ∞
                  </span>
                  <span>{copy.diagram.unlimitedBadge}</span>
                </span>
                <span className="home-sync__meta-item">
                  <svg
                    className="home-sync__meta-lock"
                    width="12"
                    height="12"
                    viewBox="0 0 14 14"
                    fill="none"
                    aria-hidden="true"
                  >
                    <rect
                      x="2.5"
                      y="6.2"
                      width="9"
                      height="6.2"
                      rx="1.6"
                      stroke="currentColor"
                      strokeWidth="1.25"
                    />
                    <path
                      d="M4.6 6.2V4.4a2.4 2.4 0 0 1 4.8 0v1.8"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                    />
                  </svg>
                  <span>{copy.diagram.e2eeBadge}</span>
                </span>
              </div>
              <code className="home-sync__cmd">
                <span className="home-sync__cmd-prompt" aria-hidden="true">
                  $
                </span>
                <span>{copy.cliCommand}</span>
              </code>
            </figcaption>
          </figure>

          <ul className="home-sync__pillars">
            {copy.pillars.map((pillar) => (
              <li className="home-sync__pillar" key={pillar.title}>
                <h3 className="home-sync__pillar-title">{pillar.title}</h3>
                <p className="home-sync__pillar-body">{pillar.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

export default LandingRemoteSection;

import type { SiteLocale } from '@site/src/site-pages/shared';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../landing-replica/utils';

/* Interactive explainers for the new-device verification code article.
   The codes and the attempt count come from runs of the real algorithm in
   `packages/e2ee-client/src/automatic-pairing-crypto.ts` over a synthetic
   context. The prerendered HTML holds a complete, readable state; JavaScript
   only adds stepping, motion and the experiment controls. Copy is plain
   language on purpose: the article keeps protocol terms in its folded
   technical section. */

const FIXTURE = {
  /** Honest exchange: both devices derive this code. */
  code: '151789',
  /** A server in the middle: the code the new device shows. */
  attackNew: '706075',
  /** Without a commitment: the old device's code for the first swapped keys. */
  swaps: ['132086', '316992', '190905', '752241', '110596', '462374'] as readonly string[],
  /** Without a commitment: the swap on which the old device's code matched. */
  matchedAfter: 3_147_521,
} as const;

type Copy = {
  steps: readonly { pill: string; caption: string }[];
  newDevice: string;
  oldDevice: string;
  server: string;
  privateKey: string;
  waiting: string;
  verified: string;
  enterCode: string;
  oldComputes: string;
  serverShort: string;
  serverRelay: string;
  serverBlind: string;
  serverSees: string;
  serverNever: string;
  seen: readonly string[];
  never: readonly string[];
  prev: string;
  next: string;
  replay: string;
  stepsLabel: string;
  lab: {
    modes: { open: string; sealed: string };
    modeLabel: string;
    newShows: string;
    oldComputes: string;
    oldInput: string;
    keyOpen: (n: string) => string;
    keySealed: string;
    mismatch: string;
    forged: string;
    grind: string;
    swap: string;
    reset: string;
    openIdle: string;
    openRunning: (n: string) => string;
    openDone: (n: string) => string;
    type: (code: string) => string;
    attemptsLeft: (n: number) => string;
    sealedIdle: string;
    lockedTitle: string;
    lockedBody: string;
  };
};

const ZH: Copy = {
  steps: [
    {
      pill: '发出承诺',
      caption:
        '新设备发起申请后，旧设备生成临时密钥对和一个随机数，只把它们的哈希（承诺）发给新设备。',
    },
    { pill: '交出公钥', caption: '新设备收到承诺之后，才把自己的临时公钥发出去。' },
    {
      pill: '公开并核对',
      caption: '旧设备公开临时公钥和随机数。新设备重新计算哈希，和承诺一致才继续。',
    },
    {
      pill: '算出 6 位数',
      caption:
        '双方用 ECDH 算出同一个共享秘密，再派生出 6 位数。新设备显示它，你在旧设备上输入核对。',
    },
  ],
  newDevice: '新设备',
  oldDevice: '旧设备',
  server: 'Lody 服务器',
  privateKey: '私钥',
  waiting: '等待中',
  verified: '承诺核对通过',
  enterCode: '输入数字',
  oldComputes: '也算出了这串数字，只在本机用来比对，不显示',
  serverShort: '服务器',
  serverRelay: '只转发',
  serverBlind: '算不出共享秘密',
  serverSees: '服务器看得到',
  serverNever: '服务器永远看不到',
  seen: ['承诺（哈希）', '新设备的临时公钥', '旧设备的临时公钥和随机数'],
  never: ['两把私钥', '共享秘密', '6 位数和配对密钥'],
  prev: '上一步',
  next: '下一步',
  replay: '重新播放',
  stepsLabel: '步骤',
  lab: {
    modes: { open: '没有承诺', sealed: '先发承诺（Lody 的做法）' },
    modeLabel: '做法',
    newShows: '新设备显示',
    oldComputes: '旧设备算出的',
    oldInput: '旧设备的输入框',
    keyOpen: (n) => `坏服务器的第 ${n} 把假公钥`,
    keySealed: '承诺已经发出，假公钥改不了',
    mismatch: '对不上',
    forged: '被坏服务器凑出来了',
    grind: '快速模拟后台猛刷',
    swap: '手动换一次',
    reset: '重新开始',
    openIdle:
      '没有承诺时，坏服务器先拿到了旧设备的公钥和随机数，可以在自己电脑上不停换假公钥、算出旧设备会得到的数字，直到和新设备的一样。',
    openRunning: (n) => `后台已经换了 ${n} 把假公钥…`,
    openDone: (n) =>
      `换到第 ${n} 把时，两边数字一样了。你照着新设备输入，旧设备就会批准坏服务器的设备。这个次数是用真实算法跑出来的，一台普通电脑的一个核心用了大约 7 分半钟。`,
    type: (code) => `把新设备上的 ${code} 输进去`,
    attemptsLeft: (n) => `数字对不上，还剩 ${n} 次机会`,
    sealedIdle:
      '有了承诺，坏服务器交出假公钥时还不知道旧设备的公钥和随机数，算不出旧设备会得到什么数字，只能碰运气，约百万分之一。试着照新设备上的数字输入：',
    lockedTitle: '输错 3 次，这次申请已作废',
    lockedBody: '坏服务器出局了。在新设备上重新发起申请，会得到新的数字。',
  },
};

const COPY: Partial<Record<SiteLocale, Copy>> = { zh: ZH };
const copyFor = (locale: SiteLocale) => COPY[locale] ?? ZH;
const group = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;
const count = (n: number) => n.toLocaleString('en-US');

function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return reduced;
}

const stage =
  'not-prose my-8 rounded-2xl border border-fd-border bg-fd-card p-5 text-fd-card-foreground sm:p-7';
const focusRing =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-ring';
const primaryButton = cn(
  'inline-flex h-10 items-center rounded-full bg-fd-primary px-5 text-sm font-medium text-fd-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40',
  focusRing
);
const outlineButton = cn(
  'inline-flex h-10 items-center rounded-full border border-fd-border bg-fd-background px-5 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent',
  focusRing
);
const quietButton = cn(
  'inline-flex h-10 items-center rounded-full px-4 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent disabled:cursor-not-allowed disabled:opacity-40',
  focusRing
);

/* ---------- Icons: one stroke weight, drawn for this article ---------- */

function Icon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('size-5 shrink-0', className)}
    >
      {children}
    </svg>
  );
}
const HashIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
    <path d="M10 7.5l-1.2 9M15.2 7.5l-1.2 9M7.5 10.2h9.5M7 13.8h9.5" />
  </Icon>
);
const KeyIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <circle cx="8" cy="12" r="3.5" />
    <path d="M11.5 12H20M17 12v3M20 12v2" />
  </Icon>
);
const LockIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
    <path d="M8 10.5V8a4 4 0 018 0v2.5" />
  </Icon>
);
const CheckIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Icon>
);
const ShieldIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M12 3l7 3v5.5c0 4.3-3 7.7-7 9.5-4-1.8-7-5.2-7-9.5V6z" />
    <path d="M8.8 12.2l2.2 2.2 4.2-4.4" />
  </Icon>
);

/* ---------- Diagram A: how two devices agree on a code ---------- */

type Beacon = { icon: 'hash' | 'key'; toNew: boolean } | null;
const BEACONS: readonly Beacon[] = [
  { icon: 'hash', toNew: true },
  { icon: 'key', toNew: false },
  { icon: 'key', toNew: true },
  null,
];
const deviceColumn = 'w-[104px] shrink-0 sm:w-[190px]';
const litScreen =
  'border-fd-primary bg-[color-mix(in_oklab,var(--color-fd-primary)_7%,var(--color-fd-background))]';

function Laptop({
  step,
  copy,
  screenRef,
}: {
  step: number;
  copy: Copy;
  screenRef: React.Ref<HTMLDivElement>;
}) {
  return (
    <div className="flex flex-col items-center">
      <div
        ref={screenRef}
        className={cn(
          'relative flex h-[64px] w-[92px] items-center justify-center rounded-[10px] border-[1.5px] border-fd-foreground/55 bg-fd-background transition-colors duration-500 sm:h-[104px] sm:w-[160px]',
          step === 4 && litScreen
        )}
      >
        {step === 4 ? (
          <span className="text-[15px] font-semibold tabular-nums tracking-[0.06em] sm:text-2xl sm:tracking-[0.08em]">
            {group(FIXTURE.code)}
          </span>
        ) : step === 3 ? (
          <span className="flex items-center gap-1 text-xs font-medium text-fd-success sm:text-sm">
            <CheckIcon className="size-4" />
            {copy.verified}
          </span>
        ) : (
          <span className="text-xs text-fd-muted-foreground">{copy.waiting}</span>
        )}
      </div>
      <div className="h-[6px] w-[104px] rounded-b-md bg-fd-foreground/55 sm:w-[190px]" />
    </div>
  );
}

function Phone({
  step,
  copy,
  phoneRef,
}: {
  step: number;
  copy: Copy;
  phoneRef: React.Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={phoneRef}
      className={cn(
        'flex h-[100px] w-[54px] flex-col items-center justify-center gap-1.5 rounded-[14px] border-[1.5px] border-fd-foreground/55 bg-fd-background transition-colors duration-500 sm:h-[150px] sm:w-[82px] sm:rounded-[20px]',
        step === 4 && litScreen
      )}
    >
      {step === 4 ? (
        <>
          <span className="text-[10px] text-fd-muted-foreground sm:text-[11px]">
            {copy.enterCode}
          </span>
          <span className="flex gap-[2px] sm:gap-[3px]">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <span
                key={i}
                className={cn(
                  'h-2.5 w-1 rounded-[2px] border border-fd-foreground/40 sm:h-4 sm:w-2',
                  i === 2 && 'me-[2px] sm:me-[3px]'
                )}
              />
            ))}
          </span>
        </>
      ) : (
        <span className="text-[11px] text-fd-muted-foreground">{copy.waiting}</span>
      )}
    </div>
  );
}

function PrivateKey({ label }: { label: string }) {
  return (
    <span className="mt-3 inline-flex items-center gap-1 rounded-full bg-fd-primary/10 px-2.5 py-1 text-xs font-medium text-fd-primary">
      <KeyIcon className="size-3.5" />
      {label}
    </span>
  );
}

/** Four-step diagram: sealed envelope, card, opening, matching code. */
export function PairingExchangeDiagram({ locale }: { locale: SiteLocale }) {
  const copy = copyFor(locale);
  const total = copy.steps.length;
  const reduced = useReducedMotion();
  // The prerendered state is the finished exchange, which has no message in flight.
  const [step, setStep] = useState(total);
  const [track, setTrack] = useState<{
    start: number;
    middle: number;
    end: number;
    laptopEdge: number;
    phoneEdge: number;
  } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const laptopRef = useRef<HTMLDivElement>(null);
  const phoneRef = useRef<HTMLDivElement>(null);
  const beaconRef = useRef<HTMLDivElement>(null);
  const animate = useRef(false);
  const beacon = BEACONS[step - 1];

  // Messages rest just outside a device, so measure the devices' edges.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      const box = row.getBoundingClientRect();
      const laptop = laptopRef.current!.getBoundingClientRect();
      const phone = phoneRef.current!.getBoundingClientRect();
      const gap = 26;
      setTrack({
        start: laptop.right - box.left + gap,
        laptopEdge: laptop.right - box.left,
        phoneEdge: phone.left - box.left,
        middle: box.width / 2,
        end: phone.left - box.left - gap,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const node = beaconRef.current;
    if (!animate.current || !node || !beacon || !track || reduced) return;
    const from = beacon.toNew ? track.end : track.start;
    const to = beacon.toNew ? track.start : track.end;
    const motion = node.animate(
      [
        { left: `${from}px`, opacity: 0 },
        { left: `${from}px`, opacity: 1, offset: 0.12 },
        { left: `${track.middle}px`, offset: 0.55 },
        { left: `${to}px`, opacity: 1 },
      ],
      { duration: 1300, easing: 'cubic-bezier(.45,.05,.35,1)' }
    );
    return () => motion.cancel();
  }, [step, beacon, track, reduced]);

  const go = (next: number) => {
    animate.current = true;
    setStep(Math.min(total, Math.max(1, next)));
  };
  const seenCount = Math.min(step, 3);
  const gap = <div className="flex-1" />;

  return (
    <figure className={stage}>
      <div role="group" aria-label={copy.stepsLabel} className="flex flex-wrap gap-1.5">
        {copy.steps.map((s, i) => {
          const n = i + 1;
          return (
            <button
              key={s.pill}
              type="button"
              aria-current={n === step ? 'step' : undefined}
              onClick={() => go(n)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-sm transition-colors',
                focusRing,
                n === step
                  ? 'bg-fd-primary text-fd-primary-foreground'
                  : n < step
                    ? 'bg-fd-primary/10 text-fd-primary'
                    : 'bg-fd-muted text-fd-muted-foreground hover:text-fd-foreground'
              )}
            >
              <span className="tabular-nums">{n}</span>
              {s.pill}
            </button>
          );
        })}
      </div>

      <div ref={rowRef} className="relative mt-9 flex items-center">
        <div className={cn(deviceColumn, 'relative z-[1] flex justify-center')}>
          <Laptop step={step} copy={copy} screenRef={laptopRef} />
        </div>
        {gap}
        <div
          className={cn(
            'relative z-[1] flex h-11 shrink-0 items-center justify-center rounded-2xl border border-fd-border bg-fd-muted px-2.5 text-xs sm:h-12 sm:min-w-[110px] sm:px-3 sm:text-sm',
            step === 4 && 'text-fd-muted-foreground'
          )}
        >
          {step === 4 ? (
            <span className="flex items-center gap-1.5 tabular-nums tracking-[0.08em]">
              <LockIcon className="size-4" />
              ??? ???
            </span>
          ) : (
            <span className="font-medium">
              <span className="sm:hidden">{copy.serverShort}</span>
              <span className="max-sm:hidden">{copy.server}</span>
            </span>
          )}
        </div>
        {gap}
        <div className={cn(deviceColumn, 'relative z-[1] flex justify-center')}>
          <Phone step={step} copy={copy} phoneRef={phoneRef} />
        </div>
        {track && (
          <div
            aria-hidden="true"
            style={{ left: track.laptopEdge, width: track.phoneEdge - track.laptopEdge }}
            className="absolute top-1/2 -z-0 border-t border-dashed border-fd-foreground/25"
          />
        )}
        {beacon && track && (
          <div
            ref={beaconRef}
            aria-hidden="true"
            style={{ left: `${beacon.toNew ? track.start : track.end}px` }}
            className="absolute top-1/2 z-[2] flex size-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-fd-primary/30 bg-fd-background text-fd-primary shadow-sm"
          >
            {beacon.icon === 'hash' ? <HashIcon /> : <KeyIcon />}
          </div>
        )}
      </div>

      <div className="flex items-start text-center text-sm">
        <div className={cn(deviceColumn, 'flex flex-col items-center')}>
          <span className="mt-3 font-semibold">{copy.newDevice}</span>
          <PrivateKey label={copy.privateKey} />
        </div>
        <div className="mt-3 flex-1 px-1 text-xs text-fd-muted-foreground sm:text-sm">
          {step === 4 ? copy.serverBlind : copy.serverRelay}
        </div>
        <div className={cn(deviceColumn, 'flex flex-col items-center')}>
          <span className="mt-3 font-semibold">{copy.oldDevice}</span>
          <PrivateKey label={copy.privateKey} />
        </div>
      </div>

      <p
        aria-live="polite"
        className="mx-auto mt-7 mb-0 max-w-[30em] text-center text-base leading-relaxed [text-wrap:balance]"
      >
        {copy.steps[step - 1]!.caption}
        {step === 4 && (
          <span className="mt-1 block text-sm text-fd-muted-foreground">
            {copy.oldDevice}
            {copy.oldComputes}
          </span>
        )}
      </p>

      <div className="mt-7 grid gap-4 border-t border-fd-border pt-5 text-sm sm:grid-cols-2">
        <div>
          <div className="mb-2 text-fd-muted-foreground">{copy.serverSees}</div>
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
            {copy.seen.map((item, i) => (
              <li
                key={item}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border border-fd-border px-2.5 py-1 transition-opacity duration-300',
                  i >= seenCount && 'opacity-30'
                )}
              >
                {i === 0 ? <HashIcon className="size-4" /> : <KeyIcon className="size-4" />}
                {item}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="mb-2 text-fd-muted-foreground">{copy.serverNever}</div>
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
            {copy.never.map((item, i) => (
              <li
                key={item}
                className="inline-flex items-center gap-1.5 rounded-full bg-fd-primary/10 px-2.5 py-1 text-fd-primary"
              >
                {i === 0 ? <KeyIcon className="size-4" /> : <LockIcon className="size-4" />}
                {item}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="mt-6 flex justify-end gap-1">
        {step === total ? (
          <button type="button" className={outlineButton} onClick={() => go(1)}>
            {copy.replay}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={quietButton}
              disabled={step <= 1}
              onClick={() => go(step - 1)}
            >
              {copy.prev}
            </button>
            <button type="button" className={primaryButton} onClick={() => go(step + 1)}>
              {copy.next}
            </button>
          </>
        )}
      </div>
    </figure>
  );
}

/* ---------- Diagram B: play the bad server ---------- */

type Tone = 'neutral' | 'error' | 'warning' | 'muted';
const SLOT_TONE: Record<Tone, string> = {
  neutral: 'border-fd-border text-fd-foreground',
  muted: 'border-dashed border-fd-border text-fd-muted-foreground',
  error: 'border-fd-error/45 text-fd-error',
  warning: 'border-fd-warning/60 text-fd-warning',
};

function CodeSlots({
  code,
  tone = 'neutral',
  slotsRef,
}: {
  code: string;
  tone?: Tone;
  slotsRef?: React.Ref<HTMLDivElement>;
}) {
  return (
    <div ref={slotsRef} className="flex gap-1.5 sm:gap-2">
      {Array.from({ length: 6 }, (_, i) => (
        <span
          key={i}
          className={cn(
            'flex h-11 w-9 items-center justify-center rounded-lg border-[1.5px] bg-fd-background text-xl font-semibold tabular-nums transition-colors duration-300 sm:h-12 sm:w-10',
            SLOT_TONE[tone],
            i === 3 && 'ms-2'
          )}
        >
          {code[i] ?? ''}
        </span>
      ))}
    </div>
  );
}

function Row({
  label,
  children,
  aside,
}: {
  label: string;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
      <div className="text-sm text-fd-muted-foreground sm:w-28 sm:shrink-0">{label}</div>
      {children}
      {aside}
    </div>
  );
}

function Badge({ tone, children }: { tone: 'error' | 'warning'; children: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex w-fit items-center rounded-full px-2.5 py-1 text-xs font-medium',
        tone === 'error' ? 'bg-fd-error/10 text-fd-error' : 'bg-fd-warning/15 text-fd-warning'
      )}
    >
      {children}
    </span>
  );
}

const GRIND_MS = 2600;
const randomCode = (seed: number) => String((seed * 7919 + 104729) % 1_000_000).padStart(6, '0');

/** "Play the bad server": an exchange without a commitment next to Lody's. */
export function PairingAttackLab({ locale }: { locale: SiteLocale }) {
  const copy = copyFor(locale).lab;
  const reduced = useReducedMotion();
  const [mode, setMode] = useState<'open' | 'sealed'>('open');
  const [swaps, setSwaps] = useState(1);
  const [grind, setGrind] = useState<'idle' | 'running' | 'done'>('idle');
  const [misses, setMisses] = useState(0);
  const frame = useRef<number | null>(null);
  const slots = useRef<HTMLDivElement>(null);

  const stop = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  };
  useEffect(() => stop, []);

  const reset = () => {
    stop();
    setSwaps(1);
    setGrind('idle');
    setMisses(0);
  };
  const choose = (next: typeof mode) => {
    reset();
    setMode(next);
  };
  const runGrind = () => {
    if (reduced) {
      setSwaps(FIXTURE.matchedAfter);
      setGrind('done');
      return;
    }
    setGrind('running');
    const started = performance.now();
    const from = swaps;
    const tick = (now: number) => {
      const t = Math.min(1, (now - started) / GRIND_MS);
      setSwaps(Math.round(from + (FIXTURE.matchedAfter - from) * t ** 2.4));
      if (t < 1) frame.current = requestAnimationFrame(tick);
      else {
        frame.current = null;
        setGrind('done');
      }
    };
    frame.current = requestAnimationFrame(tick);
  };
  const typeCode = () => {
    setMisses((n) => n + 1);
    if (!reduced)
      slots.current?.animate(
        [
          { transform: 'translateX(0)' },
          { transform: 'translateX(-6px)' },
          { transform: 'translateX(5px)' },
          { transform: 'translateX(-3px)' },
          { transform: 'translateX(0)' },
        ],
        { duration: 380, easing: 'ease-out' }
      );
  };

  const oldCode =
    grind === 'done'
      ? FIXTURE.attackNew
      : grind === 'running'
        ? randomCode(swaps)
        : FIXTURE.swaps[(swaps - 1) % FIXTURE.swaps.length]!;
  const locked = misses >= 3;

  return (
    <figure className={stage}>
      <div
        role="radiogroup"
        aria-label={copy.modeLabel}
        className="relative grid grid-cols-2 rounded-full bg-fd-muted p-1 text-sm"
      >
        <span
          aria-hidden="true"
          className={cn(
            'absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-full border border-fd-border bg-fd-background shadow-sm transition-transform duration-300 ease-out motion-reduce:transition-none',
            mode === 'sealed' && 'translate-x-full'
          )}
        />
        {(['open', 'sealed'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={mode === value}
            onClick={() => choose(value)}
            className={cn(
              'relative z-[1] rounded-full px-3 py-2 text-center leading-snug transition-colors',
              focusRing,
              mode === value ? 'font-semibold text-fd-foreground' : 'text-fd-muted-foreground'
            )}
          >
            {copy.modes[value]}
          </button>
        ))}
      </div>

      <div className="mt-7 flex flex-col gap-4">
        <Row label={copy.newShows}>
          <CodeSlots code={FIXTURE.attackNew} />
        </Row>

        <div className="flex sm:ps-32">
          <span
            className={cn(
              'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm',
              mode === 'sealed'
                ? 'border-fd-primary/30 bg-fd-primary/10 text-fd-primary'
                : 'border-fd-border text-fd-muted-foreground'
            )}
          >
            {mode === 'sealed' ? <LockIcon className="size-4" /> : <KeyIcon className="size-4" />}
            {mode === 'sealed' ? copy.keySealed : copy.keyOpen(count(swaps))}
          </span>
        </div>

        {mode === 'open' ? (
          <Row
            label={copy.oldComputes}
            aside={
              grind === 'running' ? null : grind === 'done' ? (
                <Badge tone="warning">{copy.forged}</Badge>
              ) : (
                <Badge tone="error">{copy.mismatch}</Badge>
              )
            }
          >
            <CodeSlots
              code={oldCode}
              tone={grind === 'done' ? 'warning' : grind === 'running' ? 'muted' : 'error'}
            />
          </Row>
        ) : (
          <Row
            label={copy.oldInput}
            aside={
              misses > 0 && !locked ? (
                <Badge tone="error">{copy.attemptsLeft(3 - misses)}</Badge>
              ) : null
            }
          >
            <CodeSlots
              slotsRef={slots}
              code={misses > 0 ? FIXTURE.attackNew : ''}
              tone={misses > 0 ? 'error' : 'neutral'}
            />
          </Row>
        )}
      </div>

      <div className="mt-7 border-t border-fd-border pt-5">
        {mode === 'open' ? (
          <>
            <p
              aria-live="polite"
              className="m-0 max-w-[36em] text-[15px] leading-relaxed [text-wrap:balance]"
            >
              {grind === 'done'
                ? copy.openDone(count(FIXTURE.matchedAfter))
                : grind === 'running'
                  ? copy.openRunning(count(swaps))
                  : copy.openIdle}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {grind === 'done' ? (
                <button type="button" className={outlineButton} onClick={reset}>
                  {copy.reset}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={primaryButton}
                    disabled={grind === 'running'}
                    onClick={runGrind}
                  >
                    {copy.grind}
                  </button>
                  <button
                    type="button"
                    className={quietButton}
                    disabled={grind === 'running'}
                    onClick={() => setSwaps((n) => n + 1)}
                  >
                    {copy.swap}
                  </button>
                </>
              )}
            </div>
          </>
        ) : locked ? (
          <div
            aria-live="polite"
            className="flex items-start gap-3 rounded-xl bg-fd-success/10 p-4 text-fd-foreground"
          >
            <ShieldIcon className="mt-0.5 size-6 text-fd-success" />
            <div>
              <div className="font-semibold">{copy.lockedTitle}</div>
              <p className="m-0 mt-1 text-sm text-fd-muted-foreground">{copy.lockedBody}</p>
              <button type="button" className={cn(quietButton, '-ms-4 mt-2')} onClick={reset}>
                {copy.reset}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="m-0 max-w-[36em] text-[15px] leading-relaxed [text-wrap:balance]">
              {copy.sealedIdle}
            </p>
            <div className="mt-4">
              <button type="button" className={primaryButton} onClick={typeCode}>
                {copy.type(group(FIXTURE.attackNew))}
              </button>
            </div>
          </>
        )}
      </div>
    </figure>
  );
}

import { cn } from '../landing-replica/utils';

/* A prerendered sequence diagram in the shape of a Mermaid sequence diagram:
   participants across the top, a dashed lifeline under each, messages as
   arrows between lifelines and notes over one or several lifelines. It is
   plain HTML and CSS, so the whole diagram is in the static page and follows
   the docs theme without a client-side renderer. */

type Tone = 'default' | 'attack' | 'warn' | 'ok';

export type SequenceRow =
  | { from: number; to: number; label: string; tone?: Tone }
  | { over: number | readonly [number, number]; note: string; tone?: Tone };

const NOTE_TONE: Record<Tone, string> = {
  default: 'border-fd-border bg-fd-muted text-fd-foreground',
  attack: 'border-fd-error/40 bg-fd-error/10 text-fd-foreground',
  warn: 'border-fd-warning/50 bg-fd-warning/10 text-fd-foreground',
  ok: 'border-fd-success/40 bg-fd-success/10 text-fd-foreground',
};
const ARROW_TONE: Record<Tone, string> = {
  default: 'text-fd-foreground/70',
  attack: 'text-fd-error',
  warn: 'text-fd-warning',
  ok: 'text-fd-success',
};

function Arrow({ leftToRight, tone }: { leftToRight: boolean; tone: Tone }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 10"
      preserveAspectRatio="none"
      className={cn('block h-2.5 w-full overflow-visible', ARROW_TONE[tone])}
    >
      <line
        x1="0"
        y1="5"
        x2="100"
        y2="5"
        stroke="currentColor"
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
      {leftToRight ? (
        <path d="M100 5 l-6 -4 v8 z" fill="currentColor" />
      ) : (
        <path d="M0 5 l6 -4 v8 z" fill="currentColor" />
      )}
    </svg>
  );
}

export function SequenceDiagram({
  participants,
  rows,
  caption,
}: {
  participants: readonly string[];
  rows: readonly SequenceRow[];
  caption?: string;
}) {
  const n = participants.length;
  const columns = { gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` };
  const describe = rows
    .map((row) =>
      'note' in row
        ? `${[row.over]
            .flat()
            .map((i) => participants[i])
            .join('、')}：${row.note}`
        : `${participants[row.from]} → ${participants[row.to]}：${row.label}`
    )
    .join('\n');

  return (
    <figure className="not-prose my-6 rounded-xl border border-fd-border bg-fd-card px-3 py-5 text-fd-card-foreground sm:px-5">
      <div className="relative" role="img" aria-label={describe}>
        {/* Lifelines sit behind the rows, one per participant column. */}
        {participants.map((name, i) => (
          <div
            key={name}
            aria-hidden="true"
            className="absolute top-0 bottom-0 border-l border-dashed border-fd-foreground/20"
            style={{ left: `${((i + 0.5) / n) * 100}%` }}
          />
        ))}
        <div className="relative grid gap-y-3" style={columns}>
          {participants.map((name) => (
            <div key={name} className="flex justify-center px-1">
              <span className="rounded-lg border border-fd-border bg-fd-background px-2.5 py-1.5 text-center text-xs font-semibold sm:text-sm">
                {name}
              </span>
            </div>
          ))}
          {rows.map((row, index) => {
            if ('note' in row) {
              const [a, b] = Array.isArray(row.over)
                ? (row.over as readonly [number, number])
                : [row.over as number, row.over as number];
              return (
                <div
                  key={index}
                  className="flex justify-center px-1"
                  style={{
                    gridColumn: `${Math.min(a, b) + 1} / ${Math.max(a, b) + 2}`,
                    gridRow: index + 2,
                  }}
                >
                  {/* Opaque base so the lifelines do not show through the tint. */}
                  <div className="w-full max-w-[22rem] rounded-md bg-fd-card">
                    <div
                      className={cn(
                        'rounded-md border px-2.5 py-1.5 text-center text-xs leading-relaxed sm:text-[13px]',
                        NOTE_TONE[row.tone ?? 'default']
                      )}
                    >
                      {row.note}
                    </div>
                  </div>
                </div>
              );
            }
            const lo = Math.min(row.from, row.to);
            const hi = Math.max(row.from, row.to);
            const span = hi - lo + 1;
            const inset = `${(0.5 / span) * 100}%`;
            const tone = row.tone ?? 'default';
            return (
              <div
                key={index}
                className="relative"
                style={{ gridColumn: `${lo + 1} / ${hi + 2}`, gridRow: index + 2 }}
              >
                <div style={{ marginLeft: inset, marginRight: inset }}>
                  <div
                    className={cn(
                      'mx-auto mb-0.5 w-fit max-w-full rounded bg-fd-card px-1.5 text-center text-xs leading-snug sm:text-[13px]',
                      tone === 'attack' && 'text-fd-error'
                    )}
                  >
                    {row.label}
                  </div>
                  <Arrow leftToRight={row.to > row.from} tone={tone} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {caption ? (
        <figcaption className="mt-4 text-center text-xs text-fd-muted-foreground">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

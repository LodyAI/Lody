export type UsageTimelineBucketLike = {
  bucketStartMs: number;
  bucketLabel: string;
};

export type UsageTimelineWindowLike = {
  startMs: number;
  endMs: number;
  bucketSizeMs: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function createUsageTimelineFormatter(
  locale: string,
  timeZone?: string
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
    timeZoneName: 'shortOffset',
  });
}

export function formatUsageTimelineWindow(
  timeline: Pick<UsageTimelineWindowLike, 'startMs' | 'endMs'>,
  formatter: Intl.DateTimeFormat
): string {
  return `${formatter.format(timeline.startMs)} – ${formatter.format(timeline.endMs)}`;
}

export function usageTimelineHourLabels(
  buckets: Pick<UsageTimelineBucketLike, 'bucketStartMs'>[],
  timeZone: string
): string[] {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return buckets.map((bucket) => clock.format(bucket.bucketStartMs).replace(/:00$/, ''));
}

export function groupUsageWeekBuckets<
  TBucket extends Pick<UsageTimelineBucketLike, 'bucketStartMs'>,
>(buckets: TBucket[], timeZone: string) {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    hourCycle: 'h23',
  });
  const days = new Map<number, number[][]>();
  for (const [index, bucket] of buckets.entries()) {
    const wall = Object.fromEntries(
      clock.formatToParts(bucket.bucketStartMs).map(({ type, value }) => [type, Number(value)])
    );
    const dateMs = Date.UTC(wall.year!, wall.month! - 1, wall.day!);
    let hours = days.get(dateMs);
    if (!hours) {
      hours = Array.from({ length: 24 }, () => []);
      days.set(dateMs, hours);
    }
    hours[wall.hour!]!.push(index);
  }

  const hoursByDay = [...days.values()];
  const columns = Array.from({ length: 24 }, (_, hour) => {
    const repeats = Math.max(1, ...hoursByDay.map((hours) => hours[hour]!.length));
    return Array.from({ length: repeats }, (_, occurrence) => ({ hour, occurrence }));
  }).flat();

  return {
    labels: columns.map(({ hour }) => String(hour).padStart(2, '0')),
    rows: [...days]
      .sort(([left], [right]) => left - right)
      .map(([dateMs, hours]) => ({
        dateMs,
        bucketIndexes: columns.map(({ hour, occurrence }) => hours[hour]![occurrence]),
      })),
  };
}

export function formatUsageTimelineBucketInterval(
  timeline: Pick<UsageTimelineWindowLike, 'startMs' | 'endMs' | 'bucketSizeMs'>,
  bucket: Pick<UsageTimelineBucketLike, 'bucketStartMs'>,
  formatter: Intl.DateTimeFormat
): string {
  return formatUsageTimelineWindow(
    {
      startMs: Math.max(timeline.startMs, bucket.bucketStartMs),
      endMs: Math.min(timeline.endMs, bucket.bucketStartMs + timeline.bucketSizeMs),
    },
    formatter
  );
}

export function formatUsageTimelineBucketLabel(
  timeline: Pick<UsageTimelineWindowLike, 'bucketSizeMs'>,
  bucket: Pick<UsageTimelineBucketLike, 'bucketStartMs' | 'bucketLabel'>,
  timeFormatter: Intl.DateTimeFormat
): string {
  if (timeline.bucketSizeMs >= DAY_MS) {
    return bucket.bucketLabel;
  }

  return timeFormatter.format(bucket.bucketStartMs);
}

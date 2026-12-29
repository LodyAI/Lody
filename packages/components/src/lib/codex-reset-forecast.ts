import type { TFunction } from 'i18next';
import { z } from 'zod';

import {
  isSubscriptionQuotaEligible,
  type AgentConfigCliType,
  type AgentConfigId,
  type SubscriptionQuotaConfig,
} from '@lody/shared';
import { clamp } from './clamp';
import { toIntlLocale } from './intl-locale';

/**
 * Third-party Codex reset forecast client, domain model, and shared cache store.
 *
 * `codex-resets.com` is an unauthenticated public endpoint that classifies public posts into
 * probabilistic watches and announced scheduled resets. Forecasts are not commitments; schedules
 * remain pending until execution is reported.
 *
 * Non-type-enforceable invariants maintained by this module:
 * - Privacy & CSP: always `GET` with `credentials: 'omit'` (never send Lody credentials or account
 *   data). The origin `https://codex-resets.com` must stay allowlisted in `connect-src` only in
 *   `apps/electron/src/renderer/{index,devbar}.html`.
 * - User-initiated loading only: nothing loads in the background on app boot or hidden tabs. Only
 *   an active, revealed surface triggers `revalidate()`.
 * - Single shared store & bounded failure containment: all surfaces share one module-level store
 *   so concurrent callers coalesce onto one bounded-timeout in-flight request. Served `max-age`
 *   (CDN 4h) is clamped to [1m, 5m] with `If-None-Match` 304 revalidation; stale `data` survives
 *   revalidation and error, and negative clock deltas invalidate freshness.
 * - Parse boundary: `chancePercent` is an integer in [0, 100] or `null`; `source.url` is validated
 *   `http:`/`https:`; all `*Ms` timestamps are finite; unknown wire keys are stripped; malformed
 *   ancillary `source` or unknown `level` degrades to `null` instead of dropping the forecast.
 */

const CODEX_RESETS_STATUS_URL = 'https://codex-resets.com/api/v1/status';
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 1000;

export type CodexResetWatchLevel = 'elevated' | 'strong';

export type CodexResetSource = {
  author: string;
  /** Validated http(s) URL safe to place in an `href`. */
  url: string;
};

export type CodexResetWatch = {
  /** `null` when the API reports a level this build does not know. */
  level: CodexResetWatchLevel | null;
  /** Integer in [0, 100], or `null` when the forecast carries no numeric probability. */
  chancePercent: number | null;
  observedAtMs: number;
  expiresAtMs: number;
  text: string;
  source: CodexResetSource | null;
};

export type CodexResetAnnouncement = {
  announcedAtMs: number;
  text: string;
  source: CodexResetSource | null;
};

export type CodexScheduledReset = CodexResetAnnouncement & {
  scheduledForMs: number | null;
};

export type CodexResetStatus = {
  scheduledReset: CodexScheduledReset | null;
  watch: CodexResetWatch | null;
  latestReset: CodexResetAnnouncement | null;
};

/** Discriminated store state: `ready` guarantees `data`; `error` guarantees `error`. */
export type CodexResetForecastState =
  | { status: 'idle' }
  | { status: 'loading'; data: CodexResetStatus | null }
  | { status: 'ready'; data: CodexResetStatus }
  | { status: 'error'; data: CodexResetStatus | null; error: string };

/** Mutually exclusive domain outcome derived against a specific `nowMs`. */
export type CodexResetResolvedStatus =
  | { kind: 'scheduled'; reset: CodexScheduledReset; awaitingExecution: boolean }
  | { kind: 'watch'; watch: CodexResetWatch }
  | { kind: 'expired'; latestReset: CodexResetAnnouncement | null }
  | { kind: 'none'; latestReset: CodexResetAnnouncement | null };

/** Unified view model consumed by dialog, usage popover row, and Home Now board. */
export type CodexResetForecastView =
  | { phase: 'loading' }
  | { phase: 'unavailable'; error: string }
  | {
      phase: 'resolved';
      content: CodexResetResolvedStatus;
      refreshing: boolean;
      refreshError: string | null;
    };

export type CodexResetCompactSummary = {
  kind: 'scheduled' | 'watch';
  chancePercent: number | null;
  when: string;
};

export type CodexResetStatusFetchResult = {
  /** `null` on a 304: the caller's cached status is still current. */
  status: CodexResetStatus | null;
  /** Echo back on the next request as `If-None-Match`. */
  etag: string | null;
  /** `max-age` from the response, or `null` when the server did not say. */
  maxAgeMs: number | null;
};

export type CodexResetStatusFetcher = (options: {
  etag: string | null;
  signal?: AbortSignal;
}) => Promise<CodexResetStatusFetchResult>;

export type CodexResetForecastStore = {
  subscribe: (listener: () => void) => () => void;
  getState: () => CodexResetForecastState;
  /** Fetch unless a fresh value or an in-flight request already covers it. */
  revalidate: () => Promise<void>;
  /** Fetch now, ignoring the TTL. Coalesces with an in-flight request. */
  refresh: () => Promise<void>;
};

const sourceSchema = z.object({
  author: z.string().optional(),
  url: z.string().optional(),
});

const watchSchema = z.object({
  level: z.string(),
  reset_chance_percent: z.number().nullish(),
  observed_at: z.string(),
  expires_at: z.string(),
  text: z.string(),
  source: sourceSchema.nullish(),
});

const resetSchema = z.object({
  announced_at: z.string(),
  text: z.string(),
  source: sourceSchema.nullish(),
});

const scheduledResetSchema = resetSchema.extend({
  status: z.literal('scheduled'),
  scheduled_for: z.string().nullable(),
});

const statusResponseSchema = z.object({
  data: z.object({
    latest_reset: resetSchema.nullish(),
    scheduled_reset: scheduledResetSchema.nullish(),
    active_watch: watchSchema.nullish(),
  }),
});

function sanitizeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function parseSource(
  raw: z.infer<typeof sourceSchema> | null | undefined
): CodexResetSource | null {
  const url = sanitizeExternalUrl(raw?.url);
  if (!raw?.author || !url) return null;
  return { author: raw.author, url };
}

function parseTimestamp(raw: string): number | null {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseLevel(raw: string): CodexResetWatchLevel | null {
  return raw === 'elevated' || raw === 'strong' ? raw : null;
}

function parseChancePercent(raw: number | null | undefined): number | null {
  if (raw == null || !Number.isFinite(raw)) return null;
  return clamp(Math.round(raw), [0, 100]);
}

function parseCacheControlMaxAgeMs(header: string | null | undefined): number | null {
  if (!header) return null;
  const match = /(?:^|[\s,])max-age\s*=\s*"?(\d+)"?/i.exec(header);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

function parseCodexResetStatusResponse(value: unknown): CodexResetStatus | null {
  const parsed = statusResponseSchema.safeParse(value);
  if (!parsed.success) return null;

  const rawWatch = parsed.data.data.active_watch;
  let watch: CodexResetWatch | null = null;
  if (rawWatch) {
    const observedAtMs = parseTimestamp(rawWatch.observed_at);
    const expiresAtMs = parseTimestamp(rawWatch.expires_at);
    if (observedAtMs !== null && expiresAtMs !== null) {
      watch = {
        level: parseLevel(rawWatch.level),
        chancePercent: parseChancePercent(rawWatch.reset_chance_percent),
        observedAtMs,
        expiresAtMs,
        text: rawWatch.text,
        source: parseSource(rawWatch.source),
      };
    }
  }

  const rawReset = parsed.data.data.latest_reset;
  let latestReset: CodexResetAnnouncement | null = null;
  if (rawReset) {
    const announcedAtMs = parseTimestamp(rawReset.announced_at);
    if (announcedAtMs !== null) {
      latestReset = {
        announcedAtMs,
        text: rawReset.text,
        source: parseSource(rawReset.source),
      };
    }
  }

  const rawScheduled = parsed.data.data.scheduled_reset;
  let scheduledReset: CodexScheduledReset | null = null;
  if (rawScheduled) {
    const announcedAtMs = parseTimestamp(rawScheduled.announced_at);
    const scheduledForMs =
      rawScheduled.scheduled_for === null ? null : parseTimestamp(rawScheduled.scheduled_for);
    if (announcedAtMs !== null) {
      scheduledReset = {
        announcedAtMs,
        scheduledForMs,
        text: rawScheduled.text,
        source: parseSource(rawScheduled.source),
      };
    }
  }

  return { watch, latestReset, scheduledReset };
}

/**
 * Formats an absolute UTC instant as a semantic local time (e.g. "Tomorrow 2:00 PM" / "明天 14:00")
 * in the browser/OS time zone (or explicit `timeZone` for deterministic callers).
 */
export function formatCodexResetExpiry(
  epochMs: number,
  nowMs: number,
  locale?: string,
  timeZone?: string
): string {
  const intlLocale = toIntlLocale(locale);

  const calendarDay = (value: number): number => {
    const parts = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(new Date(value));
    const part = (type: 'year' | 'month' | 'day') =>
      Number(parts.find((item) => item.type === type)?.value);
    return Date.UTC(part('year'), part('month') - 1, part('day'));
  };

  const dayDelta = Math.round((calendarDay(epochMs) - calendarDay(nowMs)) / 86_400_000);
  const time = new Intl.DateTimeFormat(intlLocale, {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(epochMs));

  if (dayDelta >= -1 && dayDelta <= 1) {
    const day = new Intl.RelativeTimeFormat(intlLocale, { numeric: 'auto' }).format(
      dayDelta,
      'day'
    );
    return `${day.charAt(0).toLocaleUpperCase(intlLocale)}${day.slice(1)} ${time}`;
  }

  return new Intl.DateTimeFormat(intlLocale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(epochMs));
}

/**
 * Resolves the raw store state + clock into a single mutually exclusive view model.
 * Precedence: `scheduled_reset` > active `watch` > expired `watch` > `none`.
 * Maps `idle` to `loading` so opening a dialog never flashes "No reset forecast" for one frame.
 */
export function resolveCodexResetForecast(
  state: CodexResetForecastState,
  nowMs: number
): CodexResetForecastView {
  if (state.status === 'idle') return { phase: 'loading' };
  const data = state.data;
  if (data === null) {
    return state.status === 'error'
      ? { phase: 'unavailable', error: state.error }
      : { phase: 'loading' };
  }

  let content: CodexResetResolvedStatus;
  if (data.scheduledReset) {
    const scheduledForMs = data.scheduledReset.scheduledForMs;
    content = {
      kind: 'scheduled',
      reset: data.scheduledReset,
      awaitingExecution: scheduledForMs !== null && scheduledForMs <= nowMs,
    };
  } else if (data.watch && data.watch.expiresAtMs > nowMs) {
    content = { kind: 'watch', watch: data.watch };
  } else if (data.watch) {
    content = { kind: 'expired', latestReset: data.latestReset };
  } else {
    content = { kind: 'none', latestReset: data.latestReset };
  }

  return {
    phase: 'resolved',
    content,
    refreshing: state.status === 'loading',
    refreshError: state.status === 'error' ? state.error : null,
  };
}

/** Formats an active forecast or scheduled reset for compact surfaces (usage popover, Home tile). */
export function formatCodexResetCompactSummary(
  view: CodexResetForecastView,
  nowMs: number,
  t: TFunction,
  locale?: string
): CodexResetCompactSummary | null {
  if (view.phase !== 'resolved') return null;
  if (view.content.kind === 'scheduled') {
    const timeMs = view.content.reset.scheduledForMs;
    const when =
      timeMs === null
        ? t('codexReset.scheduleUnknown', 'Time not yet specified')
        : view.content.awaitingExecution
          ? t('codexReset.awaitingExecution', 'Awaiting confirmation of execution')
          : formatCodexResetExpiry(timeMs, nowMs, locale);
    return { kind: 'scheduled', chancePercent: null, when };
  }
  if (view.content.kind === 'watch') {
    return {
      kind: 'watch',
      chancePercent: view.content.watch.chancePercent,
      when: formatCodexResetExpiry(view.content.watch.expiresAtMs, nowMs, locale),
    };
  }
  return null;
}

/**
 * The forecast tracks OpenAI's own Codex subscription limits, so it is eligible only on a
 * built-in first-party Codex provider (reusing `@lody/shared`'s `isSubscriptionQuotaEligible`
 * so custom API keys, gateways, Magpie imports, and account env overrides stay excluded while
 * harmless tool env vars remain allowed). If `agentConfigId` is present before `config` resolves,
 * returns `false` until the provider's full identity is known.
 */
export function canShowCodexResetForecast({
  cliType,
  agentType,
  agentConfigId,
  config,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  config?: Partial<Omit<SubscriptionQuotaConfig, 'cliType' | 'agentType'>> | null;
}): boolean {
  if (cliType !== 'builtin' || agentType !== 'codex') return false;
  if (agentConfigId && !config) return false;
  return !config || isSubscriptionQuotaEligible({ ...config, cliType, agentType });
}

const fetchCodexResetStatus: CodexResetStatusFetcher = async ({ etag, signal }) => {
  const response = await fetch(CODEX_RESETS_STATUS_URL, {
    method: 'GET',
    credentials: 'omit',
    headers: {
      accept: 'application/json',
      ...(etag ? { 'if-none-match': etag } : {}),
    },
    signal,
  });

  const nextEtag = response.headers.get('etag') ?? etag;
  const maxAgeMs = parseCacheControlMaxAgeMs(response.headers.get('cache-control'));

  if (response.status === 304) {
    return { status: null, etag: nextEtag, maxAgeMs };
  }
  if (!response.ok) {
    throw new Error(`Codex reset status request failed with HTTP ${response.status}`);
  }
  const parsed = parseCodexResetStatusResponse(await response.json());
  if (!parsed) {
    throw new Error('Codex reset status response did not match the expected shape');
  }
  return { status: parsed, etag: nextEtag, maxAgeMs };
};

const IDLE_STATE: CodexResetForecastState = { status: 'idle' };

function getCachedData(state: CodexResetForecastState): CodexResetStatus | null {
  return state.status === 'idle' ? null : state.data;
}

export function createCodexResetForecastStore({
  fetchStatus = fetchCodexResetStatus,
  now = () => Date.now(),
  defaultTtlMs = MAX_TTL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}: {
  fetchStatus?: CodexResetStatusFetcher;
  now?: () => number;
  defaultTtlMs?: number;
  requestTimeoutMs?: number;
} = {}): CodexResetForecastStore {
  let state: CodexResetForecastState = IDLE_STATE;
  let loadedAtMs: number | null = null;
  let ttlMs = defaultTtlMs;
  let etag: string | null = null;
  let inFlight: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  const setState = (next: CodexResetForecastState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const load = (): Promise<void> => {
    if (inFlight) return inFlight;
    setState({ status: 'loading', data: getCachedData(state) });
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout =
      controller && requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(new Error('Codex reset status request timed out')), requestTimeoutMs)
        : null;
    const pending = fetchStatus({ etag, signal: controller?.signal })
      .then((result) => {
        const data = result.status ?? getCachedData(state);
        if (!data) {
          throw new Error('Codex reset status was revalidated without a cached forecast');
        }
        etag = result.etag;
        ttlMs = clamp(result.maxAgeMs ?? defaultTtlMs, [MIN_TTL_MS, MAX_TTL_MS]);
        loadedAtMs = now();
        setState({ status: 'ready', data });
      })
      .catch((error: unknown) => {
        setState({
          status: 'error',
          data: getCachedData(state),
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (timeout !== null) clearTimeout(timeout);
        inFlight = null;
      });
    inFlight = pending;
    return pending;
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    revalidate: () => {
      if (inFlight) return inFlight;
      if (state.status === 'ready' && loadedAtMs !== null) {
        const elapsed = now() - loadedAtMs;
        if (elapsed >= 0 && elapsed < ttlMs) return Promise.resolve();
      }
      return load();
    },
    refresh: () => load(),
  };
}

let sharedStore: CodexResetForecastStore | null = null;

export function getCodexResetForecastStore(): CodexResetForecastStore {
  sharedStore ??= createCodexResetForecastStore();
  return sharedStore;
}

/** Seam for Storybook/tests to replace (or clear with `null`) the process-wide store. */
export function setCodexResetForecastStoreForTests(store: CodexResetForecastStore | null): void {
  sharedStore = store;
}

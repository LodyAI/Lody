import { usageSharingRevision } from '@lody/shared/node/usage-sharing';
import {
  getServerNow,
  isAgentProviderTelemetryEvent,
  isPostHogProductEvent,
  isTelemetryCliType,
  normalizeTelemetryAgentType,
  shouldSampleEvent,
  type AnalyticsSamplingTier,
} from '@lody/shared';
import { resolvePlatformKind } from '@lody/shared/platform-kind';
import { randomUUID } from 'node:crypto';
import pkg from '@/pkg';

const DEFAULT_HOST = 'https://us.i.posthog.com';
const FLUSH_INTERVAL_MS = 30_000;
const MAX_BUFFER = 100;
const DEFAULT_FLUSH_TIMEOUT_MS = 2000;
const VALID_ACCOUNT_ID = /^[a-zA-Z0-9_-]{1,128}$/;

interface CliAnalyticsEvent {
  event: string;
  distinctId: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

interface CliAnalyticsState {
  apiKey: string;
  host: string;
  defaultDistinctId: string;
  accountUserId: string | null;
  revision: string | null;
  buffer: CliAnalyticsEvent[];
  timer: ReturnType<typeof setInterval> | null;
}

let state: CliAnalyticsState | null = null;
let configuredAccountUserId: string | null = null;

function normalizeAccountUserId(userId: string | null | undefined): string | null {
  return typeof userId === 'string' && VALID_ACCOUNT_ID.test(userId) ? userId : null;
}

function coarseOsName(platform: NodeJS.Platform): string | undefined {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return undefined;
}

function resolveApiKey(): string | undefined {
  if (resolvePlatformKind(process.env.LODY_PLATFORM) === 'local') return undefined;
  const key =
    process.env.LODY_POSTHOG_KEY ||
    process.env.POSTHOG_API_KEY ||
    process.env.VITE_PUBLIC_POSTHOG_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

function resolveHost(): string {
  const host = process.env.POSTHOG_HOST || process.env.VITE_PUBLIC_POSTHOG_HOST;
  return host && host.trim() ? host.trim().replace(/\/+$/, '') : DEFAULT_HOST;
}

/**
 * Bind an authenticated opaque account ID so CLI product events deduplicate
 * with Web, Desktop and Mobile in PostHog. Passing null clears identity on logout.
 */
export function setCliAnalyticsUserId(userId: string | null | undefined): void {
  const next = normalizeAccountUserId(userId);
  const changed = configuredAccountUserId !== next;
  configuredAccountUserId = next;
  if (!state) return;
  if (changed || state.accountUserId !== next) {
    state.buffer = [];
    state.accountUserId = next;
    state.defaultDistinctId = randomUUID();
  }
}

/**
 * Drop any buffered CLI analytics events immediately (e.g. when account-level
 * usage sharing flips to disabled).
 */
export function clearCliAnalyticsBuffer(): void {
  if (!state) return;
  state.buffer = [];
  state.revision = usageSharingRevision();
  state.defaultDistinctId = randomUUID();
}

/**
 * Initialize the CLI analytics poster. Safe to call multiple times: the first
 * successful init wins and later calls are no-ops. No-op (disabled) when no
 * PostHog key is present in the environment.
 */
export function initCliAnalytics(): void {
  try {
    if (state) return;
    const apiKey = resolveApiKey();
    if (!apiKey) return;

    const timer = setInterval(() => {
      void flushCliAnalytics();
    }, FLUSH_INTERVAL_MS);
    // Do not keep the event loop alive solely for the analytics flush timer.
    if (typeof timer.unref === 'function') timer.unref();

    state = {
      apiKey,
      host: resolveHost(),
      defaultDistinctId: randomUUID(),
      accountUserId: configuredAccountUserId,
      revision: usageSharingRevision(),
      buffer: [],
      timer,
    };
  } catch {
    // Never let analytics init break the CLI.
    state = null;
  }
}

export function isCliAnalyticsEnabled(): boolean {
  return state !== null && usageSharingRevision() !== null;
}

/**
 * Sample before buffering. Only registered event names and SDK attribution leave the process.
 */
export function captureCli(
  eventName: string,
  properties?: Record<string, unknown>,
  opts?: { tier?: AnalyticsSamplingTier; sampleRate?: number; distinctId?: string }
): void {
  try {
    if (!state || !isPostHogProductEvent(eventName)) return;
    const revision = usageSharingRevision();
    if (state.revision !== revision) {
      state.buffer = [];
      state.revision = revision;
      state.defaultDistinctId = randomUUID();
    }
    if (!revision) return;
    const tier = opts?.tier ?? 'B';
    if (!shouldSampleEvent(tier, opts?.sampleRate)) return;

    const serverNow = getServerNow();
    const osName = coarseOsName(process.platform);
    const props: Record<string, unknown> = {
      $lib: 'lody-cli',
      $lib_version: pkg.version,
      ...(osName ? { $os: osName } : {}),
      $process_person_profile: false,
      platform: 'cli',
      ...(state.accountUserId ? { user_id: state.accountUserId } : {}),
    };
    if (isAgentProviderTelemetryEvent(eventName) && properties) {
      if (isTelemetryCliType(properties.cli_type)) {
        props.cli_type = properties.cli_type;
      }
      const agentType = normalizeTelemetryAgentType(properties.agent_type);
      if (agentType !== undefined) {
        props.agent_type = agentType;
      }
    }

    state.buffer.push({
      event: eventName,
      distinctId: state.accountUserId ?? state.defaultDistinctId,
      properties: props,
      timestamp: new Date(serverNow).toISOString(),
    });

    if (state.buffer.length >= MAX_BUFFER) {
      void flushCliAnalytics();
    }
  } catch {
    // Never let analytics capture break the CLI.
  }
}

/**
 * Flush buffered events to PostHog's `/batch/` endpoint. Resolves once the POST
 * settles or the timeout elapses; never rejects. Events are dropped (not
 * re-buffered) on failure to keep one-shot exits bounded.
 */
export async function flushCliAnalytics(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
  if (!state || state.buffer.length === 0) return;
  const current = state;
  const batch = current.buffer;
  current.buffer = [];
  if (!current.revision || current.revision !== usageSharingRevision()) return;

  const payload = {
    api_key: current.apiKey,
    historical_migration: false,
    batch: batch.map((e) => ({
      event: e.event,
      distinct_id: e.distinctId,
      properties: e.properties,
      timestamp: e.timestamp,
    })),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(`${current.host}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
      keepalive: true,
    });
  } catch {
    // Drop the batch on failure: re-buffering risks unbounded growth and would
    // delay one-shot command exit. Analytics is best-effort.
  } finally {
    clearTimeout(timer);
  }
}

const platforms = new Set(['web', 'electron', 'mobile', 'cli'] as const);
const nativePlatforms = new Set(['ios', 'android'] as const);

export type TelemetryPlatform = 'web' | 'electron' | 'mobile' | 'cli';
export type TelemetryNativePlatform = 'ios' | 'android';
export type TelemetryPaywallKind =
  | 'free_session_limit'
  | 'free_turn_warning'
  | 'free_turn_limit'
  | 'checkout_pending';
export type TelemetryBillingEntrySource = 'paywall' | 'settings' | 'referral';

export function isTelemetryPlatform(value: unknown): value is TelemetryPlatform {
  return typeof value === 'string' && platforms.has(value as TelemetryPlatform);
}

export function isTelemetryNativePlatform(value: unknown): value is TelemetryNativePlatform {
  return typeof value === 'string' && nativePlatforms.has(value as TelemetryNativePlatform);
}

/** Property keys never uploaded on any event: credentials, URLs, paths, names and error text. */
export const POSTHOG_PROPERTY_DENYLIST: readonly string[] = [
  '$current_url',
  '$host',
  '$initial_current_url',
  '$initial_host',
  '$initial_pathname',
  '$initial_referrer',
  '$initial_referring_domain',
  '$pathname',
  '$prev_pageview_pathname',
  '$referrer',
  '$referring_domain',
  '$session_entry_pathname',
  '$session_entry_referrer',
  '$session_entry_referring_domain',
  '$session_entry_url',
  'access_token',
  'api_key',
  'auth_token',
  'authorization',
  'authorizationCode',
  'blockers',
  'branch',
  'branch_name',
  'branchName',
  'cookie',
  'email',
  'error',
  'error_message',
  'file_path',
  'full_name',
  'githubRepoFullName',
  'href',
  'message',
  'name',
  'password',
  'path',
  'repoFullName',
  'repo_full_name',
  'refresh_token',
  'secret',
  'sessionRepoFullName',
  'stack',
  'token',
  'url',
  'workspace_slug',
];

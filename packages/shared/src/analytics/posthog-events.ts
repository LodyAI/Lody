import { BUILTIN_AGENTS } from '../ai';

const eventNames = new Set([
  'app/launch',
  'app/active',
  'push/subscribed',
  'auth/login_viewed',
  'auth/oauth_started',
  'auth/oauth_start_failed',
  'auth/oauth_returned',
  'auth/email_sign_up_started',
  'auth/email_sign_up_succeeded',
  'auth/email_sign_up_failed',
  'onboarding/cli_ready',
  'chat_landing/viewed',
  'session/input_blocked',
  'session/start_success',
  'session/start_failed',
  'session/start_dispatch_failed',
  'session/chat',
  'session/message_submit_requested',
  'acp/agent_config_used',
  'billing/paywall_shown',
  'billing/paywall_upgrade_clicked',
  'billing/page_viewed',
  'billing/checkout_started',
  'billing/checkout_failed',
  'billing/checkout_returned',
  'app/boot_failed',
  'mobile/boot_failed',
  'workspace/boot_wait_stuck',
  'workspace/sync_stuck',
]);

const agentProviderEvents = new Set([
  'acp/agent_config_used',
  'session/chat',
  'session/message_submit_requested',
  'session/start_success',
  'session/start_failed',
  'session/start_dispatch_failed',
]);

const platforms = new Set(['web', 'electron', 'mobile', 'cli'] as const);
const nativePlatforms = new Set(['ios', 'android'] as const);
const cliTypes = new Set(['builtin', 'registry', 'custom'] as const);
const oauthProviders = new Set(['github', 'google', 'apple', 'discord'] as const);
const projectKinds = new Set(['github', 'local', 'project_group', 'none'] as const);
const paywallWallKinds = new Set([
  'free_session_limit',
  'free_turn_warning',
  'free_turn_limit',
  'checkout_pending',
] as const);
const billingEntrySources = new Set(['paywall', 'settings', 'referral'] as const);
const checkoutSources = new Set(['upgrade', 'promotion_code'] as const);
const billingIntervals = new Set(['month', 'year'] as const);
const billingTiers = new Set(['free', 'plus'] as const);
const checkoutReturnStatuses = new Set(['success', 'canceled'] as const);
const inputBlockReasons = new Set([
  'image_upload_in_progress',
  'empty_input',
  'missing_agent_config',
  'missing_machine',
  'missing_context',
  'local_project_git_state_failed',
  'missing_branch',
  'missing_project',
  'mcp_defaults_not_ready',
  'session_archived',
  'external_history_syncing',
  'workspace_payment_required',
  'free_session_turn_limit_reached',
] as const);
const inputBlockEntrypoints = new Set(['chat_landing', 'session_chat'] as const);
const sessionStartFailureReasons = new Set([
  'machine_offline',
  'missing_project',
  'missing_agent_config',
  'missing_prompt',
  'dispatch_timeout',
  'history_create_failed',
  'session_create_failed',
  'create_rejected',
  'upload_blocking',
  'unknown',
] as const);
const workspaceSyncBlockers = new Set([
  'organizations_loading',
  'workspace_not_in_organizations',
  'workspace_id_mismatch',
  'runtime_missing',
  'runtime_other_workspace',
  'runtime_init_failed',
  'doc_meta_scan_pending',
  'doc_meta_scan_failed',
] as const);
const billingErrorReasonCodes = new Set([
  'checkout_open_failed',
  'workspace_admin_required',
  'billing_timeline_in_progress',
  'billing_enterprise_managed',
  'billing_founder_workspace',
  'workspace_deletion_in_progress',
  'account_deletion_in_progress',
  'promo_campaign_unavailable',
  'referral_invalid',
] as const);
const builtinAgentTypes = new Set<string>(BUILTIN_AGENTS.map((agent) => agent.agentType));

export type TelemetryPlatform = 'web' | 'electron' | 'mobile' | 'cli';
export type TelemetryNativePlatform = 'ios' | 'android';
export type TelemetryCliType = 'builtin' | 'registry' | 'custom';
export type TelemetryPaywallKind =
  | 'free_session_limit'
  | 'free_turn_warning'
  | 'free_turn_limit'
  | 'checkout_pending';
export type TelemetryBillingEntrySource = 'paywall' | 'settings' | 'referral';

export function isPostHogProductEvent(name: string): boolean {
  return eventNames.has(name);
}

export function isAgentProviderTelemetryEvent(name: string): boolean {
  return agentProviderEvents.has(name);
}

export function isTelemetryPlatform(value: unknown): value is TelemetryPlatform {
  return typeof value === 'string' && platforms.has(value as TelemetryPlatform);
}

export function isTelemetryNativePlatform(value: unknown): value is TelemetryNativePlatform {
  return typeof value === 'string' && nativePlatforms.has(value as TelemetryNativePlatform);
}

export function isTelemetryCliType(value: unknown): value is TelemetryCliType {
  return typeof value === 'string' && cliTypes.has(value as TelemetryCliType);
}

export function normalizeTelemetryAgentType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  return builtinAgentTypes.has(trimmed) ? trimmed : 'other';
}

function copyEnum(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<string>
): void {
  const value = source[key];
  if (typeof value === 'string' && allowed.has(value)) {
    target[key] = value;
  }
}

function copyBoolean(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string
): void {
  const value = source[key];
  if (typeof value === 'boolean') {
    target[key] = value;
  }
}

export function projectProductTelemetryProperties(
  eventName: string,
  source: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!source) return {};
  const out: Record<string, unknown> = {};

  if (isAgentProviderTelemetryEvent(eventName)) {
    if (isTelemetryCliType(source.cli_type)) {
      out.cli_type = source.cli_type;
    }
    const agentType = normalizeTelemetryAgentType(source.agent_type);
    if (agentType !== undefined) {
      out.agent_type = agentType;
    }
  }

  switch (eventName) {
    case 'auth/oauth_started':
    case 'auth/oauth_start_failed':
      copyEnum(out, source, 'provider', oauthProviders);
      break;
    case 'auth/oauth_returned':
      copyEnum(out, source, 'provider', oauthProviders);
      copyBoolean(out, source, 'is_new_user');
      if (source.outcome === 'success' || source.outcome === 'failed') {
        out.outcome = source.outcome;
      }
      break;
    case 'session/chat':
      copyBoolean(out, source, 'is_first_message');
      copyEnum(out, source, 'project_kind', projectKinds);
      break;
    case 'session/start_success':
      copyEnum(out, source, 'project_kind', projectKinds);
      if (typeof source.is_first_session === 'boolean') {
        out.is_first_session = source.is_first_session;
      } else if (
        typeof source.session_number === 'number' &&
        Number.isFinite(source.session_number)
      ) {
        out.is_first_session = source.session_number === 1;
      }
      break;
    case 'session/start_failed':
      copyEnum(out, source, 'project_kind', projectKinds);
      copyEnum(out, source, 'failure_reason', sessionStartFailureReasons);
      break;
    case 'session/input_blocked':
      copyEnum(out, source, 'reason', inputBlockReasons);
      copyEnum(out, source, 'entrypoint', inputBlockEntrypoints);
      break;
    case 'billing/paywall_shown':
      copyEnum(out, source, 'wall_kind', paywallWallKinds);
      copyBoolean(out, source, 'upgrade_cta_visible');
      break;
    case 'billing/paywall_upgrade_clicked':
      copyEnum(out, source, 'wall_kind', paywallWallKinds);
      break;
    case 'billing/page_viewed':
      copyBoolean(out, source, 'can_manage_billing');
      copyEnum(out, source, 'current_tier', billingTiers);
      copyEnum(out, source, 'entry_source', billingEntrySources);
      break;
    case 'billing/checkout_started':
      copyEnum(out, source, 'billing_interval', billingIntervals);
      copyEnum(out, source, 'source', checkoutSources);
      break;
    case 'billing/checkout_failed':
      copyEnum(out, source, 'billing_interval', billingIntervals);
      copyEnum(out, source, 'source', checkoutSources);
      if (typeof source.reason_code === 'string') {
        out.reason_code = billingErrorReasonCodes.has(source.reason_code as never)
          ? source.reason_code
          : 'other';
      }
      break;
    case 'billing/checkout_returned':
      copyEnum(out, source, 'return_status', checkoutReturnStatuses);
      break;
    case 'workspace/boot_wait_stuck':
      copyEnum(out, source, 'blocker', workspaceSyncBlockers);
      copyBoolean(out, source, 'failed');
      break;
    case 'workspace/sync_stuck':
      copyEnum(out, source, 'blocker', workspaceSyncBlockers);
      break;
    default:
      break;
  }

  return out;
}

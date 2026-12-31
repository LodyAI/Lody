/**
 * Pure, dependency-free Desktop Next adapter for read-only K6 `nextCloud`
 * account endpoints (`accountProfile`, `accountEntitlement`, `accountUsage`).
 * Never exposes credentials, cookies, unmasked emails, other members' usage,
 * or payment/write actions.
 */

export const CLOUD_ACCOUNT_MAX_NAME_BYTES = 128
export const CLOUD_ACCOUNT_MAX_EMAIL_BYTES = 128
export const CLOUD_ACCOUNT_MAX_MODEL_ID_BYTES = 128
export const CLOUD_ACCOUNT_MAX_MODELS = 32

export type CloudUsageRange = 'day' | 'week' | 'month' | 'total'
export type CloudPlanTier = 'free' | 'plus' | 'enterprise'
export type CloudEntitlementSource = 'free' | 'stripe' | 'stripe_gift' | 'enterprise'

export type CloudAccountRequest =
  | { op: 'accountProfile' }
  | { op: 'accountEntitlement'; workspaceId: string }
  | { op: 'accountUsage'; workspaceId: string; range: CloudUsageRange }

export type CloudAccountCall = (data: unknown) => Promise<unknown>

export type CloudAccountProfile = {
  op: 'accountProfile'
  name?: string
  email?: string
  emailVerified: boolean
}

export type CloudAccountEntitlement = {
  op: 'accountEntitlement'
  workspaceId: string
  planTier: CloudPlanTier
  effectivePlanTier: CloudPlanTier
  entitlementSource: CloudEntitlementSource
  checkoutPending: boolean
  promotionalEntitlementEndsAt: number | null
}

export type CloudModelUsage = {
  modelId: string
  tokens: number
  costUsd: number
}

export type CloudUsageBucket = {
  tokens: number
  costUsd: number
  models: CloudModelUsage[]
}

export type CloudAccountUsage = {
  op: 'accountUsage'
  workspaceId: string
  range: CloudUsageRange
  totals: CloudUsageBucket
  mine?: CloudUsageBucket
}

export type CloudAccountErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'stale'
  | 'closed'
  | 'unknown'

const USAGE_RANGES = new Set<CloudUsageRange>(['day', 'week', 'month', 'total'])
const PLAN_TIERS = new Set<CloudPlanTier>(['free', 'plus', 'enterprise'])
const ENTITLEMENT_SOURCES = new Set<CloudEntitlementSource>([
  'free',
  'stripe',
  'stripe_gift',
  'enterprise'
])
const ERROR_CODES = new Set<CloudAccountErrorCode>([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'stale',
  'closed'
])

const utf8Encoder = new TextEncoder()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCloudWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
    value !== 'local' &&
    !value.startsWith('lw_')
  )
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function sanitizeLine(raw: unknown, maxBytes: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  if (!collapsed) return undefined
  let out = ''
  let bytes = 0
  for (const ch of collapsed) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  const trimmed = out.trimEnd()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Accepts only already-masked email addresses matching `x***@domain.tld`. */
function sanitizeMaskedEmail(raw: unknown): string | undefined {
  const value = sanitizeLine(raw, CLOUD_ACCOUNT_MAX_EMAIL_BYTES)
  if (!value) return undefined
  const at = value.indexOf('@')
  if (at <= 0 || value.indexOf('@', at + 1) !== -1) return undefined
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  if (
    [...local].length !== 4 ||
    !local.endsWith('***') ||
    /\s/.test(value) ||
    !domain.includes('.')
  )
    return undefined
  return value
}

export function buildAccountProfileRequest(): Extract<
  CloudAccountRequest,
  { op: 'accountProfile' }
> {
  return { op: 'accountProfile' }
}

export function buildAccountEntitlementRequest(
  workspaceId: string
): Extract<CloudAccountRequest, { op: 'accountEntitlement' }> {
  if (!isCloudWorkspaceId(workspaceId)) {
    throw new Error('invalidRequest')
  }
  return { op: 'accountEntitlement', workspaceId }
}

export function buildAccountUsageRequest(
  workspaceId: string,
  range: CloudUsageRange = 'month'
): Extract<CloudAccountRequest, { op: 'accountUsage' }> {
  if (!isCloudWorkspaceId(workspaceId) || !USAGE_RANGES.has(range)) {
    throw new Error('invalidRequest')
  }
  return { op: 'accountUsage', workspaceId, range }
}

export function parseAccountProfile(raw: unknown): CloudAccountProfile | null {
  if (!isRecord(raw) || raw.op !== 'accountProfile') return null
  if (typeof raw.emailVerified !== 'boolean') return null
  const name = sanitizeLine(raw.name, CLOUD_ACCOUNT_MAX_NAME_BYTES)
  const email = sanitizeMaskedEmail(raw.email)
  return {
    op: 'accountProfile',
    ...(name && !name.includes('@') && !name.includes('://') ? { name } : {}),
    ...(email !== undefined ? { email } : {}),
    emailVerified: raw.emailVerified
  }
}

export function parseAccountEntitlement(
  raw: unknown,
  expectedWorkspaceId: string
): CloudAccountEntitlement | null {
  if (!isRecord(raw) || raw.op !== 'accountEntitlement') return null
  if (!isCloudWorkspaceId(expectedWorkspaceId) || raw.workspaceId !== expectedWorkspaceId) {
    return null
  }
  if (typeof raw.planTier !== 'string' || !PLAN_TIERS.has(raw.planTier as CloudPlanTier)) {
    return null
  }
  if (
    typeof raw.effectivePlanTier !== 'string' ||
    !PLAN_TIERS.has(raw.effectivePlanTier as CloudPlanTier)
  ) {
    return null
  }
  if (
    typeof raw.entitlementSource !== 'string' ||
    !ENTITLEMENT_SOURCES.has(raw.entitlementSource as CloudEntitlementSource)
  ) {
    return null
  }
  if (typeof raw.checkoutPending !== 'boolean') return null
  const promo = raw.promotionalEntitlementEndsAt
  if (promo !== null && !isNonNegativeInt(promo)) return null
  return {
    op: 'accountEntitlement',
    workspaceId: raw.workspaceId,
    planTier: raw.planTier as CloudPlanTier,
    effectivePlanTier: raw.effectivePlanTier as CloudPlanTier,
    entitlementSource: raw.entitlementSource as CloudEntitlementSource,
    checkoutPending: raw.checkoutPending,
    promotionalEntitlementEndsAt: promo
  }
}

function parseUsageBucket(raw: unknown): CloudUsageBucket | null {
  if (!isRecord(raw)) return null
  if (!isNonNegativeInt(raw.tokens) || !isFiniteNonNegative(raw.costUsd)) return null
  if (!Array.isArray(raw.models)) return null
  const models: CloudModelUsage[] = []
  for (const entry of raw.models) {
    if (models.length >= CLOUD_ACCOUNT_MAX_MODELS) break
    if (!isRecord(entry)) continue
    const modelId = sanitizeLine(entry.modelId, CLOUD_ACCOUNT_MAX_MODEL_ID_BYTES)
    if (!modelId || !isNonNegativeInt(entry.tokens) || !isFiniteNonNegative(entry.costUsd)) {
      continue
    }
    models.push({ modelId, tokens: entry.tokens, costUsd: entry.costUsd })
  }
  return { tokens: raw.tokens, costUsd: raw.costUsd, models }
}

export function parseAccountUsage(
  raw: unknown,
  expectedWorkspaceId: string,
  expectedRange: CloudUsageRange
): CloudAccountUsage | null {
  if (!isRecord(raw) || raw.op !== 'accountUsage') return null
  if (!isCloudWorkspaceId(expectedWorkspaceId) || raw.workspaceId !== expectedWorkspaceId) {
    return null
  }
  if (raw.range !== expectedRange || !USAGE_RANGES.has(expectedRange)) return null
  const totals = parseUsageBucket(raw.totals)
  if (!totals) return null
  let mine: CloudUsageBucket | undefined
  if (raw.mine !== undefined && raw.mine !== null) {
    const parsedMine = parseUsageBucket(raw.mine)
    if (!parsedMine) return null
    mine = parsedMine
  }
  return {
    op: 'accountUsage',
    workspaceId: raw.workspaceId,
    range: expectedRange,
    totals,
    ...(mine !== undefined ? { mine } : {})
  }
}

export function classifyAccountError(error: unknown): CloudAccountErrorCode {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error.trim() : ''
  if (ERROR_CODES.has(message as CloudAccountErrorCode)) {
    return message as CloudAccountErrorCode
  }
  return 'unknown'
}

export function isAccountRevocationError(
  code: CloudAccountErrorCode
): code is 'unauthorized' | 'stale' | 'closed' {
  return code === 'unauthorized' || code === 'stale' || code === 'closed'
}

export async function fetchAccountProfile(call: CloudAccountCall): Promise<CloudAccountProfile> {
  const raw = await call(buildAccountProfileRequest())
  const parsed = parseAccountProfile(raw)
  if (!parsed) throw new Error('unconfirmed')
  return parsed
}

export async function fetchAccountEntitlement(
  call: CloudAccountCall,
  workspaceId: string
): Promise<CloudAccountEntitlement> {
  const raw = await call(buildAccountEntitlementRequest(workspaceId))
  const parsed = parseAccountEntitlement(raw, workspaceId)
  if (!parsed) throw new Error('unconfirmed')
  return parsed
}

export async function fetchAccountUsage(
  call: CloudAccountCall,
  workspaceId: string,
  range: CloudUsageRange = 'month'
): Promise<CloudAccountUsage> {
  const raw = await call(buildAccountUsageRequest(workspaceId, range))
  const parsed = parseAccountUsage(raw, workspaceId, range)
  if (!parsed) throw new Error('unconfirmed')
  return parsed
}

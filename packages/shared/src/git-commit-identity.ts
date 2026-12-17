import { z } from 'zod';
import { isMissingEmail } from './auth';

export const DEFAULT_AI_GIT_AUTHOR_NAME = 'LodyAI';
export const DEFAULT_AI_GIT_AUTHOR_EMAIL = 'agent@lody.ai';

export const GIT_COMMIT_IDENTITY_MODES = ['auto', 'account', 'github_noreply', 'custom'] as const;
export type GitCommitIdentityMode = (typeof GIT_COMMIT_IDENTITY_MODES)[number];

export type GitCommitIdentityModeWire = 'd' | 'a' | 'gh' | 'c';

export const MAX_GIT_IDENTITY_FIELD_LENGTH = 256;

const SYNTHETIC_LOCAL_EMAIL = 'local@lody.local';
const FORBIDDEN_GIT_IDENTITY_CHARS = /[\r\n\0<>]/;
const BASIC_EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/;

export type MemberGitIdentityPreference = {
  mode: GitCommitIdentityMode;
  overrideMyMachine: boolean;
  customName?: string;
  customEmail?: string;
  updatedAt: number;
};

/** Compact Flock wire format (`['gitId', userId]`) to minimize CRDT storage overhead. */
export type MemberGitIdentityFlockRowValue = {
  m: GitCommitIdentityModeWire;
  o?: true;
  n?: string;
  e?: string;
  u: number;
};

export const DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE: Readonly<MemberGitIdentityPreference> = {
  mode: 'auto',
  overrideMyMachine: false,
  updatedAt: 0,
};

export type GitIdentityAccountProfile = {
  name?: string | null;
  email?: string | null;
  githubLogin?: string | null;
  githubAccountId?: string | null;
};

const MODE_TO_WIRE: Record<GitCommitIdentityMode, GitCommitIdentityModeWire> = {
  auto: 'd',
  account: 'a',
  github_noreply: 'gh',
  custom: 'c',
};

const WIRE_TO_MODE: Record<string, GitCommitIdentityMode> = {
  d: 'auto',
  auto: 'auto',
  a: 'account',
  account: 'account',
  gh: 'github_noreply',
  github_noreply: 'github_noreply',
  c: 'custom',
  custom: 'custom',
};

const trimNonEmpty = (value?: string | null): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const isUsableCommitEmail = (email?: string | null): email is string => {
  const trimmed = trimNonEmpty(email);
  if (!trimmed) return false;
  if (trimmed.length > MAX_GIT_IDENTITY_FIELD_LENGTH) return false;
  if (FORBIDDEN_GIT_IDENTITY_CHARS.test(trimmed)) return false;
  if (isMissingEmail(trimmed)) return false;
  if (trimmed.toLowerCase() === SYNTHETIC_LOCAL_EMAIL) return false;
  return BASIC_EMAIL_PATTERN.test(trimmed);
};

export const normalizeGitIdentityName = (value?: string | null): string | undefined => {
  const trimmed = trimNonEmpty(value);
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_GIT_IDENTITY_FIELD_LENGTH) return undefined;
  if (FORBIDDEN_GIT_IDENTITY_CHARS.test(trimmed)) return undefined;
  if (isMissingEmail(trimmed)) return undefined;
  return trimmed;
};

export const normalizeGitIdentityEmail = (value?: string | null): string | undefined => {
  const trimmed = trimNonEmpty(value);
  return isUsableCommitEmail(trimmed) ? trimmed : undefined;
};

/**
 * Build the canonical GitHub no-reply commit email for an account.
 *
 * GitHub attributes commits authored with `<id>+<login>@users.noreply.github.com`
 * to that account. Both parts are required: the id-only form is not an attribution
 * address.
 */
export const buildGitHubNoreplyEmail = (
  githubAccountId?: string | null,
  githubLogin?: string | null
): string | undefined => {
  const accountId = trimNonEmpty(githubAccountId);
  const login = trimNonEmpty(githubLogin);
  if (!accountId || !login || !/^\d+$/.test(accountId)) {
    return undefined;
  }
  if (FORBIDDEN_GIT_IDENTITY_CHARS.test(login) || /\s/.test(login)) {
    return undefined;
  }
  return `${accountId}+${login}@users.noreply.github.com`;
};

export const MemberGitIdentityPreferenceInputSchema = z
  .object({
    mode: z.enum(GIT_COMMIT_IDENTITY_MODES),
    overrideMyMachine: z.boolean().default(false),
    customName: z.string().optional(),
    customEmail: z.string().optional(),
    updatedAt: z.number().int().nonnegative().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode === 'custom') {
      if (!normalizeGitIdentityName(value.customName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customName'],
          message: 'A valid Git name is required for custom identity mode.',
        });
      }
      if (!normalizeGitIdentityEmail(value.customEmail)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customEmail'],
          message: 'A valid Git email is required for custom identity mode.',
        });
      }
    }
  });

/**
 * Normalize either a compact Flock wire row (`{ m, o?, n?, e?, u }`) or a
 * domain preference object. Invalid or incomplete custom rows return `undefined`.
 */
export const normalizeMemberGitIdentityPreference = (
  raw: unknown
): MemberGitIdentityPreference | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const rawMode = typeof record.m === 'string' ? record.m : record.mode;
  const mode = typeof rawMode === 'string' ? WIRE_TO_MODE[rawMode] : undefined;
  if (!mode) return undefined;

  const rawOverride = record.o !== undefined ? record.o : record.overrideMyMachine;
  if (rawOverride !== undefined && typeof rawOverride !== 'boolean') {
    return undefined;
  }
  const overrideMyMachine = rawOverride === true;

  const rawUpdatedAt = record.u !== undefined ? record.u : record.updatedAt;
  const updatedAt =
    typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) && rawUpdatedAt >= 0
      ? Math.trunc(rawUpdatedAt)
      : 0;

  if (mode === 'custom') {
    const rawName = record.n !== undefined ? record.n : record.customName;
    const rawEmail = record.e !== undefined ? record.e : record.customEmail;
    const customName = normalizeGitIdentityName(typeof rawName === 'string' ? rawName : undefined);
    const customEmail = normalizeGitIdentityEmail(
      typeof rawEmail === 'string' ? rawEmail : undefined
    );
    if (!customName || !customEmail) return undefined;
    return {
      mode,
      overrideMyMachine,
      customName,
      customEmail,
      updatedAt,
    };
  }

  return {
    mode,
    overrideMyMachine,
    updatedAt,
  };
};

export const serializeMemberGitIdentityRow = (
  preference: MemberGitIdentityPreference
): MemberGitIdentityFlockRowValue => {
  const row: MemberGitIdentityFlockRowValue = {
    m: MODE_TO_WIRE[preference.mode],
    u: preference.updatedAt,
  };
  if (preference.overrideMyMachine) {
    row.o = true;
  }
  if (preference.mode === 'custom' && preference.customName && preference.customEmail) {
    row.n = preference.customName;
    row.e = preference.customEmail;
  }
  return row;
};

export type ResolvedLodyGitIdentityKind = 'account' | 'github_noreply' | 'custom';

/**
 * Resolve the concrete `{ name, email }` represented by a Lody identity preference and
 * account profile:
 * - `auto` (default): GitHub noreply first, then Lody account email.
 * - `github_noreply`: strictly GitHub noreply (never leaks real account email).
 * - `account`: Lody account email (falling back to GitHub noreply only if account email is missing).
 * - `custom`: user-configured name and email.
 */
export const resolveConfiguredLodyGitIdentity = (
  preference: Pick<MemberGitIdentityPreference, 'mode' | 'customName' | 'customEmail'>,
  profile?: GitIdentityAccountProfile | null
): { name: string; email: string; kind: ResolvedLodyGitIdentityKind } | undefined => {
  if (preference.mode === 'custom') {
    const name = normalizeGitIdentityName(preference.customName);
    const email = normalizeGitIdentityEmail(preference.customEmail);
    if (!name || !email) return undefined;
    return { name, email, kind: 'custom' };
  }

  const noreplyEmail = buildGitHubNoreplyEmail(profile?.githubAccountId, profile?.githubLogin);
  const accountEmail = normalizeGitIdentityEmail(profile?.email);
  const pickName = (email: string) =>
    normalizeGitIdentityName(profile?.name) ??
    normalizeGitIdentityName(profile?.githubLogin) ??
    email;

  if (preference.mode === 'github_noreply') {
    if (!noreplyEmail) return undefined;
    return { name: pickName(noreplyEmail), email: noreplyEmail, kind: 'github_noreply' };
  }

  if (preference.mode === 'auto') {
    if (noreplyEmail) {
      return { name: pickName(noreplyEmail), email: noreplyEmail, kind: 'github_noreply' };
    }
    if (accountEmail) {
      return { name: pickName(accountEmail), email: accountEmail, kind: 'account' };
    }
    return undefined;
  }

  if (accountEmail) {
    return { name: pickName(accountEmail), email: accountEmail, kind: 'account' };
  }

  if (noreplyEmail) {
    return { name: pickName(noreplyEmail), email: noreplyEmail, kind: 'github_noreply' };
  }

  return undefined;
};

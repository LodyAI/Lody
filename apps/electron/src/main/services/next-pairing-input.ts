import {
  READ_ONLY_ABANDON_POLICY,
  runCommandTextLegacy,
  type CommandText
} from '@lody/shared/node/process'

const MAX_PAIRING_STRING_BYTES = 512
const MAX_PROMPT_TIMEOUT_MS = 5 * 60 * 1000
const MAX_OUTPUT_BYTES = 2048

const MACOS_OSASCRIPT_PATH = '/usr/bin/osascript'
const LINUX_ZENITY_PATH = '/usr/bin/zenity'

// Static native dialog scripts/arguments. Never interpolate workspace names,
// attempt IDs, connection IDs, or any caller-supplied value into command text.
const MACOS_HIDDEN_PROMPT_SCRIPT =
  'text returned of (display dialog "Enter the pairing code from your other device." default answer "" with title "Lody — Device pairing" buttons {"Cancel", "Continue"} default button "Continue" cancel button "Cancel" with hidden answer)'

const LINUX_HIDDEN_PROMPT_ARGS = [
  '--entry',
  '--hide-text',
  '--title=Lody — Device pairing',
  '--text=Enter the pairing code from your other device.'
] as const

const MACOS_ENV_KEYS = ['HOME', 'TMPDIR'] as const
const LINUX_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
  'HOME'
] as const

const UNSAFE_PAIRING_CHAR_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u

const textEncoder = new TextEncoder()

/**
 * Structurally matches `NextPersonalPairingScanContext` without importing the
 * caller module, keeping this helper independent and trivially wireable.
 */
export interface PairingInputContext {
  readonly connectionId: string
  readonly attemptId: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly expiresAt: number
  readonly owner: { isDestroyed(): boolean }
  readonly signal: AbortSignal
}

export interface NativePairingPromptPlan {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

export type PairingPromptRunner = (
  plan: NativePairingPromptPlan,
  limits: {
    readonly timeoutMs: number
    readonly maxOutputBytes: number
    readonly signal: AbortSignal
  }
) => Promise<CommandText>

export interface NextPairingInputOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly run?: PairingPromptRunner
}

function buildMinimalEnv(
  source: NodeJS.ProcessEnv,
  allowedKeys: readonly string[]
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
  for (const key of allowedKeys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value)) {
      out[key] = value
    }
  }
  return out
}

/**
 * Resolves the fixed, injection-free native password-input invocation for the
 * host platform, or `null` when no safe built-in system prompt exists.
 *
 * Windows has no shell/script-free masked prompt binary; invoking PowerShell or
 * WScript would violate the static non-script host boundary. A native Win32
 * `CredUIPromptForWindowsCredentialsW` helper is required for Windows support.
 */
export function resolvePairingPromptPlan(
  platform: NodeJS.Platform,
  sourceEnv: NodeJS.ProcessEnv
): NativePairingPromptPlan | null {
  if (platform === 'darwin') {
    return {
      command: MACOS_OSASCRIPT_PATH,
      args: ['-e', MACOS_HIDDEN_PROMPT_SCRIPT],
      env: buildMinimalEnv(sourceEnv, MACOS_ENV_KEYS)
    }
  }
  if (platform === 'linux') {
    return {
      command: LINUX_ZENITY_PATH,
      args: LINUX_HIDDEN_PROMPT_ARGS,
      env: buildMinimalEnv(sourceEnv, LINUX_ENV_KEYS)
    }
  }
  return null
}

function parsePairingSecret(stdout: string): string | null {
  // Strip only the single trailing line terminator emitted by native prompt tools.
  const withoutEol = stdout.endsWith('\r\n')
    ? stdout.slice(0, -2)
    : stdout.endsWith('\n')
      ? stdout.slice(0, -1)
      : stdout
  if (withoutEol.length === 0 || withoutEol !== withoutEol.trim()) return null
  if (textEncoder.encode(withoutEol).byteLength > MAX_PAIRING_STRING_BYTES) return null
  if (UNSAFE_PAIRING_CHAR_RE.test(withoutEol)) return null
  return withoutEol
}

function isContextValid(context: PairingInputContext, now: () => number): boolean {
  if (!context || !context.signal || context.signal.aborted) return false
  if (context.owner?.isDestroyed?.()) return false
  return Number.isSafeInteger(context.expiresAt) && now() < context.expiresAt
}

const defaultRunPrompt: PairingPromptRunner = (plan, limits) =>
  runCommandTextLegacy(
    {
      command: plan.command,
      args: plan.args,
      env: plan.env,
      timeout: limits.timeoutMs,
      maxOutputBytes: limits.maxOutputBytes,
      abandonPolicy: READ_ONLY_ABANDON_POLICY,
      check: 'none'
    },
    { signal: limits.signal }
  )

/**
 * Creates a trusted main-process `scanPairingString` handler backed only by
 * fixed native OS hidden-answer prompts via `@lody/shared/node/process`.
 *
 * Any cancellation, expiry, closed window, timeout, oversized output, missing
 * native prompt binary, or malformed input resolves to `null` (cancel) without
 * logging, throwing, or returning secret material.
 */
export function createNextPairingInput(
  options: NextPairingInputOptions = {}
): (context: PairingInputContext) => Promise<string | null> {
  const platform = options.platform ?? process.platform
  const sourceEnv = options.env ?? process.env
  const now = options.now ?? (() => Date.now())
  const run = options.run ?? defaultRunPrompt

  return async (context: PairingInputContext): Promise<string | null> => {
    if (!isContextValid(context, now)) return null
    const plan = resolvePairingPromptPlan(platform, sourceEnv)
    if (!plan) return null

    const remainingMs = context.expiresAt - now()
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null
    const timeoutMs = Math.min(remainingMs, MAX_PROMPT_TIMEOUT_MS)

    let onAbort: (() => void) | undefined
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => resolve(null)
      context.signal.addEventListener('abort', onAbort, { once: true })
    })
    let output: CommandText | null
    try {
      const work = run(plan, {
        timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        signal: context.signal
      })
      void work.catch(() => undefined)
      output = await Promise.race([work, cancelled])
    } catch {
      return null
    } finally {
      if (onAbort) context.signal.removeEventListener('abort', onAbort)
    }

    if (!output || !isContextValid(context, now)) return null
    if (output.code !== 0 || output.signal !== null) return null
    return parsePairingSecret(output.stdout)
  }
}

/**
 * Default trusted main-process handler for `NextPersonalPairingOptions.scanPairingString`.
 */
export const defaultNextPairingInput = createNextPairingInput()

export { MAX_OUTPUT_BYTES, MAX_PAIRING_STRING_BYTES, MAX_PROMPT_TIMEOUT_MS }

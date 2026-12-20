export type InitialDesktopPath = `/${string}`

const INTERNAL_ORIGIN = 'http://lody.local'

export function resolveInitialDesktopPath(input: {
  isPackaged: boolean
  onboardingCompleted: boolean
  forceOnboarding: boolean
  initialPath?: string
}): InitialDesktopPath {
  if (input.forceOnboarding) return '/onboarding'
  if (!input.isPackaged) {
    const customPath = input.initialPath?.trim()
    if (
      customPath &&
      customPath.startsWith('/') &&
      !customPath.startsWith('//') &&
      !customPath.includes('\\')
    ) {
      try {
        const parsed = new URL(customPath, INTERNAL_ORIGIN)
        if (parsed.origin === INTERNAL_ORIGIN) {
          return customPath as InitialDesktopPath
        }
      } catch {
        // Fall back to '/' for malformed paths
      }
    }
    return '/'
  }
  return input.onboardingCompleted ? '/' : '/onboarding'
}

export type InitialDesktopPath = `/${string}`

export function resolveInitialDesktopPath(input: {
  isPackaged: boolean
  onboardingCompleted: boolean
  forceOnboarding: boolean
  initialPath?: string
}): InitialDesktopPath {
  if (input.forceOnboarding) return '/onboarding'
  if (!input.isPackaged) {
    const customPath = input.initialPath?.trim()
    if (customPath && customPath.startsWith('/') && !customPath.startsWith('//')) {
      return customPath as InitialDesktopPath
    }
    return '/'
  }
  return input.onboardingCompleted ? '/' : '/onboarding'
}

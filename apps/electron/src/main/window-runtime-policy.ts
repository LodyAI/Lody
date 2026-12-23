export type MainWindowRuntimePolicyInput = {
  isPackaged: boolean
  e2eFlag?: string
  showE2EWindowFlag?: string
}

export type MainWindowRuntimePolicy = {
  backgroundThrottling: boolean
  showWhenReady: boolean
  suppressAppActivation: boolean
}

export function resolveMainWindowRuntimePolicy(
  input: MainWindowRuntimePolicyInput
): MainWindowRuntimePolicy {
  const isUnpackagedE2E = !input.isPackaged && input.e2eFlag === '1'
  const showWhenReady = !isUnpackagedE2E || input.showE2EWindowFlag === '1'

  return {
    backgroundThrottling: !isUnpackagedE2E,
    showWhenReady,
    suppressAppActivation: !showWhenReady
  }
}

export function resolveProcessMainWindowRuntimePolicy(
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env
): MainWindowRuntimePolicy {
  return resolveMainWindowRuntimePolicy({
    isPackaged,
    e2eFlag: env['LODY_E2E'],
    showE2EWindowFlag: env['LODY_E2E_SHOW_WINDOW']
  })
}

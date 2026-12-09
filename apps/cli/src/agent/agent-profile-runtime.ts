export { registerAgentProfileProcess } from './agent-profile-process-usage';
import { AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD } from '@lody/shared';
import { syncAgentProfileSharedAssets } from './agent-profile-shared-assets';
import { getAgentProfileStore, type ResolvedAgentProfile } from './agent-profile-store';
import { scrubInheritedClaudeAuthEnv } from './claude-env-conflict';

export type AgentProfileExecution = {
  profile: ResolvedAgentProfile;
};

const COMMON_ISOLATION_STRIP_PATTERNS = [
  /^DYLD_/i,
  /^NODE_OPTIONS$/i,
  /^LD_PRELOAD$/i,
  /^LD_LIBRARY_PATH$/i,
];

function deleteMatchingKeys(env: NodeJS.ProcessEnv, patterns: readonly RegExp[]): void {
  for (const key of Object.keys(env)) {
    if (patterns.some((pattern) => pattern.test(key))) {
      delete env[key];
    }
  }
}

export function agentProfileLaunchArgs(profile: ResolvedAgentProfile): string[] {
  switch (profile.agentType) {
    case 'claude':
    case 'grok':
    case 'minimax':
      return [];
  }
}

/**
 * Produces the isolated process environment for a managed agent account profile.
 * Internal runtime-locator variables (`CLAUDE_CODE_EXECUTABLE`, `GROK_PATH`,
 * `GROK_DISABLE_AUTOUPDATER`, `MINIMAX_CODE_PATH`, `MCODE_PATH`,
 * `MINIMAX_CODE_NODE_PATH`, `MCODE_INSTALL_DIR`) are restored only in
 * `agentProfileSpawnEnvironment` from verified daemon inheritance.
 */
export function agentProfileEnvironment(
  profile: ResolvedAgentProfile,
  inherited: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inherited };
  deleteMatchingKeys(env, COMMON_ISOLATION_STRIP_PATTERNS);

  switch (profile.agentType) {
    case 'claude': {
      const scrubbed = scrubInheritedClaudeAuthEnv(
        { ...env, CLAUDE_CONFIG_DIR: profile.home },
        { CLAUDE_CONFIG_DIR: profile.home }
      );
      delete scrubbed.CLAUDE_CODE_OAUTH_TOKEN;
      delete scrubbed.CLAUDE_CODE_OAUTH_REFRESH_TOKEN;
      delete scrubbed.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
      delete scrubbed.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR;
      delete scrubbed.CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR;
      delete scrubbed.CLAUDE_CODE_CUSTOM_OAUTH_URL;
      delete scrubbed.CLAUDE_CODE_OAUTH_CLIENT_ID;
      delete scrubbed.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
      delete scrubbed.CLAUDE_CODE_HOST_AUTH_ENV_VAR;
      delete scrubbed.CLAUDE_CODE_HOST_CREDS_FILE;
      delete scrubbed.CLAUDE_SECURESTORAGE_CONFIG_DIR;
      delete scrubbed.CLAUDE_CODE_EXECUTABLE;
      delete scrubbed.ANTHROPIC_API_KEY;
      delete scrubbed.ANTHROPIC_AUTH_TOKEN;
      delete scrubbed.ANTHROPIC_BASE_URL;
      delete scrubbed.CLAUDE_CODE_USE_BEDROCK;
      delete scrubbed.CLAUDE_CODE_USE_VERTEX;
      delete scrubbed.CLAUDE_CODE_USE_FOUNDRY;
      scrubbed.CLAUDE_CONFIG_DIR = profile.home;
      return scrubbed;
    }
    case 'grok': {
      deleteMatchingKeys(env, [/^(GROK_|XAI_)/i]);
      env.GROK_HOME = profile.home;
      return env;
    }
    case 'minimax': {
      deleteMatchingKeys(env, [/^(MINIMAX_|MCODE_)/i]);
      env.MINIMAX_DATA_DIR = profile.home;
      return env;
    }
  }
}

export async function agentProfileSpawnEnvironment(
  execution: AgentProfileExecution,
  inherited: NodeJS.ProcessEnv,
  options?: {
    allowPending?: boolean;
    hostHomeDir?: string;
    store?: import('./agent-profile-store').AgentProfileStore;
  }
): Promise<{ env: NodeJS.ProcessEnv; extraArgs: string[] }> {
  const store = options?.store ?? getAgentProfileStore();
  if (!options?.allowPending && !(await store.isReady(execution.profile))) {
    throw new Error('This agent account is not ready; authenticate this provider again');
  }

  await syncAgentProfileSharedAssets({
    agentType: execution.profile.agentType,
    profileHome: execution.profile.home,
    profileDir: execution.profile.profileDir,
    enabled: execution.profile.shareHostAssets,
    ...(options?.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}),
  });

  const env = agentProfileEnvironment(execution.profile, inherited);
  // Restore internal managed-runtime variables resolved by Lody after config validation.
  if (execution.profile.agentType === 'claude' && inherited.CLAUDE_CODE_EXECUTABLE) {
    env.CLAUDE_CODE_EXECUTABLE = inherited.CLAUDE_CODE_EXECUTABLE;
  }
  if (execution.profile.agentType === 'grok') {
    if (inherited.GROK_PATH) env.GROK_PATH = inherited.GROK_PATH;
    if (inherited.GROK_DISABLE_AUTOUPDATER) {
      env.GROK_DISABLE_AUTOUPDATER = inherited.GROK_DISABLE_AUTOUPDATER;
    }
  }
  if (execution.profile.agentType === 'minimax') {
    for (const key of [
      'MINIMAX_CODE_PATH',
      'MCODE_PATH',
      'MINIMAX_CODE_NODE_PATH',
      'MCODE_INSTALL_DIR',
    ] as const) {
      const value = inherited[key];
      if (value && value !== AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD) {
        env[key] = value;
      }
    }
  }

  return {
    env,
    extraArgs: agentProfileLaunchArgs(execution.profile),
  };
}

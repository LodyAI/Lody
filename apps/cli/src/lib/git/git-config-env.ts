/**
 * Compute an environment overlay that appends `GIT_CONFIG_KEY_N`/`GIT_CONFIG_VALUE_N`
 * entries onto any existing `GIT_CONFIG_COUNT` in `baseEnv` without clobbering prior
 * entries (e.g. proxy, credential-helper, or user-supplied git config overrides).
 */
export function appendGitConfigEnvOverlay(
  baseEnv: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>
): Record<string, string> {
  if (entries.length === 0) return {};
  const rawCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? '0', 10);
  const baseIndex = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 0;
  const overlay: Record<string, string> = {};
  entries.forEach(([key, value], index) => {
    overlay[`GIT_CONFIG_KEY_${baseIndex + index}`] = key;
    overlay[`GIT_CONFIG_VALUE_${baseIndex + index}`] = value;
  });
  overlay.GIT_CONFIG_COUNT = String(baseIndex + entries.length);
  return overlay;
}

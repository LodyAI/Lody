/**
 * Who sees the "Experimental: native engine" setting. The owner decided on
 * 2026-12-04 that nobody does, team members included; the engine is enabled only
 * through the environment variables, and the stored setting no longer enables it
 * (`NATIVE_ENGINE_SETTING_ENABLES` in `@lody/shared/node/native-engine-switch`).
 * Showing it again is a user-facing native entry and needs the owner's approval.
 */
export type NativeEngineSettingAudience = 'nobody' | 'all-desktops' | 'engaged-only';

export const NATIVE_ENGINE_SETTING_AUDIENCE: NativeEngineSettingAudience = 'nobody';

export function isNativeEngineSettingVisible(
  input: { desktop: boolean; engaged: boolean },
  audience: NativeEngineSettingAudience = NATIVE_ENGINE_SETTING_AUDIENCE
): boolean {
  if (!input.desktop || audience === 'nobody') return false;
  return input.engaged || audience === 'all-desktops';
}

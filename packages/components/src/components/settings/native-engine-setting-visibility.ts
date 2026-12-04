/**
 * Who sees the "Experimental: native engine" setting. The owner has not decided
 * whether ordinary users should; change `NATIVE_ENGINE_SETTING_AUDIENCE` alone
 * when they do. Anyone whose engine is on (setting or environment) always sees
 * it, so they can turn it off again.
 */
export type NativeEngineSettingAudience = 'all-desktops' | 'engaged-only';

export const NATIVE_ENGINE_SETTING_AUDIENCE: NativeEngineSettingAudience = 'all-desktops';

export function isNativeEngineSettingVisible(
  input: { desktop: boolean; engaged: boolean },
  audience: NativeEngineSettingAudience = NATIVE_ENGINE_SETTING_AUDIENCE
): boolean {
  if (!input.desktop) return false;
  return input.engaged || audience === 'all-desktops';
}

/**
 * Who sees the "Experimental: native engine" setting. Only Nightly builds expose
 * and honor the local setting; Stable/Staging/Local keep `settingAvailable: false`
 * so a Nightly choice in shared `~/.lody/native-engine.json` never leaks into Stable.
 */
export type NativeEngineSettingAudience =
  | 'nobody'
  | 'nightly-only'
  | 'all-desktops'
  | 'engaged-only';

export const NATIVE_ENGINE_SETTING_AUDIENCE: NativeEngineSettingAudience = 'nightly-only';

export function isNativeEngineSettingVisible(
  input: { desktop: boolean; engaged: boolean; settingAvailable?: boolean },
  audience: NativeEngineSettingAudience = NATIVE_ENGINE_SETTING_AUDIENCE
): boolean {
  if (!input.desktop || audience === 'nobody') return false;
  if (audience === 'nightly-only') return input.settingAvailable === true;
  return input.engaged || audience === 'all-desktops';
}

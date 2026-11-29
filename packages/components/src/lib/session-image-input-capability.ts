import {
  getAcpCapabilityCacheEntryAuthority,
  type AcpCapabilityCacheEntry,
  type BuiltinRuntimeOverrides,
} from '@lody/shared';

/**
 * Whether the session's runtime explicitly refused image prompts. Only an
 * authoritative capability entry that declares `imagePrompts: false` disables
 * the composer; absent fields keep adapters that never advertised the
 * capability working as before.
 */
export function sessionImageInputUnsupported(
  capability: AcpCapabilityCacheEntry | undefined,
  runtimeOverrides: BuiltinRuntimeOverrides | undefined
): boolean {
  return (
    getAcpCapabilityCacheEntryAuthority(capability, runtimeOverrides) === 'authoritative' &&
    capability?.imagePrompts === false
  );
}

import { describe, expect, it } from 'vitest';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  type AcpCapabilityCacheEntry,
  type BuiltinRuntimeOverrides,
} from '@lody/shared';

import { sessionImageInputUnsupported } from '../src/lib/session-image-input-capability';

function capability(overrides: Partial<AcpCapabilityCacheEntry> = {}): AcpCapabilityCacheEntry {
  return {
    cliType: 'builtin',
    agentType: 'deepseek',
    cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
    provenance: 'runtime',
    sourceVersion: 'synthetic-runtime-1',
    modes: [],
    models: [],
    fetchedAt: 0,
    ...overrides,
  };
}

const overrides = undefined as BuiltinRuntimeOverrides | undefined;

describe('sessionImageInputUnsupported', () => {
  it('refuses images only for an authoritative explicit false', () => {
    expect(sessionImageInputUnsupported(capability({ imagePrompts: false }), overrides)).toBe(true);
    expect(sessionImageInputUnsupported(capability({ imagePrompts: true }), overrides)).toBe(false);
    expect(sessionImageInputUnsupported(capability(), overrides)).toBe(false);
  });

  it('does not let provisional or missing entries disable image input', () => {
    expect(
      sessionImageInputUnsupported(
        capability({ imagePrompts: false, provenance: undefined }),
        overrides
      )
    ).toBe(false);
    expect(sessionImageInputUnsupported(undefined, overrides)).toBe(false);
  });

  it('keeps adapters that never declared the capability unchanged', () => {
    const declaredElsewhere = capability({ sessionFork: true });
    expect(sessionImageInputUnsupported(declaredElsewhere, overrides)).toBe(false);
  });
});

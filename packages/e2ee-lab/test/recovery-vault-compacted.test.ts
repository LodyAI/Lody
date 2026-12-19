import { describe, it } from 'vitest';
import { runDisplacementCase } from './recovery-vault-helpers';

describe('encrypted recovery vault compacted displacement', () => {
  it.each([
    { operation: 'restore', compacted: true },
    { operation: 'replace', compacted: true },
  ] as const)(
    '$operation (compacted=$compacted) retains originals until verified displacement, then retries with the same device',
    runDisplacementCase
  );
});

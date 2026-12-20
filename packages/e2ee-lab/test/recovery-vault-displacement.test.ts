import { describe, it } from 'vitest';
import { runDisplacementCase } from './recovery-vault-helpers';

describe('encrypted recovery vault displacement', () => {
  it.each([
    { operation: 'setup', compacted: false },
    { operation: 'restore', compacted: false },
    { operation: 'replace', compacted: false },
    { operation: 'setup', compacted: true },
  ] as const)(
    '$operation (compacted=$compacted) retains originals until verified displacement, then retries with the same device',
    runDisplacementCase
  );
});

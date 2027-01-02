import { delimiter, isAbsolute } from 'node:path';

delete process.env.ELECTRON_RUN_AS_NODE;

// OMP is resolved again by the adapter in the project directory. Keep the
// same absolute search paths as the host's executable check.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';
process.env.PATH = (process.env.PATH ?? '')
  .split(delimiter)
  .map((directory) =>
    process.platform === 'win32' ? directory.trim().replace(/^"(.*)"$/u, '$1') : directory.trim()
  )
  .filter(isAbsolute)
  .join(delimiter);

await import('acp-extension-omp/dist/index.js');

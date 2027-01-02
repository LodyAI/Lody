import {
  cliNodeExecutableRequiresElectronRunAsNode,
  getCliNodeExecutable,
} from './managed-daemon-release';
import { toSingleQuotedShellString } from './shell-file-utils';

export const shellPath = (value: string): string =>
  toSingleQuotedShellString(process.platform === 'win32' ? value.replaceAll('\\', '/') : value);

export const cliNodeShellCommand = (): string => {
  const env = cliNodeExecutableRequiresElectronRunAsNode() ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
  return `${env}exec ${shellPath(getCliNodeExecutable())}`;
};

// Native Git, gh, hooks and editors must not inherit the interpreter's Electron mode.
export const githubScriptPrelude = `'use strict';
for (const key of Object.keys(process.env)) {
  const upper = key.toUpperCase();
  if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR') delete process.env[key];
}`;

// sh sees a no-op followed by exec. Node (including direct .cmd launches) sees
// a string and a comment. Keep long, quoted executable paths out of the shebang.
export const githubScriptHeader = (): string =>
  `#!/bin/sh
':' //; ${cliNodeShellCommand()} "$0" "$@"
${githubScriptPrelude}`;

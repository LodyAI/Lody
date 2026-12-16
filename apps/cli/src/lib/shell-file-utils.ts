import { readFileSync, writeFileSync } from 'fs';
import path from 'path';

const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, '\n');

export const normalizeComparablePath = (value: string): string => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

export const toSingleQuotedShellString = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`;

const escapeForDoubleQuotedCmdString = (value: string): string =>
  value.replace(/%/g, '%%').replace(/"/g, '""');

export const buildWindowsNodeCmdLauncher = (
  nodeExecutable: string,
  scriptBasename: string,
  options: { electronRunAsNode?: boolean } = {}
): string => {
  const escapedNode = escapeForDoubleQuotedCmdString(nodeExecutable);
  const escapedScript = escapeForDoubleQuotedCmdString(scriptBasename);
  const electronEnv = options.electronRunAsNode
    ? 'setlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n'
    : '';
  return `@echo off\r\n${electronEnv}"${escapedNode}" "%~dp0${escapedScript}" %*\r\n`;
};

export const writeIfChanged = (filePath: string, content: string, mode = 0o644): void => {
  try {
    const current = normalizeNewlines(readFileSync(filePath, 'utf8'));
    if (current === normalizeNewlines(content)) {
      return;
    }
  } catch {
    // File doesn't exist or can't be read — write it.
  }
  writeFileSync(filePath, content, { encoding: 'utf8', mode });
};

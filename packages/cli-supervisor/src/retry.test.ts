import { describe, expect, it } from 'vitest';
import { isAlreadyRunningOutcome } from './retry';

describe('isAlreadyRunningOutcome', () => {
  it('returns true for exit code 3', () => {
    expect(isAlreadyRunningOutcome({ code: 3, stdout: '', stderr: '' })).toBe(true);
  });

  it('returns true for port in use message with exit code 1', () => {
    expect(isAlreadyRunningOutcome({ code: 1, stdout: '', stderr: 'port is in use' })).toBe(true);
  });

  it('returns true for already running message with exit code 1', () => {
    expect(
      isAlreadyRunningOutcome({ code: 1, stdout: 'service is already running', stderr: '' })
    ).toBe(true);
  });

  it('returns false for other exit codes', () => {
    expect(isAlreadyRunningOutcome({ code: 0, stdout: '', stderr: '' })).toBe(false);
    expect(isAlreadyRunningOutcome({ code: 2, stdout: '', stderr: '' })).toBe(false);
  });

  it('returns false for exit code 1 without matching message', () => {
    expect(isAlreadyRunningOutcome({ code: 1, stdout: 'some error', stderr: '' })).toBe(false);
  });

  it('does not misclassify ordinary crashes whose logs mention unrelated "already running" text', () => {
    expect(
      isAlreadyRunningOutcome({
        code: 1,
        stdout: '',
        stderr: 'Error: Codex authentication is already running',
      })
    ).toBe(false);
    expect(
      isAlreadyRunningOutcome({
        code: 1,
        stdout: 'claude history sync is already running for this local project',
        stderr: '',
      })
    ).toBe(false);
  });

  it('returns true for local IPC lock or socket conflicts with exit code 1', () => {
    expect(
      isAlreadyRunningOutcome({
        code: 1,
        stdout: '',
        stderr: 'Error: local_ipc_lock_in_use:/tmp/lody/run/daemon.lock',
      })
    ).toBe(true);
    expect(
      isAlreadyRunningOutcome({
        code: 1,
        stdout: '',
        stderr: 'Error: local_ipc_socket_in_use:/tmp/lody/run/lody-probe.sock',
      })
    ).toBe(true);
  });
});

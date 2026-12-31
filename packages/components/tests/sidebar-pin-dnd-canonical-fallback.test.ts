import { describe, expect, it, vi } from 'vitest';
import { runSidebarPinActionWithFallback } from '../src/components/loro-app-sidebar';

describe('runSidebarPinActionWithFallback', () => {
  it('succeeds via canonical transport without running fallback', async () => {
    const runCanonical = vi.fn(async () => {});
    const runFallback = vi.fn(async () => {});

    await runSidebarPinActionWithFallback({
      useCanonical: true,
      runCanonical,
      runFallback,
    });

    expect(runCanonical).toHaveBeenCalledTimes(1);
    expect(runFallback).not.toHaveBeenCalled();
  });

  it('falls back to legacy status-view command when canonical returns Unsupported', async () => {
    for (const unsupportedError of [
      Object.assign(new Error('unsupported op'), { code: 'unsupported' }),
      Object.assign(new Error('method not found'), { code: -32601 }),
      Object.assign(new Error('unavailable unsupported'), {
        code: -32005,
        data: { code: 'unsupported' },
      }),
    ]) {
      const runCanonical = vi.fn(async () => {
        throw unsupportedError;
      });
      const runFallback = vi.fn(async () => {});

      await runSidebarPinActionWithFallback({
        useCanonical: true,
        runCanonical,
        runFallback,
      });

      expect(runCanonical).toHaveBeenCalledTimes(1);
      expect(runFallback).toHaveBeenCalledTimes(1);
    }
  });

  it('propagates non-Unsupported canonical errors without invoking fallback', async () => {
    const conflictError = Object.assign(new Error('revision conflict'), { code: -32002 });
    const runCanonical = vi.fn(async () => {
      throw conflictError;
    });
    const runFallback = vi.fn(async () => {});

    await expect(
      runSidebarPinActionWithFallback({
        useCanonical: true,
        runCanonical,
        runFallback,
      })
    ).rejects.toBe(conflictError);

    expect(runCanonical).toHaveBeenCalledTimes(1);
    expect(runFallback).not.toHaveBeenCalled();
  });

  it('runs fallback directly when canonical navigation transport is absent', async () => {
    const runCanonical = vi.fn(async () => {});
    const runFallback = vi.fn(async () => {});

    await runSidebarPinActionWithFallback({
      useCanonical: false,
      runCanonical,
      runFallback,
    });

    expect(runCanonical).not.toHaveBeenCalled();
    expect(runFallback).toHaveBeenCalledTimes(1);
  });
});

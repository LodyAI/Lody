// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useIosSimulatorPreviewRequest } from '../src/components/sessions/ios-simulator/use-ios-simulator-preview-request';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  vi.stubGlobal('localStorage', window.localStorage);
  vi.stubGlobal('sessionStorage', window.sessionStorage);
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

function createPreview(persistence: 'tab' | 'device' = 'tab') {
  const node = document.createElement('div');
  document.body.append(node);
  let root = createRoot(node);
  function Harness({
    session,
    request,
    desktop,
  }: {
    session: string;
    request?: string;
    desktop: boolean;
  }) {
    const [open, setOpen] = useState(false);
    useIosSimulatorPreviewRequest(session, request, desktop, () => setOpen(true), persistence);
    return open ? <button onClick={() => setOpen(false)}>Close</button> : null;
  }
  return {
    render: (session: string, request?: string, desktop = true) =>
      act(() => root.render(<Harness session={session} request={request} desktop={desktop} />)),
    get open() {
      return node.querySelector('button') !== null;
    },
    close: () => act(() => node.querySelector('button')!.click()),
    remount(restart = false) {
      act(() => root.unmount());
      if (restart) sessionStorage.clear();
      root = createRoot(node);
    },
    dispose() {
      act(() => root.unmount());
      node.remove();
    },
  };
}

it.each(['tab', 'device'] as const)(
  'respects dismissal across switches/remounts and leaves mobile opt-in (%s)',
  (persistence) => {
    const p = createPreview(persistence);
    try {
      p.render('a');
      expect(p.open).toBe(false);
      p.render('a', 'one', false);
      expect(p.open).toBe(false);
      p.render('a', 'one');
      expect(p.open).toBe(true);
      p.close();
      p.render('a', 'one');
      expect(p.open).toBe(false);
      p.render('b', 'two');
      expect(p.open).toBe(true);
      p.close();
      p.render('a', 'one');
      expect(p.open).toBe(false);
      p.remount();
      p.render('a', 'one');
      expect(p.open).toBe(false);
      p.render('a', 'three');
      expect(p.open).toBe(true);
    } finally {
      p.dispose();
    }
  }
);

it('keeps Android closed after restart, honors prior tab consumption, and falls back on quota errors', () => {
  const android = createPreview('device');
  const ios = createPreview();
  try {
    android.render('android:a', 'one');
    expect(android.open).toBe(true);
    android.close();
    android.remount(true);
    android.render('android:a', 'one');
    expect(android.open).toBe(false);
    ios.render('a', 'one');
    expect(ios.open).toBe(true);
    android.render('android:a', 'two');
    expect(android.open).toBe(true);
  } finally {
    android.dispose();
    ios.dispose();
  }

  sessionStorage.setItem('lody:simulator-preview-request:android:m', 'one');
  const migrated = createPreview('device');
  try {
    migrated.render('android:m', 'one');
    expect(migrated.open).toBe(false);
    migrated.remount(true);
    migrated.render('android:m', 'one');
    expect(migrated.open).toBe(false);
  } finally {
    migrated.dispose();
  }

  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (this === localStorage) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  const fb = createPreview('device');
  try {
    fb.render('android:q', 'one');
    expect(fb.open).toBe(true);
    fb.close();
    fb.remount();
    fb.render('android:q', 'one');
    expect(fb.open).toBe(false);
    fb.render('android:q', 'two');
    expect(fb.open).toBe(true);
  } finally {
    fb.dispose();
  }
});

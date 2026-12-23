// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import { frameData, frameSteps, hasReducedMotionListener, MotionGlobalConfig } from 'framer-motion';

import { LoginPage } from '../src/components/login-page';
import { AuthProvider } from '../src/providers/convex-provider';
import { StableSessionContext } from '../src/hooks/useStableSession';
import type { LodyAuthClient } from '../src/lib/auth';
import { initI18n } from '../src/i18n';

type StableSessionValue = NonNullable<
  React.ComponentProps<typeof StableSessionContext.Provider>['value']
>;

const SIGNED_OUT: StableSessionValue = {
  data: null,
  rawData: null,
  bootstrapSnapshot: null,
  hasLocalToken: false,
  hasRawUser: false,
  isOptimistic: false,
  isPending: false,
  isRetrying: false,
  error: null,
  confirmedUnauthenticated: true,
  refetch: async () => undefined,
};

function signedIn(): StableSessionValue {
  const data = {
    user: { id: 'user-1', email: 'person@example.com', name: 'Person' },
    session: { token: 'session-token' },
  } as StableSessionValue['data'];
  return {
    ...SIGNED_OUT,
    data,
    rawData: data,
    hasLocalToken: true,
    hasRawUser: true,
    confirmedUnauthenticated: false,
  };
}

const authClient = {
  signIn: {
    social: async () => undefined,
    email: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
  },
  signUp: { email: async () => ({ data: null, error: null }) },
  sendVerificationEmail: async () => ({ data: null, error: null }),
  signOut: async () => undefined,
  getSession: async () => ({ data: null }),
} as unknown as LodyAuthClient;

describe('login page last-used method', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = async (session: StableSessionValue = SIGNED_OUT) => {
    await act(async () => {
      root.render(
        <Provider store={createStore()}>
          <AuthProvider authClient={authClient}>
            <StableSessionContext.Provider value={session}>
              <LoginPage replaceLocation={() => undefined} isElectronRenderer={false} />
            </StableSessionContext.Provider>
          </AuthProvider>
        </Provider>
      );
    });
  };

  // A fresh mount, as a later visit to /login would be.
  const remount = async (session: StableSessionValue = SIGNED_OUT) => {
    act(() => root.unmount());
    root = createRoot(container);
    await render(session);
  };

  const buttons = () => Array.from(container.querySelectorAll('button'));
  const buttonsMarkedLastUsed = () =>
    buttons()
      .filter((button) => /Last used/.test(button.textContent ?? ''))
      .map((button) => (button.textContent ?? '').replace('Last used', '').trim());

  const click = async (label: RegExp) => {
    const button = buttons().find((candidate) => label.test(candidate.textContent ?? ''));
    expect(button, `no button matching ${label}`).toBeDefined();
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  const typeInto = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // Motion caches the media query per worker, so an earlier file's matchMedia
    // stub could leave reduced motion on. Make the next render read it again.
    hasReducedMotionListener.current = false;
    await initI18n('en');
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/login');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.history.replaceState({}, '', '/');
  });

  it('marks the provider whose sign-in completed, after the OAuth round trip returns', async () => {
    await render();
    await click(/Continue with Google/);

    // The provider redirects back to /login with a session.
    await remount(signedIn());
    await remount();

    expect(buttonsMarkedLastUsed()).toEqual(['Continue with Google']);
  });

  it('does not mark a provider whose sign-in was only started', async () => {
    await render();
    await click(/Continue with Apple/);
    await remount();

    expect(buttonsMarkedLastUsed()).toEqual([]);
  });

  it('marks email after a successful email sign-in', async () => {
    window.history.replaceState({}, '', '/login?view=email');
    await render();

    const email = container.querySelector<HTMLInputElement>('input[type="email"]');
    const password = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(email).not.toBeNull();
    expect(password).not.toBeNull();
    await act(async () => {
      typeInto(email!, 'person@example.com');
      typeInto(password!, 'correct-horse-1');
    });
    await act(async () => {
      email!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    window.history.replaceState({}, '', '/login');
    await remount();

    expect(buttonsMarkedLastUsed()).toEqual(['Continue with email']);
  });

  // Entering the email view animates for 320ms before calling onEntered(). If a
  // user has already focused the password field during that transition, the
  // completion callback must not steal focus back to the email input (which
  // would route password keystrokes into the visible email field).
  it('does not steal focus from the password field when the email view transition completes', async () => {
    const prevManualTiming = MotionGlobalConfig.useManualTiming;
    const prevTimestamp = frameData.timestamp;
    const prevDelta = frameData.delta;
    MotionGlobalConfig.useManualTiming = true;
    const stepFrame = (deltaMs: number) => {
      frameData.delta = deltaMs;
      frameData.timestamp += deltaMs;
      frameData.isProcessing = true;
      for (const step of Object.values(frameSteps)) {
        step.process(frameData);
      }
      frameData.isProcessing = false;
    };
    try {
      await render();
      await click(/Continue with email/);

      const stage = container.querySelector<HTMLElement>('[data-login-stage]');
      const password = container.querySelector<HTMLInputElement>('#email-auth-password');
      expect(stage?.dataset.loginPhase).toBe('moving');
      expect(password).not.toBeNull();

      await act(async () => {
        password!.focus();
      });
      expect(document.activeElement).toBe(password);

      // Motion's manual frame clock drives the 320ms transition, so real rAF never races it.
      await act(async () => {
        for (let i = 0; i < 12; i++) {
          stepFrame(40);
        }
      });

      expect(stage?.dataset.loginPhase).toBe('visible');
      expect(document.activeElement).toBe(password);
    } finally {
      frameData.isProcessing = false;
      frameData.delta = prevDelta;
      frameData.timestamp = prevTimestamp;
      MotionGlobalConfig.useManualTiming = prevManualTiming;
    }
  });

  // The iOS shell overlays the keyboard without resizing the WebView, and the
  // login route sits outside the workspace layouts that pad for it.
  it('scrolls the focused password field into the region above the iOS keyboard', async () => {
    window.history.replaceState({}, '', '/login?view=email');
    await render();
    const password = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    const panel = password.closest('main')!;
    const rect = (top: number, height: number) =>
      ({ top, height, bottom: top + height, left: 0, right: 390, width: 390 }) as DOMRect;
    // 844pt phone, 336pt keyboard: the panel keeps 508pt and its form overflows it.
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(rect(0, 508));
    vi.spyOn(password, 'getBoundingClientRect').mockReturnValue(rect(700, 40));
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(panel, 'clientHeight', { configurable: true, value: 508 });
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    try {
      await act(async () => {
        password.focus();
        document.documentElement.style.setProperty('--native-keyboard-height', '336px');
        window.dispatchEvent(new CustomEvent('lody:keyboard-resize', { detail: { height: 336 } }));
      });
      // Field centre (720) lands on the centre of the visible panel (254).
      expect(panel.scrollTop).toBe(466);
    } finally {
      raf.mockRestore();
      document.documentElement.style.removeProperty('--native-keyboard-height');
    }
  });
});

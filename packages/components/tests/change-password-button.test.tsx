// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi, beforeEach } from 'vitest';
import { frameSteps, MotionGlobalConfig } from 'framer-motion';

let previousSkipAnimations: boolean | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  previousSkipAnimations = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
});

async function flushMotion() {
  // The step transition waits for Motion exit completion. Drive its real queue
  // rather than relying on a shared worker's requestAnimationFrame scheduler.
  for (let frame = 0; frame < 3; frame++) {
    await act(async () => {
      for (const step of Object.values(frameSteps)) {
        step.process({ delta: 16, timestamp: performance.now(), isProcessing: true });
      }
    });
  }
}
let root: Root;
const cleanup = () => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
  vi.unstubAllGlobals();
};
const render = (element: React.ReactNode) => {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
};
const byText = (text: string) =>
  Array.from(document.body.querySelectorAll('*')).find(
    (e) => e.textContent === text && !Array.from(e.children).some((c) => c.textContent === text)
  ) as HTMLElement | undefined;
const byLabel = (text: string) => {
  const label = byText(text) as HTMLLabelElement | undefined;
  return label ? document.getElementById(label.htmlFor) : null;
};
const screen = {
  getByText: (text: string) => {
    const e = byText(text);
    if (!e) throw new Error(text);
    return e;
  },
  queryByText: (text: string) => byText(text) ?? null,
  getByLabelText: (text: string) => {
    const e = byLabel(text);
    if (!e) throw new Error(text);
    return e;
  },
  queryByLabelText: byLabel,
  findByText: async (text: string) => {
    await flushMotion();
    await vi.waitFor(() => expect(byText(text)).toBeTruthy());
    return byText(text)!;
  },
  findByLabelText: async (text: string) => {
    await flushMotion();
    await vi.waitFor(() => expect(byLabel(text)).toBeTruthy());
    return byLabel(text)!;
  },
};
const fireEvent = {
  click: (e: HTMLElement) => act(() => e.click()),
  change: (e: HTMLElement, args: { target: { value: string } }) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        e,
        args.target.value
      );
      e.dispatchEvent(new Event('input', { bubbles: true }));
    }),
};
import { afterEach, describe, expect, it } from 'vitest';
import { ChangePasswordButton } from '../src/components/settings/change-password-button';
import { createTestI18n, withTestI18n } from './test-i18n';

afterEach(cleanup);
const key = (name: string) => `settings.profile.password.${name}`;
const noop = async () => {};
function open(verify: () => Promise<boolean>, submit = noop) {
  render(
    withTestI18n(
      <ChangePasswordButton
        hasPassword
        onVerifyCurrentPassword={verify}
        onChangePassword={submit}
        onSetupPassword={noop}
      />,
      createTestI18n()
    )
  );
  fireEvent.click(screen.getByText(key('changeButton')));
  fireEvent.change(screen.getByLabelText(key('currentLabel')), {
    target: { value: 'old-password' },
  });
  fireEvent.click(screen.getByText(key('continueButton')));
}

describe('password change failure recovery', () => {
  it.each([
    ['currentIncorrect', async () => false],
    [
      'verifyFailed',
      async () => {
        throw new Error('offline');
      },
    ],
  ] as const)('distinguishes %s and clears it when corrected', async (message, verify) => {
    open(verify);
    await screen.findByText(key(message));
    fireEvent.change(screen.getByLabelText(key('currentLabel')), {
      target: { value: 'corrected-password' },
    });
    expect(screen.queryByText(key(message))).toBeNull();
  });

  it('retains the new-password step after submission fails and clears the error on edit', async () => {
    open(
      async () => true,
      async () => {
        throw new Error('offline');
      }
    );
    const input = await screen.findByLabelText(key('newLabel'));
    fireEvent.change(input, { target: { value: 'New-password-123!' } });
    fireEvent.change(screen.getByLabelText(key('confirmLabel')), {
      target: { value: 'New-password-123!' },
    });
    fireEvent.click(screen.getByText(key('submitButton')));
    await screen.findByText('common.error common.tryAgain');
    expect(screen.queryByLabelText(key('currentLabel'))).toBeNull();
    expect((input as HTMLInputElement).value).toBe('New-password-123!');
    fireEvent.change(input, { target: { value: 'New-password-456!' } });
    expect(screen.queryByText('common.error common.tryAgain')).toBeNull();
  });
});

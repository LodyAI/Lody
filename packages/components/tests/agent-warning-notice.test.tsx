// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';

import { MessageRowView } from '../src/components/ai-gui/view';
import type { SessionId } from '@lody/shared';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const RAW_MESSAGE =
  'Internal error: API Error: 500 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CX9m4x2Qv"}';

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await initI18n();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('AgentWarningNotice', () => {
  it.each([
    ['sessionCancelFailed', 'Stop request failed', 'Lody will keep trying to end the task.'],
    [
      'sessionStopTimedOut',
      'Stopping took too long',
      'check what already ran and continue in a new session',
    ],
    ['sessionTerminationFailed', 'Could not stop the task', 'The task may still be running'],
  ])('keeps %s visible with its raw error and recovery guidance', (source, title, guidance) => {
    const error =
      source === 'sessionStopTimedOut' ? 'ACP prompt cancellation timed out' : RAW_MESSAGE;
    act(() => {
      root.render(
        createElement(MessageRowView, {
          sessionId: 'stop-failure-session' as SessionId,
          message: {
            id: 'stop-failure',
            role: 'system',
            timestamp: '2026-10-29T00:00:00.000Z',
            items: [
              {
                type: 'system_notice',
                name: 'agent_warning',
                meta: { source, message: error },
              },
            ],
          },
        })
      );
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(title);
    expect(alert?.textContent).toContain(guidance);
    expect(alert?.textContent).toContain(error);
    expect(alert?.querySelector('dialog, details')).toBeNull();
  });

  it('keeps a rejected model choice of this conversation in the open', () => {
    act(() => {
      root.render(
        createElement(MessageRowView, {
          sessionId: 'rejected-model-session' as SessionId,
          message: {
            id: 'rejected-model',
            role: 'system',
            timestamp: '2026-10-29T00:00:00.000Z',
            items: [
              {
                type: 'system_notice',
                name: 'agent_warning',
                meta: { source: 'configWarning', message: RAW_MESSAGE },
              },
            ],
          },
        })
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(RAW_MESSAGE);
    expect(container.querySelector('details')).toBeNull();
  });

  it.each([
    [{ source: 'sandboxUnavailable' }, 'No sandbox on this machine', 'You can keep working'],
    [{ source: 'configWarning', machineCondition: true }, 'Setup note', RAW_MESSAGE],
  ])('keeps the machine condition %j to one closed line', (meta, title, detail) => {
    act(() => {
      root.render(
        createElement(MessageRowView, {
          sessionId: 'setup-notice-session' as SessionId,
          message: {
            id: 'setup-notice',
            role: 'system',
            timestamp: '2026-10-29T00:00:00.000Z',
            items: [
              {
                type: 'system_notice',
                name: 'agent_warning',
                meta: { ...meta, message: RAW_MESSAGE },
              },
            ],
          },
        })
      );
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const notice = container.querySelector('details');
    expect(notice?.open).toBe(false);
    expect(notice?.querySelector('summary')?.textContent).toContain(title);
    expect(notice?.textContent).toContain(detail);
    expect(notice?.textContent).toContain(RAW_MESSAGE);
  });
});

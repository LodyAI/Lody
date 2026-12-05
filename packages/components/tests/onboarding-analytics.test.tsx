// @vitest-environment jsdom

import React, { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  LOCAL_PLATFORM_CAPABILITIES,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ capture: vi.fn() }));

vi.mock('@/lib/posthog-context', () => ({
  usePostHog: () => ({ capture: mocks.capture }),
}));

import {
  OnboardingAnalyticsProvider,
  useOnboardingAnalytics,
  type DesktopOnboardingTraceProperties,
} from '../src/components/onboarding/onboarding-analytics';
import { SummaryScreen } from '../src/components/onboarding/screens/summary-screen';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';

function AnalyticsProbe() {
  const analytics = useOnboardingAnalytics();
  useEffect(() => {
    analytics.capture('onboarding/operation_failed', {
      step: 'workspace',
      operation: 'workspace_create',
      failure_code: 'workspace_create_failed',
      name: 'Private Workspace',
      message: 'raw backend detail',
    } as unknown as DesktopOnboardingTraceProperties);
  }, [analytics]);
  return null;
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((item) =>
    item.textContent?.includes(label)
  );
  if (!button) throw new Error(`Expected button containing "${label}"`);
  return button;
}

describe('desktop onboarding analytics', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    mocks.capture.mockReset();
  });

  it('reports the failed workspace operation with its onboarding fields', async () => {
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      capabilities: CLOUD_PLATFORM_CAPABILITIES,
    };
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <OnboardingAnalyticsProvider>
            <AnalyticsProbe />
          </OnboardingAnalyticsProvider>
        </PlatformContext.Provider>
      );
    });

    expect(mocks.capture.mock.calls).toEqual([
      [
        'onboarding/operation_failed',
        {
          failure_code: 'workspace_create_failed',
          flow_id: expect.any(String),
          flow_schema_version: 1,
          operation: 'workspace_create',
          step: 'workspace',
        },
      ],
    ]);
  });

  it('does not capture or persist a flow id when telemetry is unavailable', async () => {
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      capabilities: LOCAL_PLATFORM_CAPABILITIES,
    };
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <OnboardingAnalyticsProvider>
            <AnalyticsProbe />
          </OnboardingAnalyticsProvider>
        </PlatformContext.Provider>
      );
    });

    expect(mocks.capture).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it('reports the Summary retry and failure without the error text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      capabilities: CLOUD_PLATFORM_CAPABILITIES,
    };
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <OnboardingAnalyticsProvider>
            <SummaryScreen
              agentState="failed"
              agentFailureCode="runtime_install_failed"
              onBack={vi.fn()}
              onComplete={vi.fn()}
              onRetryAgent={vi.fn(() => Promise.reject(new Error('private machine detail')))}
            />
          </OnboardingAnalyticsProvider>
        </PlatformContext.Provider>
      );
    });
    await act(async () => {
      findButton(container, 'Retry').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const flowId = expect.any(String);
    expect(mocks.capture.mock.calls.slice(-2)).toEqual([
      [
        'onboarding/operation_started',
        {
          flow_id: flowId,
          flow_schema_version: 1,
          operation: 'agent_setup_retry_request',
          step: 'summary',
        },
      ],
      [
        'onboarding/operation_failed',
        {
          duration_ms: expect.any(Number),
          failure_code: 'agent_setup_retry_failed',
          flow_id: flowId,
          flow_schema_version: 1,
          operation: 'agent_setup_retry_request',
          retryable: true,
          step: 'summary',
        },
      ],
    ]);
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain('private machine detail');
  });
});

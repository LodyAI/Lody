// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPlanEntry } from '@lody/shared';
import { SessionPlanBar } from '../src/components/sessions/session-plan-bar';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ language: 'en' });

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const activePlan: SessionPlanEntry[] = [
  { status: 'completed', content: 'Scan repository structure', priority: 'low' },
  { status: 'in_progress', content: 'Update plan bar layout', priority: 'high' },
  { status: 'pending', content: 'Sync ACP plan updates', priority: 'high' },
  { status: 'pending', content: 'Add behavioral tests', priority: 'medium' },
];

const completedPlan: SessionPlanEntry[] = [
  { status: 'completed', content: 'Verify PR heads and merge order', priority: 'high' },
  { status: 'completed', content: 'Squash-merge ready PRs into main', priority: 'high' },
  { status: 'completed', content: 'Verify merged main and CI status', priority: 'medium' },
];

function getChevronClasses(button: HTMLButtonElement): string[] {
  const svgs = button.querySelectorAll('svg');
  const chevron = svgs[svgs.length - 1];
  expect(chevron).toBeDefined();
  return (chevron?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).sort();
}

describe('SessionPlanBar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('toggles open state, header copy, and chevron rotation in uncontrolled mode', () => {
    act(() => {
      root.render(withTestI18n(<SessionPlanBar entries={activePlan} />, testI18n));
    });

    const bar = container.querySelector<HTMLElement>('[data-session-plan-bar]');
    const trigger = container.querySelector<HTMLButtonElement>('button');
    expect(bar?.getAttribute('data-plan-open')).toBe('false');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.textContent).toContain('In progress');
    expect(trigger?.textContent).toContain('Update plan bar layout');
    expect(trigger?.textContent).toContain('1/4');

    const closedChevron = getChevronClasses(trigger!);

    act(() => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(bar?.getAttribute('data-plan-open')).toBe('true');
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.textContent).toContain('Plan');
    expect(trigger?.textContent).not.toContain('Update plan bar layout');
    expect(trigger?.textContent).toContain('1/4');

    const openChevron = getChevronClasses(trigger!);
    expect(openChevron).not.toEqual(closedChevron);

    const items = Array.from(container.querySelectorAll<HTMLLIElement>('ul > li'));
    expect(items.map((item) => item.getAttribute('data-plan-status'))).toEqual([
      'completed',
      'in_progress',
      'pending',
      'pending',
    ]);

    act(() => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(bar?.getAttribute('data-plan-open')).toBe('false');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.textContent).toContain('In progress');
    expect(trigger?.textContent).toContain('Update plan bar layout');
    expect(getChevronClasses(trigger!)).toEqual(closedChevron);
  });

  it('supports controlled open state and avoids repeating the final completed step', () => {
    const onOpenChange = vi.fn();

    act(() => {
      root.render(
        withTestI18n(
          <SessionPlanBar entries={completedPlan} open={true} onOpenChange={onOpenChange} />,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.textContent).toContain('Plan');
    expect(trigger?.textContent).toContain('3/3');
    expect(trigger?.textContent).not.toContain('Verify merged main and CI status');

    const openChevron = getChevronClasses(trigger!);

    act(() => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      root.render(
        withTestI18n(
          <SessionPlanBar entries={completedPlan} open={false} onOpenChange={onOpenChange} />,
          testI18n
        )
      );
    });

    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.textContent).toContain('Plan');
    expect(trigger?.textContent).toContain('Completed');
    expect(trigger?.textContent).toContain('3/3');
    expect(trigger?.textContent).not.toContain('Verify merged main and CI status');
    expect(getChevronClasses(trigger!)).not.toEqual(openChevron);
  });

  it('renders a static empty state without duplicated copy or a toggle', () => {
    for (const entries of [[], null] as const) {
      act(() => {
        root.render(withTestI18n(<SessionPlanBar entries={entries} />, testI18n));
      });

      const bar = container.querySelector<HTMLElement>('[data-session-plan-bar]');
      expect(bar?.getAttribute('data-plan-open')).toBe('false');
      expect(container.textContent).toBe('Plan cleared');
      expect(container.textContent).not.toContain('Plan cleared: Plan cleared');
      expect(container.textContent).not.toContain('0/0');
      expect(container.querySelector('button')).toBeNull();
    }
  });

  it('renders non-interactive list rows and merges caller className', () => {
    act(() => {
      root.render(
        withTestI18n(
          <SessionPlanBar entries={activePlan} defaultOpen className="custom-plan" />,
          testI18n
        )
      );
    });

    const bar = container.querySelector<HTMLElement>('[data-session-plan-bar]');
    expect(bar?.classList.contains('custom-plan')).toBe(true);
    expect(bar?.classList.length).toBeGreaterThan(1);

    const list = container.querySelector('ul');
    expect(list).not.toBeNull();
    expect(list?.querySelectorAll('li').length).toBe(4);
    expect(list?.querySelector('button')).toBeNull();
  });
});

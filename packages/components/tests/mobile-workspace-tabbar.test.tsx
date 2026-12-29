// @vitest-environment jsdom
import * as stylex from '@stylexjs/stylex';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MobileWorkspaceTabBar,
  type MobileBottomTabBarTabSpec,
} from '../src/components/mobile/mobile-workspace-tabbar';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

// Written locally so the test verifies the compiled StyleX containment rules on
// the rendered dock without reaching into module internals.
const referenceDockContainment = stylex.create({
  centeredColumn: {
    position: 'fixed',
    left: 0,
    right: 0,
    maxWidth: 520,
    marginInline: 'auto',
  },
});

function classesFor(style: stylex.StyleXStyles): string[] {
  return (stylex.props(style).className ?? '').split(' ').filter(Boolean);
}

const tabs: ReadonlyArray<MobileBottomTabBarTabSpec<'chat' | 'schedules' | 'projects'>> = [
  {
    key: 'chat',
    label: 'Chat',
    ios: <svg aria-hidden="true" />,
    material: <svg aria-hidden="true" />,
  },
  {
    key: 'schedules',
    label: 'Schedules',
    ios: <svg aria-hidden="true" />,
    material: <svg aria-hidden="true" />,
  },
  {
    key: 'projects',
    label: 'Projects',
    ios: <svg aria-hidden="true" />,
    material: <svg aria-hidden="true" />,
  },
];

describe('MobileWorkspaceTabBar foldable dock containment', () => {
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

  it.each([
    { label: 'with new-chat action (iOS)', theme: 'ios' as const, withNewChat: true },
    { label: 'without new-chat action (Material)', theme: 'material' as const, withNewChat: false },
  ])('constrains the fixed dock to a centered 520px column $label', ({ theme, withNewChat }) => {
    act(() => {
      root.render(
        <MobileWorkspaceTabBar
          tabs={tabs}
          selectedTab="chat"
          onTabSelect={() => {}}
          onNewChat={withNewChat ? () => {} : undefined}
          theme={theme}
        />
      );
    });

    const tablist = container.querySelector<HTMLElement>('[role="tablist"]');
    expect(tablist).not.toBeNull();
    const dock = tablist!.parentElement?.parentElement;
    expect(dock).not.toBeNull();

    expect([...dock!.classList]).toEqual(
      expect.arrayContaining(classesFor(referenceDockContainment.centeredColumn))
    );
    expect(container.querySelectorAll('button')).toHaveLength(
      withNewChat ? tabs.length + 1 : tabs.length
    );
  });
});

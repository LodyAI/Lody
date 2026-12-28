import * as stylex from '@stylexjs/stylex';
import { act, type ComponentProps } from 'react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Button } from '../src/button/button';

import type { PopupSide } from '../src/popup/surface';
import { chip } from '../src/tooltip/chip';
import { tooltip } from '../src/tooltip/tooltip.tokens.stylex';
import { Tooltip } from '../src/tooltip/tooltip';

import { ThemeRoot, forcedThemeClassNames } from '../src/theme/theme';

import { all, classesFor, classesOf, mount, one, press, step, type Mounted } from './dom';

/** Written out so the test asserts the compiled StyleX rules rather than the primitive's own object. */
const referenceMotion = stylex.create({
  resting: {
    opacity: 1,
    transform: 'none',
  },
  hiddenBelow: {
    opacity: 0,
    transform: {
      default: 'none',
      '@media (prefers-reduced-motion: no-preference)': `translateY(${tooltip.rise})`,
    },
  },
  hiddenAbove: {
    opacity: 0,
    transform: {
      default: 'none',
      '@media (prefers-reduced-motion: no-preference)': `translateY(calc(-1 * ${tooltip.rise}))`,
    },
  },
  hiddenAfter: {
    opacity: 0,
    transform: {
      default: 'none',
      '@media (prefers-reduced-motion: no-preference)': `translateX(${tooltip.rise})`,
    },
  },
  hiddenBefore: {
    opacity: 0,
    transform: {
      default: 'none',
      '@media (prefers-reduced-motion: no-preference)': `translateX(calc(-1 * ${tooltip.rise}))`,
    },
  },
});

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

const trigger = () => one('button');

/**
 * The chips on screen.
 *
 * A tooltip has no role to select it by, and that is the component's design
 * rather than an omission: Base UI makes one visual-only, because a tooltip is
 * not reachable by touch or by a screen reader and `role="tooltip"` would
 * promise otherwise. The chip is therefore found where it is — the element
 * inside a positioner, which reports the side it landed on.
 */
const chips = () =>
  all('[data-base-ui-portal] [data-side]').flatMap((positioner) =>
    [...positioner.children].filter((node): node is HTMLElement => node instanceof HTMLElement)
  );

function Rerun({
  contentProps,
  ...rest
}: {
  defaultOpen?: boolean;
  open?: boolean;
  contentProps?: Partial<ComponentProps<typeof Tooltip.Content>>;
}) {
  return (
    <Tooltip.Root {...rest}>
      <Tooltip.Trigger delay={0} render={<Button icon aria-label="Rerun" />}>
        R
      </Tooltip.Trigger>
      <Tooltip.Content {...contentProps}>Rerun this turn</Tooltip.Content>
    </Tooltip.Root>
  );
}

describe('Tooltip', () => {
  test('is visual only, so the trigger still carries its own name', async () => {
    mounted = await mount(<Rerun defaultOpen />);
    // The contract every migrated caller has to meet. A tooltip is not a label:
    // it is not reachable by touch or by a screen reader, so Base UI gives the
    // chip no role and wires no `aria-describedby`, and a control whose only
    // name was its tooltip would have no name at all. The trigger names itself.
    expect(chips()[0].getAttribute('role')).toBeNull();
    expect(trigger().getAttribute('aria-describedby')).toBeNull();
    expect(trigger().getAttribute('aria-label')).toBe('Rerun');
  });

  test('Escape takes it down', async () => {
    mounted = await mount(<Rerun defaultOpen />);
    expect(chips()).toHaveLength(1);

    await press('Escape');

    expect(chips()).toHaveLength(0);
  });

  test('carries a forced palette across the portal', async () => {
    mounted = await mount(
      <ThemeRoot mode="dark">
        <Rerun defaultOpen />
      </ThemeRoot>
    );
    // A tooltip follows the palette it is opened in. A chip that inherited the
    // document's palette instead would be a dark patch over a surface forced
    // light, or the reverse — the foreign chip this rule exists to rule out.
    const positioner = chips()[0].parentElement;
    expect(positioner).not.toBeNull();
    for (const className of forcedThemeClassNames('dark')) {
      expect(classesOf(positioner as Element)).toContain(className);
    }
  });
});

describe('Tooltip reduced-motion transition by side', () => {
  // Drain any real rAF left queued by earlier tests in Base UI's shared
  // AnimationFrame scheduler before fake timers take over.
  beforeAll(async () => {
    await step(() => {});
  });

  test.each([
    ['bottom', referenceMotion.hiddenBelow],
    ['top', referenceMotion.hiddenAbove],
    ['right', referenceMotion.hiddenAfter],
    ['inline-end', referenceMotion.hiddenAfter],
    ['left', referenceMotion.hiddenBefore],
    ['inline-start', referenceMotion.hiddenBefore],
  ] as const satisfies ReadonlyArray<readonly [PopupSide, unknown]>)(
    'guards %s translate under prefers-reduced-motion: no-preference and settles to transform: none',
    async (side, expectedHidden) => {
      vi.useFakeTimers();
      try {
        const contentProps = { side, collisionAvoidance: { side: 'none' as const } };
        mounted = await mount(<Rerun open={false} contentProps={contentProps} />);
        await act(async () => {
          mounted!.root.render(<Rerun open contentProps={contentProps} />);
        });

        const chipNode = chips()[0];
        expect(chipNode.getAttribute('data-side')).toBe(side);
        expect(chipNode.hasAttribute('data-starting-style')).toBe(true);
        expect(classesOf(chipNode)).toEqual(expect.arrayContaining(classesFor(expectedHidden)));

        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });

        expect(chipNode.hasAttribute('data-starting-style')).toBe(false);
        expect(classesOf(chipNode)).toEqual(classesFor(chip.popup));
        expect(classesOf(chipNode)).toEqual(
          expect.arrayContaining(classesFor(referenceMotion.resting))
        );
      } finally {
        await mounted?.unmount();
        mounted = undefined;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        vi.useRealTimers();
      }
    }
  );
});

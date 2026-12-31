import * as stylex from '@stylexjs/stylex';
import { act, createRef, useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { Button, ButtonGroup, type ButtonVariant } from '../src/button/button';
import { button as buttonTokens } from '../src/button/button.tokens.stylex';
import { Menu } from '../src/menu/menu';
import { colors } from '../src/tokens/colors.stylex';
import { classesFor, classesOf, click, mount, one, until, type Mounted } from './dom';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

describe('Button', () => {
  test('box, typography and variant updates preserve the button, glyph, focus, caller class and native disabled behavior', async () => {
    const ref = createRef<HTMLElement>();
    function Example() {
      const [box, setBox] = useState<{
        width?: number;
        height?: number;
        fontSize?: number;
        fontWeight?: number | 'initial';
        lineHeight?: number;
        labelColor?: string;
      }>({
        width: 96,
        height: 28,
        fontSize: 18,
        fontWeight: 380,
        lineHeight: 1.25,
        labelColor: '#b41428',
      });
      const [disabled, setDisabled] = useState(false);
      const [variant, setVariant] = useState<ButtonVariant>('primary');
      const [clicks, setClicks] = useState(0);
      return (
        <>
          <button
            data-zero
            onClick={() => {
              setBox({
                width: 0,
                height: 0,
                fontSize: 0,
                fontWeight: 'initial',
                lineHeight: 0,
                labelColor: 'initial',
              });
              setVariant('solid');
            }}
          >
            Zero
          </button>
          <button
            data-omit
            onClick={() => {
              setBox({});
              setVariant('ghost');
            }}
          >
            Omit
          </button>
          <button data-disable onClick={() => setDisabled(true)}>
            Disable
          </button>
          <Button
            ref={ref}
            icon
            width={box.width}
            height={box.height}
            fontSize={box.fontSize}
            fontWeight={box.fontWeight}
            lineHeight={box.lineHeight}
            labelColor={box.labelColor}
            disabled={disabled}
            variant={variant}
            className="caller-owned"
            style={{ width: 999, height: 999 }}
            data-target
            onClick={() => setClicks((n) => n + 1)}
            aria-label="Target"
          >
            <svg />
          </Button>
          <output>{clicks}</output>
        </>
      );
    }
    mounted = await mount(<Example />);
    const target = mounted.container.querySelector<HTMLButtonElement>('[data-target]')!;
    const glyph = target.firstElementChild;
    expect(target.style.fontSize).toBe('18px');
    expect(target.style.fontWeight).toBe('380');
    expect(target.style.lineHeight).toBe('1.25');
    expect(target.style.color).toBe('rgb(180, 20, 40)');
    target.focus();
    expect(ref.current).toBe(target);
    for (const action of ['zero', 'omit']) {
      await act(async () =>
        mounted!.container.querySelector<HTMLButtonElement>(`[data-${action}]`)!.click()
      );
      expect(ref.current).toBe(target);
      expect(target.firstElementChild).toBe(glyph);
      expect(document.activeElement).toBe(target);
      expect(target.classList.contains('caller-owned')).toBe(true);
      expect(target.getAttribute('data-variant')).toBe(action === 'zero' ? 'solid' : 'ghost');
      expect(target.hasAttribute('width')).toBe(false);
      expect(target.hasAttribute('height')).toBe(false);
      expect(target.hasAttribute('fontSize')).toBe(false);
      expect(target.hasAttribute('fontWeight')).toBe(false);
      expect(target.hasAttribute('lineHeight')).toBe(false);
      expect(target.hasAttribute('labelColor')).toBe(false);
      expect(target.style.width).toBe('');
      expect(target.style.height).toBe('');
      expect(target.style.fontSize).toBe(action === 'zero' ? '0px' : '');
      expect(target.style.fontWeight).toBe(action === 'zero' ? 'initial' : '');
      expect(target.style.lineHeight).toBe(action === 'zero' ? '0' : '');
      expect(target.style.color).toBe(action === 'zero' ? 'initial' : '');
      await act(async () => target.click());
    }
    expect(mounted.container.querySelector('output')?.textContent).toBe('2');
    await act(async () =>
      mounted!.container.querySelector<HTMLButtonElement>('[data-disable]')!.click()
    );
    expect(target.disabled).toBe(true);
    await act(async () => target.click());
    expect(mounted.container.querySelector('output')?.textContent).toBe('2');
  });

  test('a rendered anchor keeps its ref, inline dimensions and actual click state', async () => {
    const ref = createRef<HTMLElement>();
    function Example() {
      const [clicks, setClicks] = useState(0);
      return (
        <Button
          ref={ref}
          nativeButton={false}
          width={96}
          height={28}
          fontSize={12}
          fontWeight={480}
          lineHeight={1.3}
          labelColor="#112233"
          render={
            <a
              href="/x"
              style={{
                width: 105,
                height: 31,
                fontSize: 21,
                fontWeight: 760,
                lineHeight: '31px',
                color: '#334455',
              }}
            />
          }
          onClick={(event) => {
            event.preventDefault();
            setClicks((n) => n + 1);
          }}
        >
          Clicks: {clicks}
        </Button>
      );
    }
    mounted = await mount(<Example />);
    const anchor = mounted.container.querySelector('a')!;
    expect(ref.current).toBe(anchor);
    expect(anchor.getAttribute('href')).toBe('/x');
    expect(anchor.style.width).toBe('105px');
    expect(anchor.style.height).toBe('31px');
    expect(anchor.style.fontSize).toBe('21px');
    expect(anchor.style.fontWeight).toBe('760');
    expect(anchor.style.lineHeight).toBe('31px');
    expect(anchor.style.color).toBe('rgb(51, 68, 85)');
    await act(async () => anchor.click());
    expect(ref.current).toBe(anchor);
    expect(anchor.textContent).toBe('Clicks: 1');
    expect(anchor.hasAttribute('width')).toBe(false);
    expect(anchor.hasAttribute('height')).toBe(false);
  });
});

/** Written out so a test asserts the compiled declaration rather than the primitive's own constant. */
const groupReference = stylex.create({
  zeroGap: { gap: 0 },
  inkSeamShadow: {
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${buttonTokens.ringWidth} ${buttonTokens.ring}`,
      ':active': 'none',
      ':disabled': 'none',
    },
  },
  primaryEdgeShadow: { boxShadow: buttonTokens.primaryEdge },
  secondaryDisabledOpacity: { opacity: { default: 1, ':disabled': 1 } },
  secondaryDestructiveRest: {
    backgroundColor: {
      default: buttonTokens.secondaryBackground,
      ':disabled': buttonTokens.secondaryBackgroundDisabled,
    },
  },
  destructiveOpenTint: {
    backgroundColor: {
      ':is([aria-expanded="true"])': `color-mix(in oklab, ${colors.destructive} 10%, transparent)`,
    },
  },
});

describe('ButtonGroup', () => {
  test('joins split segments with zero gap, overrides popup-trigger shadow bleed, and keeps sibling menu triggers interactive beside a disabled action', async () => {
    function Example() {
      const [method, setMethod] = useState('squash');
      const [merges, setMerges] = useState(0);
      return (
        <>
          <Button variant="primary" data-popup-trigger="" data-standalone-popup-trigger>
            Standalone trigger
          </Button>
          <ButtonGroup data-primary-split>
            <Button variant="primary" data-primary-main onClick={() => setMerges((n) => n + 1)}>
              Primary
            </Button>
            <Menu.Root>
              <Menu.Trigger
                render={
                  <Button
                    variant="primary"
                    aria-label="Primary options"
                    data-grouped-popup-trigger
                  />
                }
              >
                v
              </Menu.Trigger>
              <Menu.Content>
                <Menu.Item onClick={() => setMethod('merge')}>Merge commit</Menu.Item>
              </Menu.Content>
            </Menu.Root>
          </ButtonGroup>
          <ButtonGroup data-secondary-split>
            <Button
              variant="secondary"
              disabled
              data-disabled-action
              onClick={() => setMerges((n) => n + 1)}
            >
              Merge ({method})
            </Button>
            <Menu.Root>
              <Menu.Trigger
                render={
                  <Button variant="secondary" aria-label="Choose merge method" data-menu-trigger />
                }
              >
                v
              </Menu.Trigger>
              <Menu.Content>
                <Menu.Item onClick={() => setMethod('rebase')}>Rebase and merge</Menu.Item>
              </Menu.Content>
            </Menu.Root>
          </ButtonGroup>
          <output data-merges>{merges}</output>
        </>
      );
    }

    mounted = await mount(<Example />);
    const primarySplit = one('[data-primary-split]');
    const standalone = one('[data-standalone-popup-trigger]');
    const primaryMain = one('[data-primary-main]');
    const groupedPopup = one('[data-grouped-popup-trigger]');
    const disabledAction =
      mounted.container.querySelector<HTMLButtonElement>('[data-disabled-action]')!;
    const menuTrigger = mounted.container.querySelector<HTMLButtonElement>('[data-menu-trigger]')!;

    expect(classesOf(primarySplit)).toEqual(
      expect.arrayContaining(classesFor(groupReference.zeroGap))
    );
    expect(standalone.hasAttribute('data-ui-button-group-item')).toBe(false);
    expect(primaryMain.getAttribute('data-ui-button-group-item')).toBe('');
    expect(groupedPopup.getAttribute('data-ui-button-group-item')).toBe('');
    expect(groupedPopup.hasAttribute('data-popup-trigger')).toBe(true);
    expect(disabledAction.getAttribute('data-ui-button-group-item')).toBe('');
    expect(menuTrigger.getAttribute('data-ui-button-group-item')).toBe('');
    expect(menuTrigger.closest('[role="group"]')).not.toBeNull();

    // Grouped filled popup trigger drops `primaryEdge` shadow bleed while keeping its focus ring.
    expect(classesOf(standalone)).toEqual(
      expect.arrayContaining(classesFor(groupReference.primaryEdgeShadow))
    );
    expect(classesOf(groupedPopup)).toEqual(
      expect.arrayContaining(classesFor(groupReference.inkSeamShadow))
    );
    expect(classesOf(groupedPopup)).not.toEqual(
      expect.arrayContaining(classesFor(groupReference.primaryEdgeShadow))
    );

    // Secondary segments keep opacity: 1 when disabled so the shared outer border stays continuous.
    expect(classesOf(disabledAction)).toEqual(
      expect.arrayContaining(classesFor(groupReference.secondaryDisabledOpacity))
    );

    // Disabled main segment does not fire, while its sibling menu trigger stays interactive.
    expect(disabledAction.disabled).toBe(true);
    expect(menuTrigger.disabled).toBe(false);
    await act(async () => disabledAction.click());
    expect(one('[data-merges]').textContent).toBe('0');

    await click(menuTrigger);
    await until(() => document.querySelector('[role="menuitem"]') !== null, 'split menu to open');
    await click(one('[role="menuitem"]'));
    await until(() => disabledAction.textContent === 'Merge (rebase)', 'selected method to update');
    expect(one('[data-merges]').textContent).toBe('0');
  });

  test('destructive-tone secondary popup trigger keeps its resting and disabled surface fills alongside the open tint', async () => {
    mounted = await mount(
      <Menu.Root>
        <Menu.Trigger
          render={<Button variant="secondary" tone="destructive" data-destructive-trigger="" />}
        >
          Danger
        </Menu.Trigger>
        <Menu.Content>
          <Menu.Item tone="destructive">Delete</Menu.Item>
        </Menu.Content>
      </Menu.Root>
    );
    const trigger = one('[data-destructive-trigger]');
    expect(classesOf(trigger)).toEqual(
      expect.arrayContaining(classesFor(groupReference.secondaryDestructiveRest))
    );
    expect(classesOf(trigger)).toEqual(
      expect.arrayContaining(classesFor(groupReference.destructiveOpenTint))
    );
  });
});

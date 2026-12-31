import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { Slider } from '../src/field/slider';
import { click, mount, one, press, step } from './dom';

// Uneven on purpose: the gaps are what an arrow key must not walk through.
const STOPS = [0, 10, 20, 60, 100];
const MARKS = [
  { value: 0, label: 'an hour' },
  { value: 20, label: 'a day' },
  { value: 100, label: 'a week' },
];

function Scale({ initial = 0, disabled = false }: { initial?: number; disabled?: boolean }) {
  const [value, setValue] = useState(initial);
  return (
    <Slider
      aria-label="Delay"
      value={value}
      onValueChange={setValue}
      stops={STOPS}
      marks={MARKS}
      disabled={disabled}
      getValueText={(at) => `stop ${at}`}
    />
  );
}

const input = () => one('input[type="range"]') as HTMLInputElement;
const mark = (label: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent === label)!;

describe('Slider', () => {
  test('arrow keys move to the neighbouring stop however far away it is', async () => {
    const view = await mount(<Scale initial={20} />);
    input().focus();
    await press('ArrowRight');
    expect(input().value).toBe('60');
    await press('ArrowRight');
    expect(input().value).toBe('100');
    await press('ArrowRight');
    expect(input().value).toBe('100');
    await press('ArrowLeft');
    expect(input().value).toBe('60');
    await view.unmount();
  });

  test('page keys move between marks, Home and End reach the ends', async () => {
    const view = await mount(<Scale initial={10} />);
    input().focus();
    await press('PageUp');
    expect(input().value).toBe('20');
    await press('PageUp');
    expect(input().value).toBe('100');
    await press('PageDown');
    expect(input().value).toBe('20');
    await press('Home');
    expect(input().value).toBe('0');
    await press('End');
    expect(input().value).toBe('100');
    await view.unmount();
  });

  test('a value between two stops is shown, and a key leaves it for the next stop', async () => {
    const view = await mount(<Scale initial={42} />);
    expect(input().value).toBe('42');
    expect(input().getAttribute('aria-valuetext')).toBe('stop 42');
    input().focus();
    await press('ArrowLeft');
    expect(input().value).toBe('20');
    await view.unmount();
  });

  test('a press lands on the nearest stop', async () => {
    const view = await mount(<Scale />);
    const control = one('[role="group"] > div');
    control.getBoundingClientRect = () => new DOMRect(0, 0, 100, 20);
    await step(() => {
      control.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: 52,
          clientY: 5,
        })
      );
    });
    expect(input().value).toBe('60');
    await view.unmount();
  });

  test('pressing a mark moves there, unless the slider is disabled', async () => {
    const view = await mount(<Scale />);
    await click(mark('a week'));
    expect(input().value).toBe('100');
    await view.unmount();

    const off = await mount(<Scale disabled />);
    await click(mark('a week'));
    expect(input().value).toBe('0');
    await off.unmount();
  });
});

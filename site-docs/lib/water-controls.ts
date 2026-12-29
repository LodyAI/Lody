// The static build also inlines this function. Keep it self-contained so the
// range, readout and switch work even if the application never downloads.
export function bindWaterControls(root: HTMLElement | null) {
  const speed = root?.querySelector<HTMLInputElement>('#water-speed');
  const output = root?.querySelector('output');
  if (!root || !speed || !output) return;
  const hero = root.closest('.landing-hero');
  const waves = root.querySelector('.mem-waves');

  const sync = () => {
    const value = speed.valueAsNumber;
    const amount = value.toFixed(Math.round(value * 100) % 10 ? 2 : 1) + '×';
    speed.style.setProperty('--position', (value / Number(speed.max)) * 100 + '%');
    speed.setAttribute('aria-valuetext', value === 0 ? (speed.dataset.paused ?? amount) : amount);
    output.value = amount;
    hero?.dispatchEvent(new Event('waterchange'));
    for (const animation of waves?.getAnimations() ?? []) {
      animation.updatePlaybackRate(value);
    }
  };
  // Hydration replaces the inline handler while retaining both native values.
  root.oninput = sync;
  sync();
}

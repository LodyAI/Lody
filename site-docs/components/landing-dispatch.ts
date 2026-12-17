import { makeGlass } from './landing-dispatch-glass';

const reportHoldMs = 3000;
const duration = 8.9;
const playbackRate = 1.6;
const finish = [3.67, 4.26, 4.87];
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
function ease(t: number, start: number, end: number) {
  const x = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return x * x * (3 - 2 * x);
}

// Render the same glass under the transparent product capture, without an animation loop.
export function mountMachine(host: HTMLDivElement) {
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const glass = makeGlass(canvas);
  if (!glass) return;
  const root = document.documentElement;
  const draw = () => {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    glass.resize(width, height, width * 2.3);
    glass.begin(duration, 1, root.classList.contains('light'));
    const inset = width * 0.035;
    const pose = new DOMMatrix().translate(inset - width / 2, inset - height / 2);
    glass.pane(pose, width - inset * 2, height - inset * 2, width * 0.05, width * 0.018, 1);
    if (!canvas.isConnected) {
      host.prepend(canvas);
      host.dataset.glass = '';
    }
  };
  const size = new ResizeObserver(draw);
  const theme = new MutationObserver(draw);
  const dispose = () => {
    size.disconnect();
    theme.disconnect();
    canvas.removeEventListener('webglcontextlost', dispose);
    canvas.remove();
    glass.dispose();
    delete host.dataset.glass;
  };
  size.observe(host);
  theme.observe(root, { attributes: true, attributeFilter: ['class'] });
  canvas.addEventListener('webglcontextlost', dispose);
  return dispose;
}

export function mountDispatch(host: HTMLDivElement) {
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const glass = makeGlass(canvas);
  if (!glass) return;
  const { begin, pane, resize, dispose: releaseGlass } = glass;
  const stage = host.querySelector<HTMLElement>('.dispatch-sessions')!;
  const parent = stage.querySelector<HTMLElement>('.dispatch-parent')!;
  const children = Array.from(stage.querySelectorAll<HTMLElement>('.dispatch-child'));
  const replay = host.querySelector<HTMLButtonElement>('.dispatch-replay')!;
  const root = document.documentElement;
  let width = 0,
    height = 0;
  let visible = false,
    frame = 0,
    last = 0,
    seconds = 0;
  let replayTimer: number | undefined;
  let holdReport = false;
  let disposed = false;

  // CSS and WebGL use the same perspective, with the origin at the stage centre.
  // The layout is relative to the stage so the HTML text can scale independently.
  function place(
    element: HTMLElement,
    x: number,
    y: number,
    w: number,
    h: number,
    z: number,
    tilt: number,
    round: number,
    alpha = 1
  ) {
    const pw = w * width,
      ph = h * height;
    const pose = new DOMMatrix()
      .translate((x + w / 2 - 0.5) * width, (y + h / 2 - 0.5) * height, z * width)
      .rotate(-3 * tilt, 13 * tilt, 1.6 * tilt)
      .translate(-pw / 2, -ph / 2);
    element.style.cssText = `left:50%;top:50%;width:${pw}px;height:${ph}px;transform:${pose};opacity:${alpha}`;
    if (alpha > 0) pane(pose, pw, ph, width * round, width * round * 0.42, alpha);
  }

  function draw(t: number) {
    const open = ease(t, 1.4, 2.38);
    const report = ease(t, 6, 7.8);
    const spread = open * (1 - report);
    const reveal = ease(t, 7.46, 8.08);
    const drift = 0.06 * Math.sin(t * 1.5);
    begin(t, report, root.classList.contains('light'));
    stage.style.setProperty('--plan', String(1 - ease(t, 1.57, 2.03)));
    stage.style.setProperty('--pulse', ((t % 1.2) / 1.2) * 100 + '%');
    stage.style.setProperty('--spread', String(spread));
    stage.style.setProperty('--report', String(reveal));
    stage.style.setProperty('--tree', String(ease(t, 7.14, 7.77)));
    stage.style.setProperty('--output', String(ease(t, 2.98, 3.38) * (1 - ease(t, 5.94, 6.43))));
    stage.style.setProperty('--settled', String(ease(t, 8.18, 8.76)));

    place(
      parent,
      mix(0.068 - 0.041 * open, 0.034, report),
      mix(0.246 - 0.204 * open, 0.054, report),
      mix(0.864 - 0.085 * open, 0.932, report),
      mix(0.51, 0.899, report),
      -0.085 * spread,
      spread * (1 + drift),
      0.038
    );
    children.forEach((child, i) => {
      const delay = i * 0.25;
      const appear = ease(t, 2 + delay, 2.82 + delay);
      const gather = ease(t, 6.03 + i * 0.09, 7.59 + i * 0.09);
      const free = appear * (1 - gather);
      const x = mix(0.068 + 0.071 * i, 0.131, gather);
      const y = mix(0.287 + 0.164 * i, 0.295 + 0.141 * i, gather);
      const lift = 0.006 * Math.sin(1.4 * t - i * 0.85);
      child.toggleAttribute('data-working', t < finish[i]);
      place(
        child,
        x - (0.045 + i * 0.024) * (1 - appear),
        y - 0.026 * (1 - appear) + lift * free,
        mix(0.755, 0.8, gather),
        mix(0.34, 0.12, gather),
        (-0.052 + i * 0.041) * free - 0.09 * (1 - appear),
        free * (1 - i * 0.27 + drift + 1.35 * (1 - appear)),
        mix(0.033, 0.0185, gather),
        ease(appear, 0.06, 0.82)
      );
    });
    if (!canvas.isConnected) {
      host.prepend(canvas);
      host.dataset.glass = '';
    }
    host.toggleAttribute('data-complete', t >= duration);
  }

  function render(now: number) {
    frame = 0;
    if (last && now - last < 1000 / 30 - 1) {
      frame = requestAnimationFrame(render);
      return;
    }
    if (last) {
      const elapsed = Math.min(100, now - last) / 1000;
      seconds = Math.min(duration, seconds + elapsed * playbackRate);
    }
    last = now;
    draw(seconds);
    if (seconds < duration) frame = requestAnimationFrame(render);
    else sync();
  }
  function stop() {
    cancelAnimationFrame(frame);
    window.clearTimeout(replayTimer);
    last = 0;
  }
  function sync() {
    stop();
    if (!visible || document.hidden || !width || !height || disposed) return;
    if (seconds < duration) {
      frame = requestAnimationFrame(render);
    } else if (!holdReport) {
      // Leave the report on screen without rendering idle frames.
      replayTimer = window.setTimeout(() => {
        seconds = 0;
        sync();
      }, reportHoldMs);
    }
  }
  const viewport = new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.55;
      sync();
    },
    { threshold: 0.55 }
  );
  const size = new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    height = entry.contentRect.height;
    if (width > 0 && height > 0) {
      const lens = width * 2.3;
      stage.style.perspective = String(lens) + 'px';
      resize(width, height, lens);
      // Prepare the first pose before the visitor has scrolled far enough to play.
      draw(seconds);
    }
    sync();
  });
  const theme = new MutationObserver(() => {
    if (width > 0 && height > 0) draw(seconds);
    sync();
  });
  function skipOrReplay() {
    // An explicit skip lets the visitor read until they choose Replay.
    holdReport = seconds < duration;
    seconds = holdReport ? duration : 0;
    draw(seconds);
    sync();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    size.disconnect();
    theme.disconnect();
    viewport.disconnect();
    document.removeEventListener('visibilitychange', sync);
    replay.removeEventListener('click', skipOrReplay);
    canvas.removeEventListener('webglcontextlost', dispose);
    canvas.remove();
    releaseGlass();
    delete host.dataset.glass;
    delete host.dataset.complete;
    for (const element of [stage, parent, ...children]) {
      element.removeAttribute('style');
      element.removeAttribute('data-working');
    }
  }
  viewport.observe(host);
  size.observe(host);
  theme.observe(root, { attributes: true, attributeFilter: ['class'] });
  replay.addEventListener('click', skipOrReplay);
  canvas.addEventListener('webglcontextlost', dispose);
  document.addEventListener('visibilitychange', sync);
  return dispose;
}

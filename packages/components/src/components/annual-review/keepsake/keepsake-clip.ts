import type { Muxer as MuxerOf, ArrayBufferTarget } from 'mp4-muxer';
import { clamp, mix } from '../film/timeline';
import { layBehind, type BehindCard } from './behind-card';
import { rimBreath, type Fog } from './fog';
import { KeepsakeRenderer, pointInRoom, PORTRAIT, type Shot } from './keepsake';
import type { KeepsakeLayers } from './keepsake-layers';
import { prepareSign, signCard } from '../sign-picture';

export const CLIP_SECONDS = 7;
const FPS = 30;
export const CLIP_FRAMES = Math.round(CLIP_SECONDS * FPS);
const LARGE = { width: 1080, height: 1350 } as const;
const SMALL = { width: 720, height: 900 } as const;

const smooth = (t: number) => {
  const x = clamp(t);
  return x * x * x * (x * (6 * x - 15) + 10);
};
/**
 * Drifts at first, leaves quickly, and takes more than half of its time to settle. An even
 * ease in and out moves at almost one speed through its middle, and looks linear.
 */
function carry(seconds: number, from: number, length: number): number {
  const x = clamp((seconds - from) / length);
  const leave = x ** 2.6;
  const sweep = leave / (leave + 0.42 * (1 - x) ** 4);
  return mix(sweep, 1 - (1 - x) ** 3, 0.07);
}

/**
 * One move without a cut: from beside the jellyfish, up and back until the card stands as
 * it does in the picture. The lens gets longer on the way, and the focus goes from the
 * jellyfish to the name.
 */
export function clipShot(seconds: number): Shot {
  const turn = carry(seconds, 0, 5.8);
  const back = carry(seconds, 0.15, 6);
  const pull = smooth((seconds - 1.5) / 2.3);
  const stance = {
    tilt: [mix(-0.8, PORTRAIT.tilt[0], turn), mix(-0.52, PORTRAIT.tilt[1], turn)],
    roll: mix(0.16, 0, turn),
  } as const;
  const [x, y] = pointInRoom([mix(0.02, 0, back), mix(-0.13, 0, back), 0], stance);
  const [, , focus] = pointInRoom(
    [mix(-0.02, -0.12, pull), mix(-0.2, 0.33, pull), mix(-0.06, 0, pull)],
    stance
  );
  return {
    ...PORTRAIT,
    ...stance,
    /* Its water keeps moving, and ends as it is in the picture. */
    seconds: PORTRAIT.seconds + seconds - CLIP_SECONDS,
    eye: mix(4, PORTRAIT.eye, back),
    gleam: mix(0.35, 1, smooth((seconds - 2.8) / 3.4)),
    zoom: Math.exp(mix(Math.log(2.2), 0, back)),
    centre: [x, y],
    focus,
    lens: mix(0.26, 0, smooth((seconds - 1.9) / 3.3)),
  };
}

/** The softer the frame, the more looks it takes to be smooth. */
const looksFor = (lens: number, care: number) => Math.max(4, Math.round((5 + lens * 110) * care));

type Encoding = { readonly codec: string; readonly container: 'avc' | 'vp9' };
/** H.264 opens anywhere; VP9 is for a browser that came without it. */
const ENCODINGS: readonly Encoding[] = [
  { codec: 'avc1.640028', container: 'avc' },
  { codec: 'avc1.4d0028', container: 'avc' },
  { codec: 'vp09.00.40.08', container: 'vp9' },
];
const configFor = ({ codec }: Encoding, size: { width: number; height: number }) => ({
  codec,
  width: size.width,
  height: size.height,
  framerate: FPS,
  bitrate: 12_000_000,
});

/** How this device can write a film, or `null` when it cannot. */
export async function clipEncoding(): Promise<Encoding | null> {
  if (typeof VideoEncoder !== 'function' || typeof VideoFrame !== 'function') return null;
  for (const encoding of ENCODINGS) {
    const answer = await VideoEncoder.isConfigSupported(configFor(encoding, LARGE)).catch(
      () => null
    );
    if (answer?.supported) return encoding;
  }
  return null;
}

/** Lets the page breathe between frames; timers would crawl in a tab nobody looks at. */
const breathe = () =>
  new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

/** What a slow graphics card gives up: first looks for each frame, then size. In milliseconds. */
const PATIENCE = 30_000;

function lightCard(
  { layers, fog }: { readonly layers: KeepsakeLayers; readonly fog: Fog },
  size: { readonly width: number; readonly height: number }
) {
  const canvas = Object.assign(document.createElement('canvas'), size);
  const renderer = new KeepsakeRenderer(canvas, layers);
  renderer.soak(fog, rimBreath);
  fog.changed = true;
  return { canvas, renderer, size };
}

/** Films the card in front of `behind`. Works frame by frame, so a slow device only takes longer. */
export async function filmCard(
  card: { readonly layers: KeepsakeLayers; readonly fog: Fog; readonly glare: boolean },
  behind: (width: number, height: number) => Promise<BehindCard>,
  encoding: Encoding,
  onProgress: (share: number) => void,
  assertCurrent: () => void
): Promise<Blob> {
  const { Muxer, ArrayBufferTarget } = await import('mp4-muxer');
  const sign = await prepareSign();
  let lit = lightCard(card, LARGE);
  let encoder: VideoEncoder | null = null;
  try {
    /* The first look also builds the program, so it says nothing about speed. */
    lit.renderer.expose(clipShot(0), 1);
    const started = performance.now();
    lit.renderer.expose(clipShot(0), 6);
    const each = (performance.now() - started) / 6;
    const looks = Array.from({ length: CLIP_FRAMES }, (_, i) => clipShot(i / FPS).lens).reduce(
      (sum, lens) => sum + looksFor(lens, 1),
      0
    );
    const care = clamp(PATIENCE / (each * looks), 0.4, 1);
    if (each * looks * care > PATIENCE * 1.5) {
      lit.renderer.dispose();
      lit = lightCard(card, SMALL);
    }
    const { canvas, renderer, size } = lit;
    const backdrop = await behind(size.width, size.height);
    assertCurrent();

    const target: ArrayBufferTarget = new ArrayBufferTarget();
    const muxer: MuxerOf<ArrayBufferTarget> = new Muxer({
      target,
      video: { codec: encoding.container, ...size, frameRate: FPS },
      fastStart: 'in-memory',
    });
    let failure: unknown = null;
    encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (error) => {
        failure = error;
      },
    });
    encoder.configure(configFor(encoding, size));

    const frame = Object.assign(document.createElement('canvas'), size);
    const g = frame.getContext('2d', { alpha: false });
    if (!g) throw new Error('Image rendering failed');
    for (let i = 0; i < CLIP_FRAMES; i += 1) {
      const shot = { ...clipShot(i / FPS), glare: card.glare ? 1 : 0 };
      renderer.expose(shot, looksFor(shot.lens, care));
      layBehind(g, backdrop, shot);
      g.drawImage(canvas, 0, 0);
      /* Once the card has come to rest, as it is in the picture. */
      signCard(g, sign, smooth((i / FPS - 5) / 1.4));
      const picture = new VideoFrame(frame, {
        timestamp: Math.round((i * 1e6) / FPS),
        duration: Math.round(1e6 / FPS),
      });
      encoder.encode(picture, { keyFrame: i % (FPS * 2) === 0 });
      picture.close();
      onProgress((i + 1) / CLIP_FRAMES);
      do {
        await breathe();
        assertCurrent();
        if (failure) throw failure;
      } while (encoder.encodeQueueSize > 4);
    }
    await encoder.flush();
    if (failure) throw failure;
    muxer.finalize();
    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    if (encoder && encoder.state !== 'closed') encoder.close();
    lit.renderer.dispose();
  }
}

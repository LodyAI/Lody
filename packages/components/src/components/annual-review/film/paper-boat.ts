import { TOUCHDOWN } from './fleet';
import { clamp, ease, mix } from './timeline';

export type PaperBoatParts = {
  readonly paper: HTMLElement;
  readonly flap: HTMLElement;
  readonly hat: HTMLElement;
  readonly hatLeft: HTMLElement;
  readonly hatRight: HTMLElement;
  readonly hatBrim: HTMLElement;
  /** The finished boat, held in the air and then resting in water. */
  readonly dry: HTMLElement;
  readonly afloat: HTMLElement;
};

export type PaperBoatStage = {
  readonly stageHeight: number;
  readonly portrait: boolean;
  readonly boatWidth: number;
  readonly sheetWidth: number;
  readonly sheetHeight: number;
};

/** Folds the letter shut, turns it, folds two corners, lifts the brim and opens it into a boat. */
export function foldPaperBoat(p: number, parts: PaperBoatParts, stage: PaperBoatStage): void {
  const { paper, flap, hat, hatLeft, hatRight, hatBrim } = parts;
  const { stageHeight, portrait, boatWidth, sheetWidth, sheetHeight } = stage;
  const folding = p >= 0.1 && p < 0.8;
  paper.style.visibility = folding ? 'visible' : 'hidden';

  if (folding) {
    const hatWidth = portrait ? sheetWidth : sheetHeight;
    const hatHeight = portrait ? sheetHeight / 2 : sheetWidth / 2;
    const shrink = mix(1, (boatWidth * 1.12) / hatWidth, ease(p, 0.2, 0.72));
    const shut = ease(p, 0.1, 0.27);
    const turned = portrait ? 0 : ease(p, 0.24, 0.39);
    const isHat = p >= 0.39;
    const tilt = Math.sin(Math.PI * clamp((p - 0.1) / 0.7)) * 24;
    const lift = Math.sin(Math.PI * clamp((p - 0.1) / 0.72)) * -0.05 * stageHeight;
    /* Folded shut, half the sheet is gone; bring what is left back to the middle. */
    const recentre = portrait
      ? `translate(0px,${(-shut * sheetHeight) / 4}px)`
      : `translate(${(shut * sheetWidth) / 4}px,0px)`;
    paper.style.width = `${sheetWidth}px`;
    paper.style.height = `${sheetHeight}px`;
    paper.style.transform = `translateY(${lift + ease(p, 0.6, 0.8) * 0.02 * stageHeight}px) perspective(1500px) rotateX(${tilt}deg) scale(${shrink}) rotateZ(${-90 * turned}deg) ${recentre}`;
    for (const half of paper.children) {
      if (half !== hat) (half as HTMLElement).style.visibility = isHat ? 'hidden' : 'inherit';
    }
    hat.style.visibility = isHat ? 'inherit' : 'hidden';
    flap.style.transform = portrait
      ? `rotateX(${-179.9 * shut}deg)`
      : `rotateY(${-179.9 * shut}deg)`;

    if (isHat) {
      const left = ease(p, 0.4, 0.52);
      const right = ease(p, 0.46, 0.58);
      const brim = ease(p, 0.58, 0.69);
      const open = ease(p, 0.7, 0.8);
      const shade = (settled: number, t: number, deep: number) =>
        `brightness(${1 - settled * t - deep * Math.sin(Math.PI * t)})`;
      hat.style.width = `${hatWidth}px`;
      hat.style.height = `${hatHeight}px`;
      hat.style.setProperty('--hat-width', `${hatWidth}px`);
      hat.style.setProperty('--brim', `${Math.max(10, hatHeight - hatWidth / 2)}px`);
      hat.style.transform = `translate(-50%,-50%) translate(${portrait ? 0 : -sheetWidth / 4}px,${portrait ? sheetHeight / 4 : 0}px) rotateZ(${portrait ? 0 : 90}deg) scale(${1 - 0.42 * open},${1 + 0.1 * open})`;
      hatLeft.style.transform = `translateZ(1px) rotate3d(1,-1,0,${-179 * left}deg)`;
      hatRight.style.transform = `translateZ(2px) rotate3d(1,1,0,${-179 * right}deg)`;
      hatBrim.style.transform = `translateZ(4px) rotateX(${179 * brim}deg)`;
      hatLeft.style.filter = shade(0.07, left, 0.18);
      hatRight.style.filter = shade(0.12, right, 0.18);
      hatBrim.style.filter = shade(0.04, brim, 0.16);
    }
  }
  paper.style.opacity = String(1 - ease(p, 0.765, 0.8));

  const visible = p >= 0.76 && p < 1;
  const opened = ease(p, 0.76, 0.87);
  const drop = clamp((p - 0.86) / 0.14);
  const pop = 1 + 0.1 * Math.sin(Math.PI * opened);
  for (const boat of [parts.dry, parts.afloat]) {
    boat.style.visibility = visible ? 'visible' : 'hidden';
    if (!visible) continue;
    boat.style.width = `${boatWidth}px`;
    boat.style.opacity = String(
      boat === parts.afloat ? ease(p, 0.955, 0.995) : ease(p, 0.76, 0.79)
    );
    boat.style.transform = `translateY(${mix(-0.03, TOUCHDOWN, drop * drop) * stageHeight}px) scale(${mix(0.62, 1, opened) * pop},${mix(1.12, 1, opened) * (1 - 0.1 * ease(drop, 0.86, 1))})`;
  }
}

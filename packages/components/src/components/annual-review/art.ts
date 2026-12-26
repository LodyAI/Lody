import type { JellyfishId, StoryCompanion } from '@/lib/annual-review';
import boat1 from '@/assets/annual-review/boat-1.webp';
import boat2 from '@/assets/annual-review/boat-2.webp';
import boat3 from '@/assets/annual-review/boat-3.webp';
import boat4 from '@/assets/annual-review/boat-4.webp';
import boat5 from '@/assets/annual-review/boat-5.webp';
import boat6 from '@/assets/annual-review/boat-6.webp';
import branchGardener from '@/assets/annual-review/card-branch-gardener.webp';
import conductor from '@/assets/annual-review/card-conductor.webp';
import dawnWalker from '@/assets/annual-review/card-dawn-walker.webp';
import deepCraftsman from '@/assets/annual-review/card-deep-craftsman.webp';
import fleetPilot from '@/assets/annual-review/card-fleet-pilot.webp';
import lighthouseKeeper from '@/assets/annual-review/card-lighthouse-keeper.webp';
import nightArchitect from '@/assets/annual-review/card-night-architect.webp';
import ribbonWeaver from '@/assets/annual-review/card-ribbon-weaver.webp';
import cupIndigo from '@/assets/annual-review/cup-indigo.webp';
import cupInk from '@/assets/annual-review/cup-ink.webp';
import cupOchre from '@/assets/annual-review/cup-ochre.webp';
import cupTerracotta from '@/assets/annual-review/cup-terracotta.webp';
import cupYou from '@/assets/annual-review/cup-you.webp';
import deepWater from '@/assets/annual-review/deep-water.webp';
import deskWood from '@/assets/annual-review/desk-wood.webp';
import jellyfishBlue from '@/assets/annual-review/jellyfish-blue.webp';
import jellyfishCoral from '@/assets/annual-review/jellyfish-coral.webp';
import jellyfishPale from '@/assets/annual-review/jellyfish-pale.webp';
import letter from '@/assets/annual-review/letter.webp';
import lodyMark from '@/assets/annual-review/lody-mark.webp';
import paperDark from '@/assets/annual-review/paper-dark.webp';
import paperLight from '@/assets/annual-review/paper.webp';
import wall from '@/assets/annual-review/wall.webp';
import windowDawn from '@/assets/annual-review/window-dawn.webp';
import windowDay from '@/assets/annual-review/window-day.webp';
import windowDusk from '@/assets/annual-review/window-dusk.webp';
import windowNight from '@/assets/annual-review/window-night.webp';
import type { FilmArt } from './film/film';

export const FILM_ART: FilmArt = {
  skies: [windowDawn, windowDay, windowDusk, windowNight],
  wall,
  jellyfish: [jellyfishPale, jellyfishBlue, jellyfishCoral],
};

export const BOATS = [boat1, boat2, boat3, boat4, boat5, boat6] as const;
export const CUP_OF_YOURS = cupYou;
export { deepWater, deskWood, jellyfishBlue, letter, lodyMark, paperDark, paperLight };

const CUPS = { claude: cupTerracotta, codex: cupInk, kimi: cupIndigo, opencode: cupOchre };

/** Agents with a cup of their own keep it; the rest take whichever is left on the shelf. */
export function cupsFor(companions: readonly StoryCompanion[]): string[] {
  const own = (companion: StoryCompanion): string | undefined =>
    companion.cliType === 'custom' ? undefined : CUPS[companion.agentType as keyof typeof CUPS];
  const taken = new Set(companions.map(own));
  const shelf = Object.values(CUPS).filter((cup) => !taken.has(cup));
  const used = new Set<string>();
  return companions.map((companion) => {
    const mine = own(companion);
    const cup = mine && !used.has(mine) ? mine : (shelf.shift() ?? cupOchre);
    used.add(cup);
    return cup;
  });
}

export type PostcardArt = {
  readonly image: string;
  /** Bright sky behind the name, so it is written in ink rather than in light. */
  readonly pale: boolean;
  /** Which part of the painting makes the stamp. */
  readonly stamp: number;
};

export const POSTCARDS: Record<JellyfishId, PostcardArt> = {
  'night-architect': { image: nightArchitect, pale: false, stamp: 0.52 },
  conductor: { image: conductor, pale: true, stamp: 0.72 },
  'dawn-walker': { image: dawnWalker, pale: true, stamp: 0.66 },
  'ribbon-weaver': { image: ribbonWeaver, pale: true, stamp: 0.66 },
  'branch-gardener': { image: branchGardener, pale: true, stamp: 0.66 },
  'fleet-pilot': { image: fleetPilot, pale: false, stamp: 0.69 },
  'deep-craftsman': { image: deepCraftsman, pale: false, stamp: 0.62 },
  'lighthouse-keeper': { image: lighthouseKeeper, pale: false, stamp: 0.86 },
};

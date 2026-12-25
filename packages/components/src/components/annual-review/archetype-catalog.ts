import type {
  AnnualReviewArchetypeId,
  AnnualReviewEditionId,
  AnnualReviewTraitTag,
} from '@/lib/annual-review';
import archetypeDawnTrailblazer from '@/assets/annual-review/archetype-dawn-trailblazer.webp';
import archetypeDeepCraftsman from '@/assets/annual-review/archetype-deep-craftsman.webp';
import archetypeFleetAutomator from '@/assets/annual-review/archetype-fleet-automator.webp';
import archetypeNocturnalArchitect from '@/assets/annual-review/archetype-nocturnal-architect.webp';
import archetypeParallelConductor from '@/assets/annual-review/archetype-parallel-conductor.webp';
import archetypePolyglotWeaver from '@/assets/annual-review/archetype-polyglot-weaver.webp';
import archetypeSteadyShipper from '@/assets/annual-review/archetype-steady-shipper.webp';
import archetypeWorktreeForger from '@/assets/annual-review/archetype-worktree-forger.webp';
import watercolorMuralDark from '@/assets/annual-review/watercolor-mural-dark.webp';
import watercolorMuralLeft from '@/assets/annual-review/watercolor-mural-left.webp';
import watercolorMuralRight from '@/assets/annual-review/watercolor-mural-right.webp';

export const ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT = watercolorMuralRight;
export const ANNUAL_REVIEW_WATERCOLOR_MURAL_LEFT = watercolorMuralLeft;
export const ANNUAL_REVIEW_WATERCOLOR_MURAL_DARK = watercolorMuralDark;

export type ArchetypeMeta = {
  readonly id: AnnualReviewArchetypeId;
  readonly image: string;
  readonly titleKey: string;
  readonly defaultTitle: string;
  readonly headlineKey: string;
  readonly defaultHeadline: string;
  readonly subtitleKey: string;
  readonly defaultSubtitle: string;
};

export const ARCHETYPE_CATALOG: Record<AnnualReviewArchetypeId, ArchetypeMeta> = {
  'parallel-conductor': {
    id: 'parallel-conductor',
    image: archetypeParallelConductor,
    titleKey: 'annualReview.archetype.parallelConductor.title',
    defaultTitle: 'Parallel Conductor',
    headlineKey: 'annualReview.archetype.parallelConductor.headline',
    defaultHeadline: 'A year of building in parallel',
    subtitleKey: 'annualReview.archetype.parallelConductor.subtitle',
    defaultSubtitle: 'Orchestrating parallel currents across worktrees and agents.',
  },
  'nocturnal-architect': {
    id: 'nocturnal-architect',
    image: archetypeNocturnalArchitect,
    titleKey: 'annualReview.archetype.nocturnalArchitect.title',
    defaultTitle: 'Nocturnal Architect',
    headlineKey: 'annualReview.archetype.nocturnalArchitect.headline',
    defaultHeadline: 'A year built under late-night light',
    subtitleKey: 'annualReview.archetype.nocturnalArchitect.subtitle',
    defaultSubtitle: 'Building under lantern light when the world grows quiet.',
  },
  'worktree-forger': {
    id: 'worktree-forger',
    image: archetypeWorktreeForger,
    titleKey: 'annualReview.archetype.worktreeForger.title',
    defaultTitle: 'Worktree Forger',
    headlineKey: 'annualReview.archetype.worktreeForger.headline',
    defaultHeadline: 'A year of clean branches and calm shipping',
    subtitleKey: 'annualReview.archetype.worktreeForger.subtitle',
    defaultSubtitle: 'Branching cleanly so main stays calm and ideas grow in isolation.',
  },
  'fleet-automator': {
    id: 'fleet-automator',
    image: archetypeFleetAutomator,
    titleKey: 'annualReview.archetype.fleetAutomator.title',
    defaultTitle: 'Fleet Automator',
    headlineKey: 'annualReview.archetype.fleetAutomator.headline',
    defaultHeadline: 'A year your fleet kept moving',
    subtitleKey: 'annualReview.archetype.fleetAutomator.subtitle',
    defaultSubtitle: 'Dispatching fleets and scheduled runs that keep shipping on their own.',
  },
  'deep-craftsman': {
    id: 'deep-craftsman',
    image: archetypeDeepCraftsman,
    titleKey: 'annualReview.archetype.deepCraftsman.title',
    defaultTitle: 'Deep Craftsman',
    headlineKey: 'annualReview.archetype.deepCraftsman.headline',
    defaultHeadline: 'A year of long, unhurried craft',
    subtitleKey: 'annualReview.archetype.deepCraftsman.subtitle',
    defaultSubtitle: 'Staying in long, unhurried sessions until every detail holds.',
  },
  'steady-shipper': {
    id: 'steady-shipper',
    image: archetypeSteadyShipper,
    titleKey: 'annualReview.archetype.steadyShipper.title',
    defaultTitle: 'Steady Shipper',
    headlineKey: 'annualReview.archetype.steadyShipper.headline',
    defaultHeadline: 'A year of showing up, day after day',
    subtitleKey: 'annualReview.archetype.steadyShipper.subtitle',
    defaultSubtitle: 'Showing up day after day with steady cadence and merged PRs.',
  },
  'dawn-trailblazer': {
    id: 'dawn-trailblazer',
    image: archetypeDawnTrailblazer,
    titleKey: 'annualReview.archetype.dawnTrailblazer.title',
    defaultTitle: 'Dawn Trailblazer',
    headlineKey: 'annualReview.archetype.dawnTrailblazer.headline',
    defaultHeadline: 'A year that began before the rush',
    subtitleKey: 'annualReview.archetype.dawnTrailblazer.subtitle',
    defaultSubtitle: 'Shipping the first commits while the morning light is still fresh.',
  },
  'polyglot-weaver': {
    id: 'polyglot-weaver',
    image: archetypePolyglotWeaver,
    titleKey: 'annualReview.archetype.polyglotWeaver.title',
    defaultTitle: 'Polyglot Weaver',
    headlineKey: 'annualReview.archetype.polyglotWeaver.headline',
    defaultHeadline: 'A year woven across agents and repos',
    subtitleKey: 'annualReview.archetype.polyglotWeaver.subtitle',
    defaultSubtitle: 'Weaving multiple agents, models, and repositories into one flow.',
  },
};

export const EDITION_DEFAULT_NAMES: Record<AnnualReviewEditionId, string> = {
  sketch: 'Sketch',
  study: 'Study',
  folio: 'Folio',
  archive: 'Archive',
};

export function formatTraitTagLabel(tag: AnnualReviewTraitTag): string {
  switch (tag.id) {
    case 'dawn-sprinter':
      return 'Dawn sprinter';
    case 'daylight-builder':
      return 'Daylight builder';
    case 'twilight-craftsman':
      return 'Twilight craftsman';
    case 'midnight-owl':
      return 'Midnight owl';
    case 'all-hours':
      return 'All-hours flow';
    case 'clean-main':
      return tag.value !== undefined ? `${tag.value}% clean main` : 'Clean main';
    case 'pr-closer':
      return tag.value !== undefined ? `${tag.value}% PR merge` : 'PR closer';
    case 'cache-whisperer':
      return tag.value !== undefined ? `${tag.value}% cache hit` : 'Cache whisperer';
    case 'swarm-driver':
      return tag.value !== undefined ? `${tag.value}× parallel` : 'Swarm driver';
    case 'multi-machine':
      return tag.value !== undefined ? `${tag.value} machines` : 'Multi-machine';
    case 'unbroken-streak':
      return tag.value !== undefined ? `${tag.value}d streak` : 'Unbroken streak';
  }
}

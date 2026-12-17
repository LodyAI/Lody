import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';

/**
 * Aqua Classic's materials adapt Igor Duca's Aqua registry
 * (https://github.com/igorfelipeduca/aqua) under the MIT license kept beside
 * this file. They are expressed as theme paints, never as host DOM selectors:
 * every value below is read by a component token group through its documented
 * `--lody-paint-*` variable.
 */
const accent = '#2f7de0';
const gelHi = `color-mix(in oklab, ${accent} 38%, white)`;
const gelLight = `color-mix(in oklab, ${accent} 62%, white)`;
const gelMid = `color-mix(in oklab, ${accent} 90%, white)`;
const gelDeep = `color-mix(in oklab, ${accent} 85%, black)`;
const gelEdge = `color-mix(in oklab, ${accent} 72%, black)`;

const primaryGel = `radial-gradient(ellipse 94% 50% at 50% 1px, #ffffffe8, #ffffff18 70%, transparent 72%), linear-gradient(${gelHi}, ${gelLight} 42%, ${accent} 50%, ${gelLight} 78%, ${gelHi})`;
const primaryEdge = `inset 0 0 0 1px ${gelEdge}, inset 0 -3px 7px #ffffff99, 0 1px 3px #143c823d`;

const secondaryGel = 'linear-gradient(#fdfdfe, #e4e7ec 48%, #d3d7de 52%, #eceef2)';
const secondaryEdge = 'inset 0 0 0 1px #989ea8, inset 0 -3px 7px #ffffff99, 0 1px 3px #143c823d';

const destructiveGel = 'linear-gradient(#ffc4c4, #f7826c 42%, #e03a2f 50%, #f2604d 78%, #ffb09f)';
const destructiveEdge = 'inset 0 0 0 1px #a81f1f, inset 0 -3px 7px #ffffff99, 0 1px 3px #143c823d';

const selection = `linear-gradient(${gelHi}, ${gelMid} 50%, ${gelDeep} 51%, ${gelLight})`;
const destructiveSelection = 'linear-gradient(#f0a19a, #dd4f42 50%, #c22d20 51%, #e5766a)';

const insetShade = 'linear-gradient(to bottom, #18273c21, #18273c05 3px, transparent 6px)';
const floatingFill = 'linear-gradient(to bottom, #edf3fa, #fbfcfe 36px, #fff)';
const disabledBackground = '#cfd5de';
const disabledInk = '#4c5563';

export const aquaManifest: PluginManifest = {
  id: 'aqua',
  version: '0.2.0',
  title: 'Aqua',
  description: 'Classic macOS Aqua light appearance preview adapted for the current window.',
  author: { name: 'Lody', official: true },
  stage: 'beta',
  themes: [
    {
      id: 'classic',
      label: 'Aqua Classic',
      appearance: 'light',
      seed: {
        bg: '#eef0f3',
        fg: '#33383f',
        surface: '#f7f8fa',
        accent,
        border: '#aeb3bc',
        muted: '#60656e',
        danger: '#c43126',
      },
      tokens: {
        fontSans:
          "'Lucida Grande', 'Lucida Sans Unicode', 'Helvetica Neue', Verdana, 'PingFang SC', 'Microsoft YaHei', sans-serif",
        geometry: {
          buttonRadiusMini: '999px',
          buttonRadiusSmall: '999px',
          buttonRadiusMedium: '999px',
        },
        paint: {
          buttonPrimaryBackground: accent,
          buttonPrimaryLabel: '#102946',
          buttonPrimaryEdge: primaryEdge,
          buttonPrimarySheen: primaryGel,
          buttonPrimarySheenActive: primaryGel,
          buttonPrimaryBackgroundDisabled: disabledBackground,
          buttonPrimaryLabelDisabled: disabledInk,
          buttonPrimaryEdgeDisabled: 'none',
          buttonPrimarySheenDisabled: 'none',
          buttonSecondaryBackground: '#eceef2',
          buttonSecondaryLabel: '#30353d',
          buttonSecondaryShadow: secondaryEdge,
          buttonSecondarySheen: secondaryGel,
          buttonSecondarySheenActive: secondaryGel,
          buttonSecondaryBackgroundDisabled: disabledBackground,
          buttonSecondaryLabelDisabled: disabledInk,
          buttonSecondaryShadowDisabled: 'none',
          buttonSecondarySheenDisabled: 'none',
          buttonSolidSheen: primaryGel,
          buttonSolidSheenActive: primaryGel,
          buttonSolidEdge: primaryEdge,
          buttonSolidSheenDisabled: 'none',
          buttonDestructiveBackground: '#e03a2f',
          buttonDestructiveLabel: '#300909',
          buttonDestructiveEdge: destructiveEdge,
          buttonDestructiveSheen: destructiveGel,
          buttonDestructiveSheenActive: destructiveGel,
          buttonDestructiveBackgroundDisabled: disabledBackground,
          buttonDestructiveLabelDisabled: disabledInk,
          buttonDestructiveEdgeDisabled: 'none',
          buttonDestructiveSheenDisabled: 'none',
          buttonHoverFilter: 'brightness(1.04)',
          buttonActiveFilter: 'brightness(0.92)',
          fieldFillImage: insetShade,
          fieldCheckedFill: accent,
          fieldCheckedSheen: `linear-gradient(${gelDeep}, ${gelMid} 55%, ${gelHi})`,
          fieldCheckedEdge: `inset 0 0 0 1px ${gelEdge}, inset 0 1px 0 #ffffff66`,
          fieldThumb: '#e8ebef',
          fieldThumbSheen: 'radial-gradient(circle at 50% 30%, white, #d5d9df 70%, #c3c8cf)',
          fieldThumbShadow: 'inset 0 0 0 1px #8b909a, inset 0 2px white, 0 1px 3px #141e3259',
          cardFillImage: insetShade,
          dialogFillImage: floatingFill,
          popupFillImage: floatingFill,
          popupShadow:
            '0 0 0 1px #9599a1, 0 2px 4px -1px hsl(0 0% 11% / 0.06), 0 12px 32px -6px hsl(0 0% 11% / 0.16)',
          popupHighlightImage: selection,
          popupDestructiveHighlightImage: destructiveSelection,
          sidebarInnerImage:
            'repeating-linear-gradient(#fbfdff70 0 1px, transparent 1px 4px), linear-gradient(#eef2f8, #d9e1ec)',
          sidebarSelectedImage: 'linear-gradient(#ddedff, #a2c9f5)',
          sidebarSelectedInk: '#163452',
          sidebarHeaderImage:
            'repeating-linear-gradient(#ffffff10 0 1px, #00000008 1px 2px), linear-gradient(#d9dbde, #c3c6ca)',
        },
      },
    },
  ],
};

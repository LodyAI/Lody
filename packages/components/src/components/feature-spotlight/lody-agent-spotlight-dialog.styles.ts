import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';

const NARROW = '@media (max-width: 820px)';

export const lodyAgentSpotlightStyles = stylex.create({
  panel: { overflow: 'hidden', borderRadius: '20px' },
  layout: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 3fr) minmax(0, 4fr)', [NARROW]: 'minmax(0, 1fr)' },
    gridTemplateRows: { default: 'minmax(0, 1fr)', [NARROW]: 'minmax(0, 1fr) auto' },
    height: { default: '560px', [NARROW]: '680px' },
    maxHeight: 'calc(100dvh - 32px)',
  },
  copyColumn: {
    // The picture runs in under the copy.
    position: 'relative',
    zIndex: 1,
    gridRow: { default: '1', [NARROW]: '2' },
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    paddingBlock: { default: '40px', [NARROW]: '24px' },
    paddingInline: { default: '40px', [NARROW]: '24px' },
  },
  copy: { display: 'flex', flexDirection: 'column' },
  product: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.bodySize,
    fontWeight: 500,
    color: colors.label,
  },
  productMark: { width: '20px', height: '20px' },
  title: {
    marginBlockStart: { default: '18px', [NARROW]: '12px' },
    marginBlockEnd: 0,
    paddingInlineEnd: 0,
    fontSize: { default: '38px', [NARROW]: '26px' },
    lineHeight: 1.18,
    fontWeight: 600,
    letterSpacing: '-0.022em',
    textWrap: 'balance',
    // Chinese and Japanese copy breaks at its punctuation, not inside a word.
    wordBreak: 'keep-all',
    overflowWrap: 'anywhere',
    color: colors.label,
  },
  description: {
    marginBlockStart: { default: '14px', [NARROW]: '10px' },
    marginBlockEnd: 0,
    fontSize: { default: '15px', [NARROW]: '14px' },
    lineHeight: 1.6,
    textWrap: 'pretty',
    wordBreak: 'keep-all',
    overflowWrap: 'anywhere',
    maxWidth: { default: '310px', [NARROW]: '400px' },
    color: colors.secondaryLabel,
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    marginBlockStart: { default: '28px', [NARROW]: '20px' },
  },
  stage: {
    position: 'relative',
    gridRow: '1',
    minWidth: 0,
    minHeight: 0,
  },
  controls: {
    position: 'absolute',
    insetBlockStart: '12px',
    insetInlineEnd: '12px',
  },
});

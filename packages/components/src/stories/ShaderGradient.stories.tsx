import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import {
  GRADIENT_PALETTES,
  GRADIENT_SHAPES,
  GRADIENT_SURFACES,
  ShaderGradient,
  type GradientPaletteName,
} from '@/components/shader-gradient';

const styles = stylex.create({
  grid: { display: 'grid', gap: '10px', padding: '10px' },
  five: { gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' },
  cell: { position: 'relative', height: '230px', overflow: 'hidden', borderRadius: '12px' },
  label: {
    position: 'absolute',
    insetInlineStart: '10px',
    insetBlockEnd: '8px',
    fontSize: '11px',
    color: 'white',
    textShadow: '0 1px 2px rgb(0 0 0 / 0.7)',
  },
  full: { position: 'relative', height: '100vh' },
});

const PALETTES = Object.keys(GRADIENT_PALETTES) as GradientPaletteName[];

const meta = {
  title: 'Foundations/Shader Gradient',
  component: ShaderGradient,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof ShaderGradient>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The ten surfaces on one shape and palette. */
export const Surfaces: Story = {
  args: { shape: 'ribbon', palette: 'analogous' },
  render: (args) => (
    <div {...stylex.props(styles.grid, styles.five)}>
      {GRADIENT_SURFACES.map((surface) => (
        <div key={surface} {...stylex.props(styles.cell)}>
          <ShaderGradient {...args} surface={surface} />
          <span {...stylex.props(styles.label)}>{surface}</span>
        </div>
      ))}
    </div>
  ),
};

/** Every shape in every palette, without a texture. */
export const ShapesAndPalettes: Story = {
  args: { surface: 'clean' },
  render: (args) => (
    <div {...stylex.props(styles.grid, styles.five)}>
      {PALETTES.flatMap((palette) =>
        GRADIENT_SHAPES.map((shape) => (
          <div key={`${palette}-${shape}`} {...stylex.props(styles.cell)}>
            <ShaderGradient {...args} palette={palette} shape={shape} />
            <span {...stylex.props(styles.label)}>
              {palette} · {shape}
            </span>
          </div>
        ))
      )}
    </div>
  ),
};

export const Playground: Story = {
  args: { shape: 'ribbon', surface: 'silk', palette: 'analogous', paused: false },
  argTypes: {
    shape: { control: 'select', options: GRADIENT_SHAPES },
    surface: { control: 'select', options: GRADIENT_SURFACES },
    palette: { control: 'select', options: PALETTES },
  },
  render: (args) => (
    <div {...stylex.props(styles.full)}>
      <ShaderGradient {...args} />
    </div>
  ),
};

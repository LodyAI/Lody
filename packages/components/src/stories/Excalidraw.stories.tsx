import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { Suspense, useState } from 'react';
import { Spinner } from '@lody/ui/spinner';
import { Drawing } from '../plugins/builtins/excalidraw/drawing';
import { useResolvedTheme } from '../theme-provider';

const styles = stylex.create({ frame: { height: '100dvh' } });
const sample = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [
    {
      type: 'rectangle',
      id: 'start',
      x: 0,
      y: 0,
      width: 160,
      height: 90,
      backgroundColor: '#a5d8ff',
      fillStyle: 'solid',
    },
    {
      type: 'arrow',
      id: 'next',
      x: 180,
      y: 45,
      width: 100,
      height: 0,
      points: [
        [0, 0],
        [100, 0],
      ],
    },
    {
      type: 'diamond',
      id: 'end',
      x: 300,
      y: -25,
      width: 160,
      height: 140,
      backgroundColor: '#b2f2bb',
      fillStyle: 'solid',
    },
  ],
});

function Example({ readOnly = false }: { readOnly?: boolean }) {
  const [text, setText] = useState(sample);
  const theme = useResolvedTheme();
  return (
    <div {...stylex.props(styles.frame)}>
      <Suspense fallback={<Spinner size="small" />}>
        <Drawing theme={theme} text={text} onChange={readOnly ? undefined : setText} />
      </Suspense>
    </div>
  );
}

export default {
  title: 'Plugins/Excalidraw',
  component: Example,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Example>;

export const Editable: StoryObj<typeof Example> = {};
export const ReadOnly: StoryObj<typeof Example> = { args: { readOnly: true } };

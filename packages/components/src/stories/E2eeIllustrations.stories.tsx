import type { Meta, StoryObj } from '@storybook/react';
import { E2eeOtherScreenArt } from '../components/e2ee/e2ee-illustrations';

function Board() {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 40, padding: 32 }}>
      <E2eeOtherScreenArt showing="code" />
      <E2eeOtherScreenArt showing="allow" />
    </div>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/Illustrations',
  component: Board,
} satisfies Meta<typeof Board>;
export default meta;
type Story = StoryObj<typeof meta>;

export const All: Story = {};

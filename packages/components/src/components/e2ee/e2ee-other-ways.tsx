import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { Menu } from '@lody/ui/menu';
import { E2eeNamedButton } from './e2ee-named-button';

export type E2eeOtherWay = { label: string; onPress: () => void };

/** The ways on that most people do not need: one by its own name, more of them in a menu. */
export function E2eeOtherWays({
  ways,
  label,
  disabled,
  xstyle,
}: {
  ways: readonly E2eeOtherWay[];
  /** Names the menu. */
  label: string;
} & Pick<ComponentProps<typeof E2eeNamedButton>, 'disabled' | 'xstyle'>) {
  const [only] = ways;
  if (!only) return null;
  const look = { variant: 'ghost', size: 'medium', disabled, xstyle } as const;
  if (ways.length === 1)
    return (
      <E2eeNamedButton {...look} onClick={only.onPress}>
        {only.label}
      </E2eeNamedButton>
    );
  return (
    <Menu.Root>
      <Menu.Trigger
        disabled={disabled}
        render={<E2eeNamedButton {...look} data-testid="e2ee-other-ways" />}
      >
        {label}
        <ChevronDown size={14} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Content width="compact">
        {ways.map((way) => (
          <Menu.Item key={way.label} onClick={way.onPress}>
            {way.label}
          </Menu.Item>
        ))}
      </Menu.Content>
    </Menu.Root>
  );
}

import { ChevronDown, OctagonX, Power } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Tooltip } from '@lody/ui/tooltip';
import { themeSpace as appSpace } from '../../style/theme-scale.stylex';
import { Menu } from '@/ui/menu';

const DARK =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';
const s = stylex.create({
  group: { display: 'inline-flex', flexShrink: 0, alignItems: 'stretch' },
  noShrink: { flexShrink: 0 },
  lJoin: { borderTopRightRadius: 0, borderBottomRightRadius: 0 },
  rJoin: { borderTopLeftRadius: 0, borderBottomLeftRadius: 0 },
  rB: { borderLeftWidth: 1, borderLeftStyle: 'solid' },
  rC: { borderLeftColor: { default: 'rgb(0 0 0 / 0.1)', [DARK]: 'rgb(255 255 255 / 0.1)' } },
  pMini: { paddingInline: 4 },
  pSmall: { paddingInline: 6 },
  iconTrig: { width: appSpace[5], flexShrink: 0, paddingInline: 0 },
});

export type PreviewDisconnectButtonProps = {
  size: 'icon' | 'small' | 'mini';
  primaryLabel: string;
  menuAriaLabel: string;
  disconnectOnlyLabel: string;
  disconnectAndTerminateLabel?: string;
  disabled?: boolean;
  onDisconnectOnly: () => void;
  onDisconnectAndTerminate?: () => void;
  testId?: string;
};

const TOOLTIP_COLLISION_AVOIDANCE = {
  side: 'shift',
  align: 'shift',
  fallbackAxisSide: 'none',
} as const;

export function PreviewDisconnectButton(p: PreviewDisconnectButtonProps) {
  const showMenu = Boolean(p.onDisconnectAndTerminate && p.disconnectAndTerminateLabel);
  const isIcon = p.size === 'icon';
  const bp = isIcon
    ? { type: 'button' as const, disabled: p.disabled, variant: 'ghost' as const, icon: true }
    : {
        type: 'button' as const,
        disabled: p.disabled,
        variant: 'secondary' as const,
        size: p.size as 'mini' | 'small',
      };
  const btn = (
    <Button
      {...bp}
      aria-label={isIcon ? p.primaryLabel : undefined}
      data-testid={p.testId}
      xstyle={[isIcon && s.noShrink, showMenu && s.lJoin]}
      onClick={p.onDisconnectOnly}
    >
      {isIcon ? <Power size={16} aria-hidden /> : p.primaryLabel}
    </Button>
  );
  const primary = isIcon ? (
    <Tooltip.Root>
      <Tooltip.Trigger render={btn} />
      <Tooltip.Content side="top" collisionAvoidance={TOOLTIP_COLLISION_AVOIDANCE}>
        {p.primaryLabel}
      </Tooltip.Content>
    </Tooltip.Root>
  ) : (
    btn
  );
  if (!showMenu) return primary;
  const trigX = isIcon
    ? [s.rJoin, s.iconTrig]
    : [s.rJoin, s.rB, s.rC, p.size === 'mini' ? s.pMini : s.pSmall];
  const trig = (
    <Button
      {...bp}
      aria-label={p.menuAriaLabel}
      data-testid={p.testId ? `${p.testId}-menu` : undefined}
      xstyle={trigX}
    >
      <ChevronDown size={p.size === 'small' ? 14 : 12} aria-hidden />
    </Button>
  );
  return (
    <div {...stylex.props(s.group)} data-preview-disconnect-control="">
      {primary}
      <Menu.Root>
        <Menu.Trigger render={trig} />
        <Menu.Content align="end">
          <Menu.Item icon={<Power size={14} aria-hidden />} onClick={p.onDisconnectOnly}>
            {p.disconnectOnlyLabel}
          </Menu.Item>
          <Menu.Item
            tone="destructive"
            icon={<OctagonX size={14} aria-hidden />}
            onClick={p.onDisconnectAndTerminate}
          >
            {p.disconnectAndTerminateLabel}
          </Menu.Item>
        </Menu.Content>
      </Menu.Root>
    </div>
  );
}

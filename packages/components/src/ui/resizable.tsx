import * as React from 'react';
import { GripVerticalIcon } from 'lucide-react';
import * as ResizablePrimitive from 'react-resizable-panels';
import * as stylex from '@stylexjs/stylex';

import { withClassName } from '@/lib/stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../style/theme-scale.stylex';

const styles = stylex.create({
  group: {
    display: 'flex',
    height: '100%',
    width: '100%',
    flexDirection: { default: null, ':is([data-panel-group-direction="vertical"])': 'column' },
  },
  handle: {
    backgroundColor: themeColors.border,
    position: 'relative',
    display: 'flex',
    width: { default: '1px', ':is([data-panel-group-direction="vertical"])': '100%' },
    height: { default: null, ':is([data-panel-group-direction="vertical"])': '1px' },
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: { default: null, ':focus-visible': 'none' },
    outlineStyle: { default: null, ':focus-visible': 'none' },
    outline: {
      default: null,
      ':focus-visible': {
        default: null,
        '@media (forced-colors: active)': '2px solid transparent',
      },
    },
    outlineOffset: {
      default: null,
      ':focus-visible': { default: null, '@media (forced-colors: active)': '2px' },
    },
    '::after': {
      content: '""',
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: { default: '50%', ':is([data-panel-group-direction="vertical"])': 0 },
      width: { default: themeSpace[1], ':is([data-panel-group-direction="vertical"])': '100%' },
      height: { default: null, ':is([data-panel-group-direction="vertical"])': themeSpace[1] },
      translate: { default: '-50% 0', ':is([data-panel-group-direction="vertical"])': '0 -50%' },
    },
  },
  grip: {
    backgroundColor: themeColors.border,
    zIndex: 10,
    display: 'flex',
    height: themeSpace[4],
    width: themeSpace[3],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.xs,
    borderWidth: '1px',
    borderStyle: 'solid',
    rotate: {
      default: null,
      [stylex.when.ancestor(
        ':is([data-slot="resizable-handle"][data-panel-group-direction="vertical"])'
      )]: '90deg',
    },
  },
  glyph: { height: themeSpace[2.5], width: themeSpace[2.5] },
});

function ResizablePanelGroup({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelGroup>) {
  return (
    <ResizablePrimitive.PanelGroup
      data-slot="resizable-panel-group"
      {...withClassName(stylex.props(styles.group), className)}
      {...props}
    />
  );
}

const ResizablePanel = React.forwardRef<
  React.ElementRef<typeof ResizablePrimitive.Panel>,
  React.ComponentPropsWithoutRef<typeof ResizablePrimitive.Panel>
>(function ResizablePanel(props, ref) {
  return <ResizablePrimitive.Panel ref={ref} data-slot="resizable-panel" {...props} />;
});

function ResizableHandle({
  withHandle,
  xstyle,
  className,
  children,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelResizeHandle> & {
  /** Registry grip. Ignored when `children` supplies the handle's own visual. */
  withHandle?: boolean;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <ResizablePrimitive.PanelResizeHandle
      data-slot="resizable-handle"
      {...withClassName(stylex.props(stylex.defaultMarker(), styles.handle, xstyle), className)}
      {...props}
    >
      {children ??
        (withHandle && (
          <div {...stylex.props(styles.grip)}>
            <GripVerticalIcon {...stylex.props(styles.glyph)} />
          </div>
        ))}
    </ResizablePrimitive.PanelResizeHandle>
  );
}

export { ResizablePanelGroup, ResizablePanel, ResizableHandle };

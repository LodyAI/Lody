import type * as stylex from '@stylexjs/stylex';

export function withClassName(
  props: ReturnType<typeof stylex.props>,
  className?: string
): { className?: string; style?: ReturnType<typeof stylex.props>['style'] } {
  return {
    className: [props.className, className].filter(Boolean).join(' ') || undefined,
    style: props.style,
  };
}

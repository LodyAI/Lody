import {
  OptionSelector as PureOptionSelector,
  type OptionSelectorAppearance,
  type OptionSelectorOption,
  type OptionSelectorProps,
} from '@lody/views/composer/option-selector';
import { restoreComposerFocusAfterMenu } from '@/lib/menu-focus';

export type { OptionSelectorAppearance, OptionSelectorOption, OptionSelectorProps };

export function OptionSelector<TValue extends string | number = string>(
  props: Omit<OptionSelectorProps<TValue>, 'onRestoreFocusAfterClose'>
) {
  return <PureOptionSelector {...props} onRestoreFocusAfterClose={restoreComposerFocusAfterMenu} />;
}

import type { HTMLAttributes } from 'react';
import { useAtomValue } from 'jotai';
import type * as stylex from '@stylexjs/stylex';
import { ConversationColumnView } from '@lody/views/conversation/layout';

import { conversationWideModeAtom } from '@/atoms/settings';

/** One centered conversation column, synchronized with the full-width setting. */
export function ConversationColumn({
  xstyle,
  ...props
}: HTMLAttributes<HTMLDivElement> & { xstyle?: stylex.StyleXStyles }) {
  const wide = useAtomValue(conversationWideModeAtom);
  return <ConversationColumnView wide={wide} xstyle={xstyle} {...props} />;
}

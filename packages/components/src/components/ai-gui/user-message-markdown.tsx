import { sanitizeMessageTextSpans } from '@lody/shared';
import type { ExtraProps } from 'react-markdown';
import { userQuoteMarkdown } from '@/ui/mention/markdown-quotes';
import { MessageTextWithChips } from '@/components/mentions/message-text-chips';

type HastElement = NonNullable<ExtraProps['node']>;
type HastParent = Pick<HastElement, 'children'>;
export type UserMessageMarkdown = ReturnType<typeof prepareUserMessageMarkdown>;

/** Keep send-time rewrites opaque while parsing the surrounding Markdown. */
export function prepareUserMessageMarkdown({
  text,
  spans,
  truncated,
  ...chipProps
}: React.ComponentProps<typeof MessageTextWithChips> & { truncated: boolean }) {
  const resolved = sanitizeMessageTextSpans(text, spans) ?? [];
  let prefix = '\uE000';
  while (text.includes(prefix)) prefix += 'x';
  const suffix = '\uE001';
  const marker = new RegExp(`${prefix}(\\d+)${suffix}`, 'gu');

  let source = '';
  let cursor = 0;
  for (const [index, span] of resolved.entries()) {
    source += text.slice(cursor, span.start) + prefix + index + suffix;
    cursor = span.end;
  }
  source += text.slice(cursor);

  const rehypeChips = () => (tree: HastParent) => {
    const seen = new Set<number>();
    const restoreChips = (parent: HastParent): boolean => {
      let containsChip = false;
      parent.children = parent.children.flatMap((child): HastParent['children'] => {
        if (child.type === 'element') {
          const nestedChip = restoreChips(child);
          containsChip ||= nestedChip;
          if (child.tagName === 'a' && nestedChip) delete child.properties.href;
          return [child];
        }
        if (child.type !== 'text' || !child.value.includes(prefix)) return [child];

        const children: HastParent['children'] = [];
        let end = 0;
        for (const match of child.value.matchAll(marker)) {
          const chipIndex = Number(match[1]);
          if (!resolved[chipIndex]) continue;
          if (match.index > end) {
            children.push({ type: 'text', value: child.value.slice(end, match.index) });
          }
          children.push({
            type: 'element',
            tagName: 'span',
            properties: { dataUserMessageChip: chipIndex },
            children: [],
          });
          seen.add(chipIndex);
          containsChip = true;
          end = match.index + match[0].length;
        }
        if (end < child.value.length) {
          children.push({ type: 'text', value: child.value.slice(end) });
        }
        return children;
      });
      return containsChip;
    };
    restoreChips(tree);

    // A rewrite in a link destination, definition, or raw tag may be consumed
    // by parsing. In that case preserve the original text and chip behavior.
    if (seen.size !== resolved.length) {
      tree.children = [
        {
          type: 'element',
          tagName: 'span',
          properties: { dataUserMessageChip: -1 },
          children: [],
        },
      ];
    }

    if (truncated) {
      const disableLastLink = (parent: HastParent): void => {
        const child = parent.children.findLast(
          (node) => node.type !== 'text' || node.value.trim() !== ''
        );
        if (child?.type !== 'element') return;
        if (child.tagName === 'a') {
          delete child.properties.href;
          return;
        }
        disableLastLink(child);
      };
      disableLastLink(tree);
    }
  };

  function ChipSpan({ node, ...props }: React.ComponentPropsWithoutRef<'span'> & ExtraProps) {
    const index = node?.properties.dataUserMessageChip;
    if (index === -1) return <MessageTextWithChips {...chipProps} text={text} spans={resolved} />;
    const span = typeof index === 'number' ? resolved[index] : undefined;
    if (!span) return <span {...props} />;
    const raw = text.slice(span.start, span.end);
    return (
      <MessageTextWithChips
        {...chipProps}
        text={raw}
        spans={[{ ...span, start: 0, end: raw.length }]}
      />
    );
  }

  return { source: userQuoteMarkdown(source), rehypeChips, ChipSpan };
}

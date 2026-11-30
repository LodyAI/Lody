import type { ReplicaChangeFile } from '../landing-replica/types';

/** Files the session's primary PR touched, rendered by the PR and All Changes tabs. */
export const MOCK_CHANGE_FILES: ReplicaChangeFile[] = [
  {
    path: 'packages/components/src/components/ai-gui/view.tsx',
    add: 6,
    del: 1,
    oldText: `export function SessionChatStreamView(props: Props) {
  const listRef = useRef<VirtuosoHandle>(null);

  const clip = false;

  return <Virtuoso ref={listRef} data={props.items} />;
}
`,
    newText: `export function SessionChatStreamView(props: Props) {
  const listRef = useRef<VirtuosoHandle>(null);

  const clip = useSelectionHighlightClip(listRef);

  useEffect(() => {
    if (!clip) return;
    listRef.current?.autoscrollToBottom();
  }, [clip]);

  return <Virtuoso ref={listRef} data={props.items} />;
}
`,
  },
  {
    path: 'packages/components/src/ui/selection-highlight.ts',
    add: 5,
    del: 1,
    oldText: `export function useSelectionHighlightClip(ref: RefObject<HTMLElement>) {
  return false;
}
`,
    newText: `export function useSelectionHighlightClip(ref: RefObject<HTMLElement>) {
  const [clip, setClip] = useState(false);
  // clip the highlight to the visible viewport
  useLayoutEffect(() => observe(ref, setClip), [ref]);
  return clip;
}
`,
  },
];

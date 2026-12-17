import { useLayoutEffect, useRef, useState } from 'react';
import { Excalidraw, hashElementsVersion, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawInitialDataState, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import '@excalidraw/excalidraw/index.css';

type DrawingProps = Pick<ExcalidrawProps, 'theme' | 'langCode' | 'renderTopRightUI'> & {
  text: string;
  onChange?: (text: string) => void;
};

function readDrawing(text: string): ExcalidrawInitialDataState {
  if (!text.trim()) return { elements: [] };
  // Throw to the host's source-view fallback instead of overwriting a malformed drawing.
  let data: ExcalidrawInitialDataState;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Invalid Excalidraw JSON');
  }
  if (
    data?.type !== 'excalidraw' ||
    !Array.isArray(data.elements) ||
    data.elements.some((element) => !element?.type || element.type === 'iframe') ||
    Object.values(data.files ?? {}).some((file) => !file.dataURL.startsWith('data:image/'))
  ) {
    throw new Error('Invalid Excalidraw drawing');
  }
  const { viewBackgroundColor, gridModeEnabled, gridSize, gridStep } = data.appState ?? {};
  return {
    elements: data.elements,
    files: data.files,
    appState: { viewBackgroundColor, gridModeEnabled, gridSize, gridStep },
    scrollToContent: true,
  };
}

function Canvas({ text, onChange, renderTopRightUI, ...props }: DrawingProps) {
  const [initialData] = useState(() => readDrawing(text));
  const previous = useRef<string | undefined>(undefined);
  return (
    <Excalidraw
      {...props}
      initialData={initialData}
      viewModeEnabled={!onChange}
      handleKeyboardGlobally={false}
      validateEmbeddable={false}
      onLinkOpen={(_, event) => event.preventDefault()}
      UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false } }}
      renderTopRightUI={onChange ? renderTopRightUI : undefined}
      onChange={(elements, state, files) => {
        // A drag can generate dozens of intermediate scenes per second.
        if (state.cursorButton === 'down') return;
        // The first callback contains the restored scene. Panning, zoom and selection
        // also fire onChange, but don't affect the serialized drawing.
        const version = [
          hashElementsVersion(elements),
          state.viewBackgroundColor,
          state.gridModeEnabled,
          state.gridSize,
          state.gridStep,
          Object.keys(files).length,
        ].join('/');
        const before = previous.current;
        previous.current = version;
        if (onChange && before !== undefined && before !== version) {
          onChange(serializeAsJSON(elements, state, files, 'local'));
        }
      }}
    />
  );
}

export default function Drawing({ text, onChange, ...props }: DrawingProps) {
  // Preserve the canvas and undo history on local echoes. A new file revision
  // from the host (e.g. an agent edit) needs a fresh Excalidraw initialData.
  const emitted = useRef<string | undefined>(undefined);
  const [source, setSource] = useState({ text, revision: 0 });
  useLayoutEffect(() => {
    emitted.current = undefined;
  }, [text]);
  if (text !== source.text) {
    setSource({ text, revision: source.revision + (text === emitted.current ? 0 : 1) });
  }
  return (
    <Canvas
      {...props}
      key={source.revision}
      text={text}
      onChange={
        onChange &&
        ((next) => {
          emitted.current = next;
          onChange(next);
        })
      }
    />
  );
}

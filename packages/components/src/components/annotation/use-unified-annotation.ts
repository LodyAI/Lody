import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  AnnotationDocumentState,
  AnnotationMark,
  AnnotationPin,
  AnnotationTool,
  EraserSizeLevel,
} from './types';
import {
  clearAnnotationDraft,
  commitAnnotationMutation,
  getAnnotationDraft,
  hasUnsentAnnotationChanges,
  markAnnotationDraftExported,
  readPreferredAnnotationColor,
  readPreferredAnnotationTool,
  readPreferredEraserSize,
  redoAnnotationDraft,
  replaceAnnotationLiveSnapshot,
  savePreferredAnnotationColor,
  savePreferredAnnotationTool,
  savePreferredEraserSize,
  subscribeAnnotationDraft,
  undoAnnotationDraft,
} from './draft-store';

export interface UnifiedAnnotationController {
  readonly surfaceKey: string;
  readonly state: AnnotationDocumentState;
  readonly tool: AnnotationTool;
  readonly color: string;
  readonly eraserSize: EraserSizeLevel;
  readonly selectedMarkId: string | null;
  readonly activePinId: string | null;
  readonly hoveredPinId: string | null;
  readonly editingTextId: string | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly hasContent: boolean;
  readonly hasUnsentChanges: boolean;
  readonly setTool: (tool: AnnotationTool) => void;
  readonly setColor: (color: string) => void;
  readonly setEraserSize: (size: EraserSizeLevel) => void;
  readonly setSelectedMarkId: (id: string | null) => void;
  readonly setActivePinId: (id: string | null) => void;
  readonly setHoveredPinId: (id: string | null) => void;
  readonly setEditingTextId: (id: string | null) => void;
  readonly commitMarksAndPins: (
    updater: (current: {
      readonly marks: readonly AnnotationMark[];
      readonly pins: readonly AnnotationPin[];
    }) => {
      readonly marks: readonly AnnotationMark[];
      readonly pins: readonly AnnotationPin[];
    }
  ) => void;
  readonly replaceLiveMarks: (marks: readonly AnnotationMark[]) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly deleteSelectedOrClear: () => void;
  readonly clearAll: () => void;
  readonly markExported: () => void;
}

export function useUnifiedAnnotation(
  surfaceKey: string,
  options: { readonly initialTool?: AnnotationTool } = {}
): UnifiedAnnotationController {
  const state = useSyncExternalStore(
    useCallback((listener) => subscribeAnnotationDraft(surfaceKey, listener), [surfaceKey]),
    () => getAnnotationDraft(surfaceKey),
    () => getAnnotationDraft(surfaceKey)
  );

  const [tool, setToolState] = useState<AnnotationTool>(
    () => options.initialTool ?? readPreferredAnnotationTool()
  );
  const [color, setColorState] = useState<string>(() => readPreferredAnnotationColor());
  const [eraserSize, setEraserSizeState] = useState<EraserSizeLevel>(() =>
    readPreferredEraserSize()
  );
  const [selectedMarkId, setSelectedMarkId] = useState<string | null>(null);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [hoveredPinId, setHoveredPinId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);

  // Clear ephemeral selection handles when switching to another surfaceKey.
  useEffect(() => {
    setSelectedMarkId(null);
    setActivePinId(null);
    setHoveredPinId(null);
    setEditingTextId(null);
  }, [surfaceKey]);

  // Clear stale selection if the mark was deleted or undone.
  useEffect(() => {
    if (selectedMarkId && !state.marks.some((mark) => mark.id === selectedMarkId)) {
      setSelectedMarkId(null);
    }
  }, [selectedMarkId, state.marks]);

  useEffect(() => {
    if (activePinId && !state.pins.some((pin) => pin.id === activePinId)) {
      setActivePinId(null);
    }
  }, [activePinId, state.pins]);

  const setTool = useCallback((next: AnnotationTool) => {
    setToolState(next);
    savePreferredAnnotationTool(next);
    if (next !== 'select') setSelectedMarkId(null);
    if (next !== 'comment') setActivePinId(null);
    if (next !== 'text') setEditingTextId(null);
  }, []);

  const setColor = useCallback(
    (next: string) => {
      setColorState(next);
      savePreferredAnnotationColor(next);
      // Recolor the currently selected mark immediately when one is selected.
      if (selectedMarkId) {
        commitAnnotationMutation(surfaceKey, (current) => ({
          marks: current.marks.map((mark) =>
            mark.id === selectedMarkId ? { ...mark, color: next } : mark
          ),
          pins: current.pins,
        }));
      }
    },
    [selectedMarkId, surfaceKey]
  );

  const setEraserSize = useCallback((size: EraserSizeLevel) => {
    setEraserSizeState(size);
    savePreferredEraserSize(size);
  }, []);

  const commitMarksAndPins = useCallback(
    (
      updater: (current: {
        readonly marks: readonly AnnotationMark[];
        readonly pins: readonly AnnotationPin[];
      }) => {
        readonly marks: readonly AnnotationMark[];
        readonly pins: readonly AnnotationPin[];
      }
    ) => {
      commitAnnotationMutation(surfaceKey, updater);
    },
    [surfaceKey]
  );

  const replaceLiveMarks = useCallback(
    (marks: readonly AnnotationMark[]) => {
      const current = getAnnotationDraft(surfaceKey);
      replaceAnnotationLiveSnapshot(surfaceKey, { marks, pins: current.pins }, true);
    },
    [surfaceKey]
  );

  const undo = useCallback(() => {
    undoAnnotationDraft(surfaceKey);
  }, [surfaceKey]);

  const redo = useCallback(() => {
    redoAnnotationDraft(surfaceKey);
  }, [surfaceKey]);

  const clearAll = useCallback(() => {
    clearAnnotationDraft(surfaceKey);
    setSelectedMarkId(null);
    setActivePinId(null);
    setEditingTextId(null);
  }, [surfaceKey]);

  const deleteSelectedOrClear = useCallback(() => {
    if (selectedMarkId) {
      const targetId = selectedMarkId;
      commitAnnotationMutation(surfaceKey, (current) => ({
        marks: current.marks.filter((mark) => mark.id !== targetId),
        pins: current.pins,
      }));
      setSelectedMarkId(null);
      return;
    }
    if (activePinId) {
      const targetId = activePinId;
      commitAnnotationMutation(surfaceKey, (current) => ({
        marks: current.marks,
        pins: current.pins.filter((pin) => pin.id !== targetId),
      }));
      setActivePinId(null);
      return;
    }
    clearAll();
  }, [activePinId, clearAll, selectedMarkId, surfaceKey]);

  const markExported = useCallback(() => {
    markAnnotationDraftExported(surfaceKey);
  }, [surfaceKey]);

  const hasContent = state.marks.length > 0 || state.pins.length > 0;
  const hasUnsentChanges = hasUnsentAnnotationChanges(state);

  return {
    surfaceKey,
    state,
    tool,
    color,
    eraserSize,
    selectedMarkId,
    activePinId,
    hoveredPinId,
    editingTextId,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    hasContent,
    hasUnsentChanges,
    setTool,
    setColor,
    setEraserSize,
    setSelectedMarkId,
    setActivePinId,
    setHoveredPinId,
    setEditingTextId,
    commitMarksAndPins,
    replaceLiveMarks,
    undo,
    redo,
    deleteSelectedOrClear,
    clearAll,
    markExported,
  };
}

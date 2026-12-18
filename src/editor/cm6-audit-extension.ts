import { redoDepth, undoDepth } from "@codemirror/commands";
import { type Extension, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { isTrackedNoteExtension } from "../vault/tracked-files";

export interface AuditEditorHooks {
  getActiveMarkdownPath(): string | null;
  isSuppressed(vaultPath: string): boolean;
  onLiveEdit(vaultPath: string, currentContent: string): void;
  onGroupBoundary(vaultPath: string, closedContent: string, nextContent: string): void;
  onNativeUndo(vaultPath: string, beforeContent: string, afterContent: string): void;
  onNativeRedo(vaultPath: string, afterContent: string): void;
  onCursorActivity?(vaultPath: string): void;
  /**
   * Mudança no documento sem `userEvent` (ex.: o Obsidian recarregando a nota após uma escrita externa
   * ou outro plugin editando). Quando ausente, é tratada como `onLiveEdit`.
   */
  onProgrammaticEdit?(vaultPath: string, currentContent: string): void;
}

export function replaceEditorContent(view: EditorView, content: string): void {
  const prevLen = view.state.doc.length;
  const head = Math.min(view.state.selection.main.head, content.length);
  view.dispatch({
    changes: { from: 0, to: prevLen, insert: content },
    selection: { anchor: head },
    annotations: Transaction.addToHistory.of(false),
  });
}

export function createAuditEditorExtension(hooks: AuditEditorHooks): Extension[] {
  const updateListener = EditorView.updateListener.of((update) => {
    const infoFile = update.state.field(editorInfoField, false)?.file;
    const path =
      infoFile && isTrackedNoteExtension(infoFile.extension)
        ? infoFile.path
        : hooks.getActiveMarkdownPath();
    if (!path || hooks.isSuppressed(path)) return;

    if (!update.docChanged) {
      if (update.selectionSet) {
        hooks.onCursorActivity?.(path);
      }
      return;
    }

    const prevUndoDepth = undoDepth(update.startState);
    const nextUndoDepth = undoDepth(update.state);
    const prevRedoDepth = redoDepth(update.startState);
    const nextRedoDepth = redoDepth(update.state);

    const isUndo =
      update.transactions.some((tr) => tr.isUserEvent("undo")) ||
      (nextUndoDepth < prevUndoDepth && nextRedoDepth > prevRedoDepth);
    const isRedo =
      update.transactions.some((tr) => tr.isUserEvent("redo")) ||
      (nextRedoDepth < prevRedoDepth && nextUndoDepth > prevUndoDepth);
    const nextContent = update.state.doc.toString();

    if (isUndo) {
      hooks.onNativeUndo(path, update.startState.doc.toString(), nextContent);
      return;
    }

    if (isRedo) {
      hooks.onNativeRedo(path, nextContent);
      return;
    }

    const fromUser = update.transactions.some(
      (tr) => tr.annotation(Transaction.userEvent) !== undefined
    );
    if (!fromUser && hooks.onProgrammaticEdit) {
      hooks.onProgrammaticEdit(path, nextContent);
      return;
    }

    if (nextUndoDepth > prevUndoDepth) {
      // O CodeMirror fechou o grupo anterior de Ctrl+Z e iniciou um novo
      hooks.onGroupBoundary(path, update.startState.doc.toString(), nextContent);
    } else {
      hooks.onLiveEdit(path, nextContent);
    }
  });

  return [updateListener];
}

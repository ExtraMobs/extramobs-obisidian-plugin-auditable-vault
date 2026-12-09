import { undoDepth } from "@codemirror/commands";
import { type Extension, Prec, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

export interface AuditEditorHooks {
  getActiveMarkdownPath(): string | null;
  isSuppressed(vaultPath: string): boolean;
  onLiveEdit(vaultPath: string, currentContent: string): void;
  onGroupBoundary(vaultPath: string, closedContent: string, nextContent: string): void;
  onUndo(vaultPath: string, view: EditorView): void;
  onRedo(vaultPath: string, view: EditorView): void;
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
    if (!update.docChanged) return;
    if (update.transactions.some((tr) => tr.isUserEvent("undo") || tr.isUserEvent("redo"))) return;

    const path = hooks.getActiveMarkdownPath();
    if (!path || hooks.isSuppressed(path)) return;

    const prevDepth = undoDepth(update.startState);
    const nextDepth = undoDepth(update.state);
    const nextContent = update.state.doc.toString();

    if (nextDepth > prevDepth) {
      // O CodeMirror fechou o grupo anterior de Ctrl+Z e iniciou um novo
      hooks.onGroupBoundary(path, update.startState.doc.toString(), nextContent);
    } else {
      hooks.onLiveEdit(path, nextContent);
    }
  });

  const auditKeymap = Prec.highest(
    keymap.of([
      {
        key: "Mod-z",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          hooks.onUndo(path, view);
          return true;
        },
      },
      {
        key: "Mod-y",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          hooks.onRedo(path, view);
          return true;
        },
      },
      {
        key: "Mod-Shift-z",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          hooks.onRedo(path, view);
          return true;
        },
      },
    ])
  );

  return [updateListener, auditKeymap];
}

import { undoDepth } from "@codemirror/commands";
import { type Extension, Prec, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

export interface AuditEditorHooks {
  getActiveMarkdownPath(): string | null;
  isSuppressed(vaultPath: string): boolean;
  getIdleFlushMs(): number;
  onLiveEdit(vaultPath: string, currentContent: string): void;
  onGroupBoundary(vaultPath: string, closedContent: string, nextContent: string): void;
  onIdleSeal(vaultPath: string, currentContent: string): void;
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
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimer = (path: string) => {
    const existing = idleTimers.get(path);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleTimers.delete(path);
    }
  };

  const updateListener = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;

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

    clearTimer(path);
    const delay = Math.max(300, hooks.getIdleFlushMs());
    const timer = setTimeout(() => {
      idleTimers.delete(path);
      if (!hooks.isSuppressed(path)) {
        hooks.onIdleSeal(path, update.view.state.doc.toString());
      }
    }, delay);
    idleTimers.set(path, timer);
  });

  const auditKeymap = Prec.highest(
    keymap.of([
      {
        key: "Mod-z",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          clearTimer(path);
          hooks.onUndo(path, view);
          return true;
        },
      },
      {
        key: "Mod-y",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          clearTimer(path);
          hooks.onRedo(path, view);
          return true;
        },
      },
      {
        key: "Mod-Shift-z",
        run: (view) => {
          const path = hooks.getActiveMarkdownPath();
          if (!path) return false;
          clearTimer(path);
          hooks.onRedo(path, view);
          return true;
        },
      },
    ])
  );

  return [updateListener, auditKeymap];
}

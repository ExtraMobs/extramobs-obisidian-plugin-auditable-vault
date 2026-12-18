import type { EditorView } from "@codemirror/view";
import { type App, MarkdownView, TFile } from "obsidian";
import { isTrackedNoteExtension } from "../vault/tracked-files";

/** Arquivo do vault com histórico (regra em `vault/tracked-files`). */
export function isTrackedNoteFile(file: unknown): file is TFile {
  return file instanceof TFile && isTrackedNoteExtension(file.extension);
}

export function getActiveMarkdownFile(app: App): TFile | null {
  const view = app.workspace.getActiveViewOfType(MarkdownView);
  return view && isTrackedNoteFile(view.file) ? view.file : null;
}

/** Editor CodeMirror 6 por trás de uma view Markdown (API interna do Obsidian). */
export function getCmView(mdView: MarkdownView): EditorView | null {
  const editor = mdView.editor as unknown as { cm?: EditorView };
  return editor?.cm ?? null;
}

/** View Markdown que está mostrando a nota, em qualquer aba. */
export function findMarkdownView(app: App, vaultPath: string): MarkdownView | null {
  const leaf = app.workspace
    .getLeavesOfType("markdown")
    .find((l) => l.view instanceof MarkdownView && l.view.file?.path === vaultPath);
  return leaf?.view instanceof MarkdownView ? leaf.view : null;
}

export function isOpenInEditor(app: App, vaultPath: string): boolean {
  return findMarkdownView(app, vaultPath) !== null;
}

/** Conteúdo atual da nota: o do editor se ela estiver ativa (pode ainda não estar salvo), senão o do disco. */
export async function readCurrentNoteContent(app: App, file: TFile): Promise<string> {
  const activeView = app.workspace.getActiveViewOfType(MarkdownView);
  if (activeView?.file?.path === file.path) {
    return activeView.editor.getValue();
  }
  return app.vault.read(file);
}

export async function diskHasContent(app: App, vaultPath: string, content: string): Promise<boolean> {
  const file = app.vault.getAbstractFileByPath(vaultPath);
  return isTrackedNoteFile(file) && (await app.vault.read(file)) === content;
}

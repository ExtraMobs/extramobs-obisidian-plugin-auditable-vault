/**
 * Regra única de quais arquivos do vault têm histórico. Mudar aqui estende o rastreamento
 * (ex.: mídias) no plugin inteiro: eventos, editor, árvore Git e materialização.
 */
const TRACKED_NOTE_EXTENSIONS = new Set(["md"]);

export function isTrackedNoteExtension(extension: string): boolean {
  return TRACKED_NOTE_EXTENSIONS.has(extension.toLowerCase());
}

export function isTrackedNotePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot !== -1 && dot > path.lastIndexOf("/") && isTrackedNoteExtension(path.slice(dot + 1));
}

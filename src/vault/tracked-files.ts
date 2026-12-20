/**
 * Regra única de quais arquivos do vault têm histórico: notas `.md` (conteúdo na árvore Git)
 * e mídias (só um ponteiro na árvore; o conteúdo viaja pelo CID, ver `src/media/`).
 * Mídia só entra no histórico quando alguma nota a cita (decidido em `src/media/`).
 */
const TRACKED_NOTE_EXTENSIONS = new Set(["md"]);

export function isTrackedNoteExtension(extension: string): boolean {
  return TRACKED_NOTE_EXTENSIONS.has(extension.toLowerCase());
}

function extensionOf(path: string): string | null {
  const dot = path.lastIndexOf(".");
  return dot !== -1 && dot > path.lastIndexOf("/") ? path.slice(dot + 1) : null;
}

export function isTrackedNotePath(path: string): boolean {
  const ext = extensionOf(path);
  return ext !== null && isTrackedNoteExtension(ext);
}

/**
 * Mídia candidata: arquivo com extensão que não é nota, fora de arquivos e pastas ocultos
 * (`.obsidian`, `.trash`, e o marcador de exclusão `.deleted` da árvore Git).
 */
export function isMediaPath(path: string): boolean {
  const ext = extensionOf(path);
  return ext !== null && !isTrackedNoteExtension(ext) && !path.split("/").some((part) => part.startsWith("."));
}

/** Arquivo que pode ter histórico na árvore Git: nota ou ponteiro de mídia. */
export function isTrackedHistoryPath(path: string): boolean {
  return isTrackedNotePath(path) || isMediaPath(path);
}

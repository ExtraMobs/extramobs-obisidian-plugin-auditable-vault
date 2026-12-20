/**
 * Ponteiro de mídia guardado na árvore Git no lugar do arquivo (como no Git LFS).
 * O conteúdo viaja pela cadeia pelo CID do manifesto cifrado; o hash é a chave de decifragem.
 */
export interface MediaPointer {
  manifestCid: string;
  sha256Hex: string;
  size: number;
}

const HEADER = "extramobs-media v1";

export function formatMediaPointer(pointer: MediaPointer): string {
  return `${HEADER}\ncid ${pointer.manifestCid}\nsha256 ${pointer.sha256Hex}\nsize ${pointer.size}\n`;
}

export function parseMediaPointer(text: string): MediaPointer | null {
  const lines = text.split("\n");
  if (lines[0] !== HEADER) return null;
  const fields = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const space = line.indexOf(" ");
    if (space > 0) fields.set(line.slice(0, space), line.slice(space + 1));
  }
  const manifestCid = fields.get("cid") ?? "";
  const sha256Hex = (fields.get("sha256") ?? "").toLowerCase();
  const size = Number(fields.get("size"));
  if (!/^b[a-z2-7]+$/.test(manifestCid) || !/^[0-9a-f]{64}$/.test(sha256Hex) || !Number.isSafeInteger(size) || size < 0) {
    return null;
  }
  return { manifestCid, sha256Hex, size };
}

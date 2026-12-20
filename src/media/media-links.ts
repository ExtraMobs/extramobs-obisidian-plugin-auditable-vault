/**
 * Resolve o link de uma nota para uma mídia que ainda não está no cofre (o Obsidian só resolve
 * links para arquivos que existem). Segue a mesma ordem do Obsidian: caminho relativo à pasta da nota,
 * caminho a partir da raiz e, por fim, o arquivo com esse nome em qualquer pasta (o de caminho mais curto).
 */
export function resolveMediaLink(linkpath: string, sourcePath: string, candidates: Iterable<string>): string | null {
  const link = decodeLink(linkpath).replace(/^\.?\//, "");
  if (!link) return null;
  const all = Array.from(candidates);
  const lower = (p: string) => p.toLowerCase();

  const folder = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")) : "";
  const relative = normalizeDots(folder ? `${folder}/${link}` : link);
  for (const target of [relative, normalizeDots(link)]) {
    const hit = all.find((p) => lower(p) === lower(target));
    if (hit) return hit;
  }

  const bySuffix = all
    .filter((p) => lower(p) === lower(link) || lower(p).endsWith(`/${lower(link)}`))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return bySuffix[0] ?? null;
}

function decodeLink(linkpath: string): string {
  const withoutSubpath = linkpath.split("#")[0].split("|")[0].trim();
  try {
    return decodeURIComponent(withoutSubpath);
  } catch {
    return withoutSubpath;
  }
}

function normalizeDots(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

import type { App } from "obsidian";

export type ExternalFileSyncMode = "auto" | "on" | "off";

const CLOUD_FOLDER_PATTERNS: Array<[RegExp, string]> = [
  [/Mobile Documents|iCloud/i, "iCloud"],
  [/Dropbox/i, "Dropbox"],
  [/OneDrive/i, "OneDrive"],
  [/Google ?Drive|GoogleDrive/i, "Google Drive"],
];

/**
 * Detecta, só por leitura e de forma aproximada, se este vault já é sincronizado por outro serviço.
 * Nunca altera nem desativa o serviço detectado. Retorna o nome exibido ou `null`.
 */
export async function detectExternalFileSync(app: App): Promise<string | null> {
  try {
    const internal = (
      app as unknown as {
        internalPlugins?: { getEnabledPluginById?: (id: string) => { vaultId?: unknown } | null };
      }
    ).internalPlugins;
    // O plugin núcleo Sync vem ligado por padrão; só conta se estiver vinculado a um cofre remoto
    if (internal?.getEnabledPluginById?.("sync")?.vaultId) return "Obsidian Sync";
  } catch {
    // API interna indisponível nesta versão: segue com as outras pistas
  }

  const adapter = app.vault.adapter as typeof app.vault.adapter & {
    basePath?: string;
    getBasePath?: () => string;
  };
  if (await adapter.exists(".stfolder").catch(() => false)) return "Syncthing";

  let basePath = "";
  try {
    basePath = adapter.getBasePath?.() ?? adapter.basePath ?? "";
  } catch {
    basePath = adapter.basePath ?? "";
  }
  for (const [pattern, name] of CLOUD_FOLDER_PATTERNS) {
    if (pattern.test(basePath)) return name;
  }

  if (await adapter.exists(".git").catch(() => false)) return "Git";
  return null;
}

export function isExternalFileSyncActive(mode: ExternalFileSyncMode, detected: string | null): boolean {
  return mode === "on" || (mode === "auto" && detected !== null);
}

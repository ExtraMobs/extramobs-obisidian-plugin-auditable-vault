import { App, Notice, TFile } from "obsidian";
import { normalizeVaultPath } from "../git/branch-naming";
import { formatCommitMessage } from "../git/commit-message";
import type { DiskGitEngine, MaterializedVaultFile } from "../git/disk-git-engine";
import { dirnamePosix } from "../git/storage-adapter";
import { isMediaPath } from "../vault/tracked-files";
import type { AuditController } from "./audit-controller";

const DEFAULT_CAR_EXPORT_FILENAME = "auditable-vault-export.car";

interface SaveFilePickerWindow {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: ArrayBuffer) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

export interface MaterializeOptions {
  /**
   * `false` quando as notas chegam por outro sincronizador: não cria nem altera arquivos,
   * só acompanha o cursor das notas cujo disco já tem o conteúdo do histórico.
   */
  writeFiles?: boolean;
}

/** Mídias não viram arquivo pelo materializador (o histórico só tem o ponteiro): ficam com o coordenador de mídias. */
export interface MaterializerMediaHooks {
  onRemoteMedia(items: MaterializedVaultFile[]): void;
  beforeRemoteDelete(vaultPath: string): Promise<void>;
}

export interface MaterializeResult {
  createdCount: number;
  updatedCount: number;
  conflicts: string[];
  updatedFiles?: Array<{ vaultPath: string; content: string }>;
}

/**
 * Responsável por materializar no vault do Obsidian as notas `.md` ativas
 * do repositório Git/IPLD e por exportar/importar arquivos `.car` via diálogo nativo do SO.
 */
export class VaultNoteMaterializer {
  constructor(
    private readonly app: App,
    private readonly engine: DiskGitEngine,
    private readonly controller: AuditController,
    private readonly media: MaterializerMediaHooks | null = null
  ) {}

  /** Separa as mídias (entregues ao coordenador, se as notas forem gravadas) das notas. */
  private splitMedia(files: MaterializedVaultFile[], options?: MaterializeOptions): MaterializedVaultFile[] {
    const media = files.filter((f) => isMediaPath(f.vaultPath));
    if (media.length > 0 && options?.writeFiles !== false) this.media?.onRemoteMedia(media);
    return files.filter((f) => !isMediaPath(f.vaultPath));
  }

  async materializeActiveFiles(
    preferredDeviceIpns?: string | null,
    options?: MaterializeOptions
  ): Promise<MaterializeResult> {
    const activeFiles = this.splitMedia(await this.engine.collectActiveVaultFiles(preferredDeviceIpns), options);
    let createdCount = 0;
    let updatedCount = 0;
    const conflicts: string[] = [];
    const updatedFiles: Array<{ vaultPath: string; content: string }> = [];

    for (const item of activeFiles) {
      const outcome = await this.materializeItem(item, preferredDeviceIpns, options);
      if (outcome.created) {
        createdCount++;
        updatedFiles.push({ vaultPath: item.vaultPath, content: item.content });
      }
      if (outcome.updated) {
        updatedCount++;
        updatedFiles.push({ vaultPath: item.vaultPath, content: item.content });
      }
      if (outcome.conflict) conflicts.push(item.vaultPath);
    }

    return { createdCount, updatedCount, conflicts, updatedFiles };
  }

  async materializeSingleFile(
    vaultPath: string,
    preferredDeviceIpns?: string | null,
    options?: MaterializeOptions
  ): Promise<MaterializeResult & { updatedContent?: string }> {
    const target = normalizeVaultPath(vaultPath);
    const activeFiles = await this.engine.collectActiveVaultFiles(preferredDeviceIpns);
    const found = activeFiles.find((f) => normalizeVaultPath(f.vaultPath) === target);
    const item = found ? this.splitMedia([found], options)[0] : undefined;
    if (!item) {
      return { createdCount: 0, updatedCount: 0, conflicts: [], updatedFiles: [] };
    }

    const outcome = await this.materializeItem(item, preferredDeviceIpns, options);
    const changed = outcome.updated || outcome.created;
    return {
      createdCount: outcome.created ? 1 : 0,
      updatedCount: outcome.updated ? 1 : 0,
      conflicts: outcome.conflict ? [item.vaultPath] : [],
      updatedFiles: changed ? [{ vaultPath: item.vaultPath, content: item.content }] : [],
      updatedContent: changed ? item.content : undefined,
    };
  }

  async deleteVaultFiles(vaultPaths: string[]): Promise<number> {
    const seen = new Set<string>();
    let deletedCount = 0;

    for (const rawPath of vaultPaths) {
      const vaultPath = normalizeVaultPath(rawPath);
      if (!vaultPath || seen.has(vaultPath)) continue;
      seen.add(vaultPath);

      await this.media?.beforeRemoteDelete(vaultPath);
      await this.controller.withSuppressed(vaultPath, async () => {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        if (existing instanceof TFile) {
          await this.app.fileManager.trashFile(existing);
          deletedCount++;
        }
      });
      await this.controller.clearTrackedState(vaultPath);
    }

    return deletedCount;
  }

  private async materializeItem(
    item: MaterializedVaultFile,
    preferredDeviceIpns?: string | null,
    options?: MaterializeOptions
  ): Promise<{ created: boolean; updated: boolean; conflict: boolean }> {
    if (options?.writeFiles === false) {
      await this.followCursorWithoutWriting(item);
      return { created: false, updated: false, conflict: false };
    }

    let created = false;
    let updated = false;
    let conflict = false;

    await this.controller.withSuppressed(item.vaultPath, async () => {
      await this.ensureVaultFoldersForFile(item.vaultPath);
      const existing = this.app.vault.getAbstractFileByPath(item.vaultPath);

      if (existing instanceof TFile) {
        if (
          this.controller.getCursorCommitSha(item.vaultPath) === item.commitSha ||
          this.controller.isEditingActive(item.vaultPath)
        ) {
          return;
        }
        const current = await this.app.vault.read(existing);
        if (current !== item.content) {
          if (item.hasOtherDeviceVersions) {
            // Conflito offline entre dispositivos: mantém o .md local intacto; remoto fica na branch <IPNS>/...
            conflict = true;
            return;
          }

          const targetIpns = preferredDeviceIpns ?? this.engine.getDeviceIpns();
          const localBranches = await this.engine
            .getRefStore()
            .listDeviceBranches(item.vaultPath, targetIpns);
          if (localBranches.length === 0 && !this.controller.hasCursor(item.vaultPath)) {
            // Arquivo pré-existente no cofre ainda não rastreado: registra a versão local e preserva o .md intacto
            const res = await this.engine.commitFile(
              item.vaultPath,
              current,
              formatCommitMessage("init", "note_created", item.vaultPath)
            );
            await this.engine.setEditPointer(item.vaultPath, res.branchName, res.commitSha);
            conflict = true;
            return;
          }

          await this.app.vault.modify(existing, item.content);
          updated = true;
        }
      } else if (!existing) {
        await this.app.vault.create(item.vaultPath, item.content);
        created = true;
      }
    });

    if (!conflict) {
      if (created || updated) {
        await this.controller.syncExternalCursor(
          item.vaultPath,
          item.branchName,
          item.commitSha,
          item.content
        );
      } else {
        const state = await this.controller.getFileAuditState(item.vaultPath);
        if (state.activeCommitSha !== item.commitSha) {
          await this.controller.syncExternalCursor(
            item.vaultPath,
            item.branchName,
            item.commitSha,
            item.content
          );
        } else {
          await this.controller.ensureFileTracked(item.vaultPath, item.content);
        }
      }
    }

    return { created, updated, conflict };
  }

  private async followCursorWithoutWriting(item: MaterializedVaultFile): Promise<void> {
    const existing = this.app.vault.getAbstractFileByPath(item.vaultPath);
    if (!(existing instanceof TFile) || this.controller.isEditingActive(item.vaultPath)) return;
    if (this.controller.getCursorCommitSha(item.vaultPath) === item.commitSha) return;
    if ((await this.app.vault.read(existing)) !== item.content) return;
    await this.controller.syncExternalCursor(item.vaultPath, item.branchName, item.commitSha, item.content);
  }

  async exportCarWithNativePicker(): Promise<void> {
    const carBytes = await this.engine.exportCar();
    const arrayBuffer = carBytes.buffer.slice(
      carBytes.byteOffset,
      carBytes.byteOffset + carBytes.byteLength
    ) as ArrayBuffer;
    const rootCid = await this.engine.getRootCidString();
    const kb = Math.max(1, Math.round(carBytes.byteLength / 1024));

    const pickerWindow = window as unknown as SaveFilePickerWindow;
    if (typeof pickerWindow.showSaveFilePicker === "function") {
      try {
        const handle = await pickerWindow.showSaveFilePicker({
          suggestedName: DEFAULT_CAR_EXPORT_FILENAME,
          types: [
            {
              description: "IPLD CAR Archive",
              accept: { "application/vnd.ipld.car": [".car"] },
            },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(arrayBuffer);
        await writable.close();
        new Notice(`Pacote IPLD exportado (${kb} KB)${rootCid ? ` | CID: ${rootCid}` : ""}`);
        return;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
      }
    }

    const blob = new Blob([arrayBuffer], { type: "application/vnd.ipld.car" });
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        const file = new File([blob], DEFAULT_CAR_EXPORT_FILENAME, {
          type: "application/vnd.ipld.car",
        });
        const nav = navigator as Navigator & {
          canShare?: (data: { files?: File[] }) => boolean;
        };
        if (!nav.canShare || nav.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: DEFAULT_CAR_EXPORT_FILENAME,
          });
          new Notice(`Pacote IPLD compartilhado (${kb} KB)${rootCid ? ` | CID: ${rootCid}` : ""}`);
          return;
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
      }
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = DEFAULT_CAR_EXPORT_FILENAME;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    new Notice(
      `Download iniciado: ${DEFAULT_CAR_EXPORT_FILENAME} (${kb} KB)${rootCid ? ` | CID: ${rootCid}` : ""}`
    );
  }

  importCarWithNativePicker(preferredDeviceIpns?: string | null): void {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".car,application/octet-stream";
    input.style.display = "none";

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener("change", () => {
      const selected = input.files?.[0];
      cleanup();
      if (!selected) return;
      void selected.arrayBuffer().then((buf) => {
        return this.runCarImportBytes(
          new Uint8Array(buf),
          selected.name,
          preferredDeviceIpns
        );
      });
    });

    input.addEventListener("cancel", cleanup);
    document.body.appendChild(input);
    input.click();
  }

  async clearAllMarkdownFiles(): Promise<number> {
    const files = this.app.vault.getMarkdownFiles();
    let deletedCount = 0;
    for (const file of files) {
      try {
        await this.controller.withSuppressed(file.path, async () => {
          await this.app.fileManager.trashFile(file);
        });
        deletedCount++;
      } catch {
        // ignore individual file deletion failure
      }
    }
    return deletedCount;
  }

  private async runCarImportBytes(
    carBytes: Uint8Array,
    sourceName: string,
    preferredDeviceIpns?: string | null
  ): Promise<void> {
    try {
      const importRes = await this.engine.importCar(carBytes);
      const deletedPaths = importRes.deletedPaths ?? [];
      const deletedCount =
        deletedPaths.length > 0 ? await this.deleteVaultFiles(deletedPaths) : 0;
      const mat = await this.materializeActiveFiles(preferredDeviceIpns);
      const bifurcated = importRes.mergedRefs.bifurcated.length;
      const deleteHint = deletedCount > 0 ? `, ${deletedCount} excluída(s)` : "";
      const conflictHint =
        mat.conflicts.length > 0
          ? ` | ${mat.conflicts.length} conflito(s) preservado(s) no histórico (Ctrl+Shift+H)`
          : "";

      new Notice(
        `${sourceName} importado (${importRes.blocksImported} blocos novos): ${mat.createdCount} criada(s), ${mat.updatedCount} atualizada(s)${deleteHint}${bifurcated > 0 ? `, ${bifurcated} bifurcação(ões)` : ""}${conflictHint}.`
      );
    } catch (err) {
      console.error("Falha ao importar pacote CAR:", err);
      new Notice("Erro ao importar pacote IPLD (.car). Veja o console para detalhes.");
    }
  }

  private async ensureVaultFoldersForFile(vaultPath: string): Promise<void> {
    const dir = dirnamePosix(vaultPath);
    if (!dir) return;

    let current = "";
    for (const part of dir.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(current))) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // ignore concurrent folder creation
        }
      }
    }
  }
}

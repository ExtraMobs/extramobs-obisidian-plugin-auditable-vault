import { type App, Notice, TFile } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { DiskGitEngine, MaterializedVaultFile } from "../git/disk-git-engine";
import { dirnamePosix } from "../git/storage-adapter";
import type { MediaDownloadMode } from "../settings/settings-model";
import { isMediaPath, isTrackedNotePath } from "../vault/tracked-files";
import { resolveMediaLink } from "./media-links";
import type { ActivePointer, MediaService, MediaVaultAccess } from "./media-service";

/** Acesso ao cofre para as mídias: lê pelo adaptador (inclui arquivos ainda não indexados) e grava sem disparar o histórico. */
export function createObsidianMediaVault(app: App, controller: AuditController): MediaVaultAccess {
  const adapter = app.vault.adapter;
  return {
    async readBinary(vaultPath) {
      if (!(await adapter.exists(vaultPath))) return null;
      return new Uint8Array(await adapter.readBinary(vaultPath));
    },
    async stat(vaultPath) {
      const st = await adapter.stat(vaultPath);
      return st && st.type === "file" ? { size: st.size, mtime: st.mtime } : null;
    },
    async writeBinary(vaultPath, bytes) {
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      await controller.withSuppressed(vaultPath, async () => {
        const dir = dirnamePosix(vaultPath);
        if (dir && !(await adapter.exists(dir))) await app.vault.createFolder(dir).catch(() => {});
        const existing = app.vault.getAbstractFileByPath(vaultPath);
        if (existing instanceof TFile) await app.vault.modifyBinary(existing, data);
        else await app.vault.createBinary(vaultPath, data);
      });
    },
  };
}

export interface MediaCoordinatorDeps {
  app: App;
  engine: DiskGitEngine;
  controller: AuditController;
  media: MediaService;
  getDownloadMode: () => MediaDownloadMode;
}

/**
 * Liga as mídias ao Obsidian: decide quais entram no histórico (as citadas por notas), acompanha
 * mudanças, renomeações e exclusões, e baixa as que faltam (ao abrir a nota ou todas, conforme a configuração).
 */
export class MediaCoordinator {
  private pointerCache: { epoch: number; map: Map<string, ActivePointer> } | null = null;
  private readonly warnedUnavailable = new Set<string>();
  private background: Promise<void> = Promise.resolve();

  constructor(private readonly deps: MediaCoordinatorDeps) {}

  private get app(): App {
    return this.deps.app;
  }

  /** Mídias existentes que alguma nota cita (índice de links do Obsidian). */
  referencedMediaPaths(): Set<string> {
    const result = new Set<string>();
    for (const [source, targets] of Object.entries(this.app.metadataCache.resolvedLinks)) {
      if (!isTrackedNotePath(source)) continue;
      for (const target of Object.keys(targets)) {
        if (isMediaPath(target)) result.add(target);
      }
    }
    return result;
  }

  /** Registra as mídias citadas que ainda não estão no histórico ou mudaram (varredura completa). */
  async trackReferenced(): Promise<void> {
    await this.deps.media.trackIfChanged(this.referencedMediaPaths());
  }

  /** Uma nota teve os links resolvidos: registra só as mídias que ela cita (barato a cada edição). */
  handleNoteResolved(note: TFile): void {
    if (!isTrackedNotePath(note.path)) return;
    const targets = Object.keys(this.app.metadataCache.resolvedLinks[note.path] ?? {}).filter(isMediaPath);
    if (targets.length > 0) void this.deps.media.trackIfChanged(targets);
  }

  handleModify(file: unknown): void {
    if (!(file instanceof TFile) || !this.isTrackedMedia(file.path)) return;
    void this.deps.media.trackIfChanged([file.path]);
  }

  handleRename(file: unknown, oldPath: string): void {
    if (!(file instanceof TFile) || !isMediaPath(oldPath) || this.deps.controller.isSuppressed(file.path)) return;
    this.invalidatePointers();
    if (this.deps.media.isKnown(oldPath)) {
      void this.deps.media.rename(oldPath, file.path).catch((err) => console.error("Falha ao renomear mídia:", err));
    }
  }

  handleDelete(file: unknown): void {
    if (!(file instanceof TFile) || !this.isTrackedMedia(file.path)) return;
    this.invalidatePointers();
    void this.deps.media.remove(file.path).catch((err) => console.error("Falha ao registrar exclusão de mídia:", err));
  }

  private isTrackedMedia(vaultPath: string): boolean {
    return isMediaPath(vaultPath) && this.deps.media.isKnown(vaultPath) && !this.deps.controller.isSuppressed(vaultPath);
  }

  invalidatePointers(): void {
    this.pointerCache = null;
  }

  /** Ponteiros ativos de todas as mídias, recalculados só quando chega histórico remoto ou há commit local. */
  private async activePointers(): Promise<Map<string, ActivePointer>> {
    const epoch = this.deps.engine.getRemoteApplyEpoch();
    if (this.pointerCache?.epoch !== epoch) {
      this.pointerCache = { epoch, map: await this.deps.media.activePointers() };
    }
    return this.pointerCache.map;
  }

  /** Mídias citadas pela nota, na ordem em que aparecem, resolvidas para caminhos do histórico ou do cofre. */
  async mediaLinksOf(note: TFile): Promise<string[]> {
    const cache = this.app.metadataCache.getFileCache(note);
    const refs = [...(cache?.embeds ?? []), ...(cache?.links ?? [])].sort(
      (a, b) => a.position.start.offset - b.position.start.offset
    );
    const ordered: string[] = [];
    let pointers: Map<string, ActivePointer> | null = null;
    for (const ref of refs) {
      const linkpath = ref.link.split("#")[0];
      const existing = this.app.metadataCache.getFirstLinkpathDest(linkpath, note.path);
      let target = existing && isMediaPath(existing.path) ? existing.path : null;
      if (!existing) {
        pointers ??= await this.activePointers();
        target = resolveMediaLink(linkpath, note.path, pointers.keys());
      }
      if (target && !ordered.includes(target)) ordered.push(target);
    }
    return ordered;
  }

  /** Ao abrir uma nota: baixa, uma de cada vez e na ordem do texto, as mídias que faltam ou estão desatualizadas. */
  async downloadForNote(note: TFile): Promise<void> {
    const links = await this.mediaLinksOf(note);
    if (links.length === 0) return;
    const pointers = await this.activePointers();
    for (const vaultPath of links) {
      const active = pointers.get(vaultPath);
      if (!active) continue;
      const result = await this.deps.media.ensureLocal(vaultPath, active.pointer);
      if (result === "unavailable" && !this.warnedUnavailable.has(vaultPath)) {
        this.warnedUnavailable.add(vaultPath);
        new Notice(`Mídia indisponível agora: ${vaultPath}. Nenhum aparelho com ela está conectado.`);
      }
      if (result === "downloaded") this.warnedUnavailable.delete(vaultPath);
    }
  }

  /** Histórico remoto aplicado: no modo automático baixa todas as mídias; senão só as da nota aberta. */
  onRemoteMedia(items: MaterializedVaultFile[]): void {
    this.invalidatePointers();
    const run = async () => {
      if (this.deps.getDownloadMode() === "automatic") {
        for (const item of items) {
          const pointer = (await this.activePointers()).get(item.vaultPath)?.pointer;
          if (pointer) await this.deps.media.ensureLocal(item.vaultPath, pointer);
        }
        return;
      }
      const active = this.app.workspace.getActiveFile();
      if (active && isTrackedNotePath(active.path)) await this.downloadForNote(active);
    };
    this.background = this.background.then(run).catch((err) => console.error("Falha ao baixar mídias:", err));
  }

  /** Outro aparelho apagou a mídia: guarda a versão local cifrada antes de ela sair do cofre. */
  async beforeRemoteDelete(vaultPath: string): Promise<void> {
    if (!isMediaPath(vaultPath)) return;
    this.invalidatePointers();
    await this.deps.media.archiveBeforeRemoteDelete(vaultPath);
  }

  /** Para os testes e o descarregamento: espera os downloads em segundo plano. */
  async whenIdle(): Promise<void> {
    await this.background;
  }
}

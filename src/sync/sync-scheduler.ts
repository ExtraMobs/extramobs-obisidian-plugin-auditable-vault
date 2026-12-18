import type { App } from "obsidian";
import { type SyncChainManager, setBounded } from "extramobs-sync-chain";
import type { AuditController } from "../audit/audit-controller";
import { formatCommitMessage } from "../git/commit-message";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import { getActiveMarkdownFile } from "../plugin/workspace-notes";
import type { AuditPluginSettings } from "../settings/settings-model";

const MAX_TRACKED_PATHS = 500;
const FILE_REQUEST_THROTTLE_MS = 2_000;
const APP_RESUME_THROTTLE_MS = 5_000;

export interface SyncSchedulerDeps {
  app: App;
  controller: AuditController;
  syncManager: SyncChainManager<ImportCarResult>;
  getSettings: () => AuditPluginSettings;
  onBifurcation: (branchName: string) => void;
  logPublish: (summary: string, cid: string) => void;
}

/**
 * Temporizadores da sincronização: fecha o grupo de edição após a pausa na digitação,
 * agrupa publicações e limita pedidos repetidos (nota aberta, volta ao app).
 */
export class SyncScheduler {
  private autoSyncTimer: number | null = null;
  private idleSealTimer: number | null = null;
  private idleSealPath: string | null = null;
  private readonly lastFileRequestAt = new Map<string, number>();
  private readonly lastLocalActivityAt = new Map<string, number>();
  private lastAppResumeAt = 0;

  constructor(private readonly deps: SyncSchedulerDeps) {}

  /** Cadeia ativa e conectada: só então vale publicar ou pedir algo à rede. */
  private isLive(): boolean {
    return this.deps.getSettings().syncChain.enabled && this.deps.syncManager.getStatus() === "connected";
  }

  clearTimers(): void {
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
    }
    this.idleSealPath = null;
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  /** Esquece timers e históricos de atividade (reset do repositório). */
  reset(): void {
    this.clearTimers();
    this.lastFileRequestAt.clear();
    this.lastLocalActivityAt.clear();
  }

  /** Houve digitação/cursor nesta nota há menos de `withinMs`: não sobrescrever o editor. */
  hadRecentLocalActivity(vaultPath: string, withinMs: number): boolean {
    return Date.now() - (this.lastLocalActivityAt.get(vaultPath) ?? 0) < withinMs;
  }

  clearIdleSealIfPath(vaultPath: string): void {
    if (this.idleSealPath === vaultPath && this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
      this.idleSealPath = null;
    }
  }

  noteLocalActivity(vaultPath: string, idleDelayMs = 1_500): void {
    setBounded(this.lastLocalActivityAt, vaultPath, Date.now(), MAX_TRACKED_PATHS);
    if (this.idleSealTimer !== null && this.idleSealPath === vaultPath) {
      this.scheduleIdleSealAndPublish(vaultPath, idleDelayMs);
    }
  }

  scheduleIdleSealAndPublish(vaultPath: string, delayMs = 1_500): void {
    this.lastLocalActivityAt.set(vaultPath, Date.now());
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
    }
    this.idleSealPath = vaultPath;
    this.idleSealTimer = window.setTimeout(() => {
      const targetPath = this.idleSealPath;
      this.idleSealTimer = null;
      this.idleSealPath = null;
      if (!targetPath) return;
      void (async () => {
        try {
          await this.deps.controller.closeEditGroup(
            targetPath,
            undefined,
            formatCommitMessage("edit", "group_closed"),
            this.deps.onBifurcation
          );
          await this.deps.controller.waitForIdle();
          if (this.isLive()) {
            const cid = await this.deps.syncManager.syncNow();
            if (cid) this.deps.logPublish(`Publicação automática após edição (${targetPath})`, cid);
          }
        } catch {
          // erro transitório não interrompe edição local
        }
      })();
    }, delayMs);
  }

  scheduleAutoSyncPublish(delayMs = 600): void {
    if (!this.isLive()) return;
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
    }
    this.autoSyncTimer = window.setTimeout(() => {
      this.autoSyncTimer = null;
      if (this.deps.syncManager.getStatus() !== "connected") return;
      void (async () => {
        try {
          await this.deps.controller.waitForIdle();
          const cid = await this.deps.syncManager.syncNow();
          if (cid) this.deps.logPublish("Publicação automática agendada", cid);
        } catch {
          // erro transitório de rede P2P não interrompe edição local
        }
      })();
    }, delayMs);
  }

  requestFileSyncThrottled(vaultPath: string): void {
    if (!this.isLive()) return;
    const now = Date.now();
    if (now - (this.lastFileRequestAt.get(vaultPath) ?? 0) < FILE_REQUEST_THROTTLE_MS) return;
    setBounded(this.lastFileRequestAt, vaultPath, now, MAX_TRACKED_PATHS);
    void this.deps.syncManager.requestFileSync(vaultPath).catch(() => {});
  }

  handleAppResume(): void {
    if (!this.isLive()) return;
    const now = Date.now();
    if (now - this.lastAppResumeAt < APP_RESUME_THROTTLE_MS) return;
    this.lastAppResumeAt = now;
    void this.deps.syncManager.requestRootSync().catch(() => {});
    const activeFile = getActiveMarkdownFile(this.deps.app);
    if (activeFile) {
      this.requestFileSyncThrottled(activeFile.path);
    }
  }

  handleNetworkOnline(): void {
    if (this.deps.syncManager.getStatus() === "connected") {
      void this.deps.syncManager.requestRootSync().catch(() => {});
      void this.deps.syncManager.publishCurrentRoot().catch(() => {});
    }
  }
}

import { MarkdownView, Notice, type Plugin, type TFile } from "obsidian";
import { formatCommitMessage } from "../git/commit-message";
import { createAuditEditorExtension } from "../editor/cm6-audit-extension";
import { isTrackedNotePath } from "../vault/tracked-files";
import type { AuditPluginSettings } from "../settings/settings-model";
import type { AuditServices } from "./audit-services";
import {
  diskHasContent,
  getActiveMarkdownFile,
  isTrackedNoteFile,
  isOpenInEditor,
  readCurrentNoteContent,
} from "./workspace-notes";

/**
 * Traduz eventos do editor, do vault e da janela em operações de histórico e sincronização.
 * Cada handler busca os serviços na hora: depois do `onunload` eles somem e o evento é ignorado.
 */
export class VaultEventHandlers {
  private lastActiveMdPath: string | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly services: () => AuditServices | null,
    private readonly getSettings: () => AuditPluginSettings,
    private readonly isExternalFileSync: () => boolean
  ) {}

  private get app() {
    return this.plugin.app;
  }

  register(): void {
    this.registerEditorExtension();
    this.registerWorkspaceEvents();
    this.registerVaultEvents();
    this.registerMediaEvents();
    this.registerWindowEvents();
  }

  notifyBifurcation(branchName: string): void {
    if (this.getSettings().notifyOnBifurcation) {
      new Notice(`Nova bifurcação criada: ${branchName}`);
    }
  }

  /** Fecha o grupo de edição da nota ativa (ao sair da janela, descarregar, sincronizar ou exportar). */
  async flushActiveEditor(reason: string): Promise<void> {
    const s = this.services();
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!s || !mdView || !isTrackedNoteFile(file)) return;

    s.sync.scheduler.clearIdleSealIfPath(file.path);
    const content = mdView.editor.getValue();
    await s.controller.ensureFileTracked(file.path, content);
    await s.controller.closeEditGroup(file.path, content, reason, (branchName) => {
      this.notifyBifurcation(branchName);
    });
    s.sync.scheduler.scheduleAutoSyncPublish();
  }

  /** Começa a rastrear a nota que já estava aberta quando o plugin carregou. */
  async trackActiveFile(): Promise<void> {
    const s = this.services();
    const file = getActiveMarkdownFile(this.app);
    if (!s || !file) return;
    this.lastActiveMdPath = file.path;
    await s.controller.ensureFileTracked(file.path, await readCurrentNoteContent(this.app, file));
  }

  private registerEditorExtension(): void {
    this.plugin.registerEditorExtension(
      createAuditEditorExtension({
        getActiveMarkdownPath: () => getActiveMarkdownFile(this.app)?.path ?? null,
        isSuppressed: (vaultPath) => this.services()?.controller.isSuppressed(vaultPath) ?? false,
        onLiveEdit: (vaultPath, currentContent) => this.handleLiveEdit(vaultPath, currentContent),
        onProgrammaticEdit: (vaultPath, currentContent) =>
          this.handleProgrammaticEdit(vaultPath, currentContent),
        onGroupBoundary: (vaultPath, closedContent, nextContent) => {
          this.services()?.sync.scheduler.noteLocalActivity(vaultPath);
          void this.handleGroupBoundary(vaultPath, closedContent, nextContent);
        },
        onNativeUndo: (vaultPath, beforeContent, afterContent) => {
          const s = this.services();
          void s?.controller
            .syncAfterNativeUndo(vaultPath, beforeContent, afterContent)
            .then(() => this.services()?.sync.scheduler.scheduleAutoSyncPublish(400));
        },
        onNativeRedo: (vaultPath, afterContent) => {
          const s = this.services();
          void s?.controller
            .syncAfterNativeRedo(vaultPath, afterContent)
            .then(() => this.services()?.sync.scheduler.scheduleAutoSyncPublish(400));
        },
        onCursorActivity: (vaultPath) => {
          this.services()?.sync.scheduler.noteLocalActivity(vaultPath);
        },
      })
    );
  }

  private registerWorkspaceEvents(): void {
    this.plugin.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        void this.handleActiveLeafChange();
      })
    );
    this.plugin.registerEvent(
      this.app.workspace.on("file-open", () => {
        void this.handleActiveLeafChange();
      })
    );
  }

  private registerVaultEvents(): void {
    this.plugin.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!isTrackedNoteFile(file) || !isTrackedNotePath(oldPath)) return;
        const controller = this.services()?.controller;
        if (controller?.isSuppressed(oldPath) || controller?.isSuppressed(file.path)) return;
        void this.handleFileRename(oldPath, file);
      })
    );

    // O Obsidian dispara "create" para cada arquivo existente ao carregar o vault; só escuta após o layout
    this.app.workspace.onLayoutReady(() => {
      this.plugin.registerEvent(this.app.vault.on("create", (file) => this.handleCreate(file)));
      // Notas fechadas alteradas fora do editor (as abertas chegam pelo editor como mudança programática)
      this.plugin.registerEvent(this.app.vault.on("modify", (file) => this.handleExternalModify(file)));
    });

    this.plugin.registerEvent(
      this.app.vault.on("delete", (file) => {
        const s = this.services();
        if (!isTrackedNoteFile(file) || s?.controller.isSuppressed(file.path)) return;
        void s?.controller
          .handleDelete(file.path)
          .then(() => {
            this.services()?.sync.scheduler.scheduleAutoSyncPublish();
          })
          .catch((err) => {
            console.error("Falha ao registrar exclusão da nota no histórico:", err);
          });
      })
    );
  }

  /** Mídias citadas pelas notas entram no histórico; mudanças, renomeações e exclusões delas também. */
  private registerMediaEvents(): void {
    const media = () => this.services()?.media;
    let initialScanDone = false;
    this.plugin.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        if (initialScanDone) return;
        initialScanDone = true;
        void media()?.trackReferenced().catch((err) => console.error("Falha ao registrar mídias:", err));
      })
    );
    this.plugin.registerEvent(this.app.metadataCache.on("resolve", (file) => media()?.handleNoteResolved(file)));
    this.app.workspace.onLayoutReady(() => {
      this.plugin.registerEvent(this.app.vault.on("modify", (file) => media()?.handleModify(file)));
    });
    this.plugin.registerEvent(this.app.vault.on("rename", (file, oldPath) => media()?.handleRename(file, oldPath)));
    this.plugin.registerEvent(this.app.vault.on("delete", (file) => media()?.handleDelete(file)));
  }

  private registerWindowEvents(): void {
    this.plugin.registerDomEvent(window, "blur", () => {
      void this.flushActiveEditor(formatCommitMessage("edit", "window_blur"));
    });
    this.plugin.registerDomEvent(window, "focus", () => {
      this.services()?.sync.scheduler.handleAppResume();
    });
    this.plugin.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.services()?.sync.scheduler.handleAppResume();
      }
    });
    this.plugin.registerDomEvent(window, "online", () => {
      this.services()?.sync.scheduler.handleNetworkOnline();
    });
  }

  private handleLiveEdit(vaultPath: string, currentContent: string): void {
    const s = this.services();
    s?.controller.recordLiveEdit(vaultPath, currentContent, formatCommitMessage("edit"), (branchName) => {
      this.notifyBifurcation(branchName);
    });
    s?.sync.scheduler.scheduleIdleSealAndPublish(vaultPath, 1_500);
  }

  /** Mudança no editor sem ação do usuário: com outro sincronizador ativo, pode ser uma chegada externa. */
  private handleProgrammaticEdit(vaultPath: string, currentContent: string): void {
    const s = this.services();
    if (!this.isExternalFileSync() || !s) {
      this.handleLiveEdit(vaultPath, currentContent);
      return;
    }
    void s.controller
      .recordProgrammaticChange(
        vaultPath,
        currentContent,
        () => diskHasContent(this.app, vaultPath, currentContent),
        (branchName) => this.notifyBifurcation(branchName)
      )
      .then(() => this.services()?.sync.scheduler.scheduleIdleSealAndPublish(vaultPath, 1_500))
      .catch((err) => console.error("Falha ao registrar mudança programática:", err));
  }

  private async handleGroupBoundary(
    vaultPath: string,
    closedContent: string,
    nextContent: string
  ): Promise<void> {
    const s = this.services();
    if (!s) return;
    await s.controller.recordGroupBoundary(vaultPath, closedContent, nextContent, (branchName) => {
      this.notifyBifurcation(branchName);
    });
    s.sync.scheduler.scheduleIdleSealAndPublish(vaultPath, 1_500);
  }

  private handleCreate(file: unknown): void {
    const s = this.services();
    if (!isTrackedNoteFile(file) || !s || s.controller.isSuppressed(file.path)) return;
    void readCurrentNoteContent(this.app, file)
      .then(async (content) => {
        // shortcut: nota nova com conteúdo, com outro sincronizador ativo, é tratada como chegada externa;
        // nota criada vazia é do usuário. Templates que já criam com texto ficam marcados como externos.
        if (this.isExternalFileSync() && content.length > 0) {
          await this.services()?.controller.recordExternalArrival(file.path, content);
        } else {
          await this.services()?.controller.ensureFileTracked(file.path, content);
        }
      })
      .then(() => {
        this.services()?.sync.scheduler.scheduleAutoSyncPublish();
      })
      .catch(() => {});
  }

  private handleExternalModify(file: unknown): void {
    const s = this.services();
    // Mudança fora do editor (outro sincronizador, app ou plugin): registra em qualquer modo, senão a
    // próxima edição vinda da cadeia a sobrescreveria sem deixar rastro no histórico
    if (!isTrackedNoteFile(file) || !s) return;
    if (s.controller.isSuppressed(file.path) || isOpenInEditor(this.app, file.path)) return;
    void this.app.vault
      .read(file)
      .then((content) => this.services()?.controller.recordExternalArrival(file.path, content))
      .then((result) => {
        if (result === "external" || result === "known") {
          this.services()?.sync.scheduler.scheduleAutoSyncPublish();
        }
      })
      .catch(() => {});
  }

  private async handleActiveLeafChange(): Promise<void> {
    const s = this.services();
    if (!s) return;

    const currentFile = getActiveMarkdownFile(this.app);
    const currentPath = currentFile?.path ?? null;

    if (currentFile && currentPath === this.lastActiveMdPath) {
      const content = await readCurrentNoteContent(this.app, currentFile);
      await s.controller.ensureFileTracked(currentFile.path, content);
      s.sync.scheduler.requestFileSyncThrottled(currentFile.path);
      return;
    }

    if (this.lastActiveMdPath) {
      const prevAbstract = this.app.vault.getAbstractFileByPath(this.lastActiveMdPath);
      if (isTrackedNoteFile(prevAbstract)) {
        await s.controller.closeEditGroup(
          prevAbstract.path,
          undefined,
          formatCommitMessage("edit", "switch_note"),
          (branchName) => this.notifyBifurcation(branchName)
        );
        s.sync.scheduler.scheduleAutoSyncPublish();
      }
    }

    this.lastActiveMdPath = currentPath;
    if (!currentFile) return;

    const content = await readCurrentNoteContent(this.app, currentFile);
    await s.controller.ensureFileTracked(currentFile.path, content);
    void s.media.downloadForNote(currentFile).catch((err) => console.error("Falha ao baixar mídias da nota:", err));
    // Nota aberta diferente do histórico sem edição local: mudou por fora (ex.: com o app fechado)
    if (this.isExternalFileSync()) {
      const diskContent = await this.app.vault.read(currentFile);
      const result = await s.controller.recordExternalArrivalOnOpen(currentFile.path, content, diskContent);
      if (result === "external" || result === "known") {
        s.sync.scheduler.scheduleAutoSyncPublish();
      }
    }
    s.sync.scheduler.requestFileSyncThrottled(currentFile.path);
  }

  private async handleFileRename(oldPath: string, file: TFile): Promise<void> {
    const s = this.services();
    if (!s) return;
    const content = await readCurrentNoteContent(this.app, file);
    await s.controller.handleRename(oldPath, file.path, content);
    if (this.lastActiveMdPath === oldPath) {
      this.lastActiveMdPath = file.path;
    }
    s.sync.scheduler.scheduleAutoSyncPublish();
  }
}

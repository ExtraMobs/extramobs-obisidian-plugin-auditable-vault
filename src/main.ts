import type { EditorView } from "@codemirror/view";
import { App, FuzzySuggestModal, MarkdownView, Notice, Plugin, TFile, TFolder } from "obsidian";
import { AuditController, type PersistedAuditState } from "./audit/audit-controller";
import { createAuditEditorExtension, replaceEditorContent } from "./editor/cm6-audit-extension";
import { formatCommitMessage } from "./git/commit-message";
import { DiskGitEngine } from "./git/disk-git-engine";
import {
  dirnamePosix,
  joinPosix,
  ObsidianVaultStorageAdapter,
} from "./git/storage-adapter";
import type { IGitAuditEngine } from "./git/types";
import type { IpldRepoBridge } from "./ipld/ipld-repo-bridge";
import {
  type AuditPluginSettings,
  type AuditSettingsHost,
  AuditSettingTab,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  type StoredPluginData,
} from "./settings/audit-settings";
import { AuditHistoryModal } from "./ui/audit-modal";

function isMarkdownFile(file: unknown): file is TFile {
  return file instanceof TFile && file.extension.toLowerCase() === "md";
}

const DEFAULT_CAR_EXPORT_PATH = "auditable-vault-export.car";

class VaultFolderSuggestModal extends FuzzySuggestModal<string> {
  constructor(
    app: App,
    private readonly folders: string[],
    placeholder: string,
    private readonly onChoose: (folderPath: string) => void
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getItems(): string[] {
    return this.folders;
  }

  getItemText(item: string): string {
    return item === "" ? "/ (Raiz do vault)" : item;
  }

  onChooseItem(item: string): void {
    this.onChoose(item);
  }
}

class CarFileSuggestModal extends FuzzySuggestModal<string> {
  constructor(
    app: App,
    private readonly paths: string[],
    private readonly onChoose: (path: string) => void
  ) {
    super(app);
    this.setPlaceholder("Escolha o pacote IPLD (.car) para importar");
  }

  getItems(): string[] {
    return this.paths;
  }

  getItemText(item: string): string {
    return item;
  }

  onChooseItem(item: string): void {
    this.onChoose(item);
  }
}

export default class ObsidianAuditPlugin extends Plugin implements AuditSettingsHost {
  settings: AuditPluginSettings = { ...DEFAULT_SETTINGS };
  private auditState: PersistedAuditState = { cursors: {} };
  private engine: IGitAuditEngine | null = null;
  private diskEngine: DiskGitEngine | null = null;
  private ipldBridge: IpldRepoBridge | null = null;
  private controller: AuditController | null = null;
  private lastActiveMdPath: string | null = null;

  getIpldBridge(): IpldRepoBridge | null {
    return this.ipldBridge;
  }

  async onload(): Promise<void> {
    await this.loadPluginData();

    const repoDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/audit-repo`;
    const storage = new ObsidianVaultStorageAdapter(this.app.vault.adapter, repoDir);

    const engine = new DiskGitEngine({
      storage,
      authorName: this.settings.authorName,
      authorEmail: this.settings.authorEmail,
    });

    try {
      await engine.init();
    } catch (err) {
      console.error("Falha ao inicializar DiskGitEngine:", err);
      new Notice("Audit Plugin: erro ao inicializar motor Git (veja o console).");
      return;
    }

    this.engine = engine;
    this.diskEngine = engine;
    this.ipldBridge = engine.getIpldBridge();
    this.controller = new AuditController(engine, this.auditState, async (state) => {
      this.auditState = state;
      await this.savePluginData();
    });

    this.registerEditorAndWorkspaceHooks();
    this.registerCommandsAndUi();

    // Garante rastreamento da nota já aberta ao iniciar o plugin
    const initialFile = this.getActiveMarkdownFile();
    if (initialFile) {
      this.lastActiveMdPath = initialFile.path;
      const content = await this.readCurrentNoteContent(initialFile);
      await this.controller.ensureFileTracked(initialFile.path, content);
    }
  }

  async onunload(): Promise<void> {
    await this.flushActiveEditor(formatCommitMessage("edit", "unload"));
    await this.engine?.dispose();
    this.engine = null;
    this.diskEngine = null;
    this.ipldBridge = null;
    this.controller = null;
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
  }

  async onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void> {
    await this.engine?.updateAuthor?.(authorName, authorEmail);
  }

  private registerEditorAndWorkspaceHooks(): void {
    this.registerEditorExtension(
      createAuditEditorExtension({
        getActiveMarkdownPath: () => this.getActiveMarkdownFile()?.path ?? null,
        isSuppressed: (vaultPath) => this.controller?.isSuppressed(vaultPath) ?? false,
        onLiveEdit: (vaultPath, currentContent) => {
          this.controller?.recordLiveEdit(
            vaultPath,
            currentContent,
            formatCommitMessage("edit"),
            (branchName) => {
              this.notifyBifurcation(branchName);
            }
          );
        },
        onGroupBoundary: (vaultPath, closedContent, nextContent) => {
          void this.handleGroupBoundary(vaultPath, closedContent, nextContent);
        },
        onNativeUndo: (vaultPath, beforeContent, afterContent) => {
          void this.controller?.syncAfterNativeUndo(vaultPath, beforeContent, afterContent);
        },
        onNativeRedo: (vaultPath, afterContent) => {
          void this.controller?.syncAfterNativeRedo(vaultPath, afterContent);
        },
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        void this.handleActiveLeafChange();
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        void this.handleActiveLeafChange();
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!isMarkdownFile(file) || !oldPath.toLowerCase().endsWith(".md")) return;
        void this.handleFileRename(oldPath, file);
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!isMarkdownFile(file)) return;
        void this.controller?.handleDelete(file.path);
      })
    );

    this.registerDomEvent(window, "blur", () => {
      void this.flushActiveEditor(formatCommitMessage("edit", "window_blur"));
    });
  }

  private registerCommandsAndUi(): void {
    this.addCommand({
      id: "open-audit-modal",
      name: "Abrir histórico de auditoria da nota atual",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "h" }],
      callback: () => {
        void this.openAuditModal();
      },
    });

    this.addCommand({
      id: "copy-ipld-root-cid",
      name: "Copiar CID raiz IPLD do repositório",
      callback: () => {
        void this.copyIpldRootCid();
      },
    });

    this.addCommand({
      id: "export-ipld-car",
      name: "Exportar pacote IPLD (.car) para sincronização",
      callback: () => {
        this.promptAndExportIpldCar();
      },
    });

    this.addCommand({
      id: "import-ipld-car",
      name: "Importar pacote IPLD (.car) e restaurar notas",
      callback: () => {
        void this.promptAndImportIpldCar();
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!isMarkdownFile(file)) return;
        menu.addItem((item) => {
          item
            .setTitle("Histórico de Auditoria")
            .setIcon("history")
            .onClick(() => {
              void this.openAuditModal(file);
            });
        });
      })
    );

    this.addSettingTab(new AuditSettingTab(this.app, this, this));
  }

  private getActiveMarkdownFile(): TFile | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view && isMarkdownFile(view.file) ? view.file : null;
  }

  private getCmView(mdView: MarkdownView): EditorView | null {
    const editor = mdView.editor as unknown as { cm?: EditorView };
    return editor?.cm ?? null;
  }

  private async readCurrentNoteContent(file: TFile): Promise<string> {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file?.path === file.path) {
      return activeView.editor.getValue();
    }
    return this.app.vault.read(file);
  }

  private notifyBifurcation(branchName: string): void {
    if (this.settings.notifyOnBifurcation) {
      new Notice(`Nova bifurcação criada: ${branchName}`);
    }
  }

  private async handleGroupBoundary(vaultPath: string, closedContent: string, nextContent: string): Promise<void> {
    if (!this.controller) return;
    await this.controller.recordGroupBoundary(vaultPath, closedContent, nextContent, (branchName) => {
      this.notifyBifurcation(branchName);
    });
  }

  private async flushActiveEditor(reason: string): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!mdView || !isMarkdownFile(file) || !this.controller) return;

    const content = mdView.editor.getValue();
    await this.controller.ensureFileTracked(file.path, content);
    await this.controller.closeEditGroup(file.path, content, reason, (branchName) => {
      this.notifyBifurcation(branchName);
    });
  }

  private async handleActiveLeafChange(): Promise<void> {
    if (!this.controller) return;

    const currentFile = this.getActiveMarkdownFile();
    const currentPath = currentFile?.path ?? null;

    // Deduplica disparos seguidos de `active-leaf-change` e `file-open` na mesma nota
    if (currentPath && currentPath === this.lastActiveMdPath) {
      const content = await this.readCurrentNoteContent(currentFile!);
      await this.controller.ensureFileTracked(currentPath, content);
      return;
    }

    if (this.lastActiveMdPath) {
      const prevAbstract = this.app.vault.getAbstractFileByPath(this.lastActiveMdPath);
      if (isMarkdownFile(prevAbstract)) {
        // Passa `undefined` para selar o rascunho em memória na DraftQueue sem sobrescrever com o disco atrasado
        await this.controller.closeEditGroup(
          prevAbstract.path,
          undefined,
          formatCommitMessage("edit", "switch_note"),
          (branchName) => this.notifyBifurcation(branchName)
        );
      }
    }

    this.lastActiveMdPath = currentPath;
    if (currentFile) {
      const content = await this.readCurrentNoteContent(currentFile);
      await this.controller.ensureFileTracked(currentFile.path, content);
    }
  }

  private async handleFileRename(oldPath: string, file: TFile): Promise<void> {
    if (!this.controller) return;
    const content = await this.readCurrentNoteContent(file);
    await this.controller.handleRename(oldPath, file.path, content);
    if (this.lastActiveMdPath === oldPath) {
      this.lastActiveMdPath = file.path;
    }
  }

  private async copyIpldRootCid(): Promise<void> {
    if (!this.ipldBridge) {
      new Notice("Repositório IPLD ainda não inicializado.");
      return;
    }

    const cid = (await this.ipldBridge.getRootCid()) ?? (await this.ipldBridge.syncRoot());
    const cidStr = cid.toString();

    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cidStr);
        new Notice(`CID raiz IPLD copiado: ${cidStr}`);
        return;
      }
    } catch {
      // fallback to notice only
    }
    new Notice(`CID raiz IPLD: ${cidStr}`);
  }

  private listVaultFolders(): string[] {
    const folders = new Set<string>([""]);
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder) {
        const clean = file.path.replace(/^\/+|\/+$/g, "");
        if (clean) folders.add(clean);
      }
    }
    const sorted = Array.from(folders)
      .filter((f) => f !== "")
      .sort((a, b) => a.localeCompare(b));
    return ["", ...sorted];
  }

  private promptAndExportIpldCar(): void {
    if (!this.diskEngine) {
      new Notice("Motor Git/IPLD ainda não inicializado.");
      return;
    }

    new VaultFolderSuggestModal(
      this.app,
      this.listVaultFolders(),
      "Escolha a pasta onde salvar o pacote IPLD (.car)",
      (folderPath) => {
        void this.exportIpldCarToFolder(folderPath);
      }
    ).open();
  }

  private async exportIpldCarToFolder(folderPath: string): Promise<void> {
    if (!this.diskEngine) return;

    await this.flushActiveEditor(formatCommitMessage("edit", "group_closed"));
    const cleanFolder = folderPath.replace(/^\/+|\/+$/g, "");
    const targetPath = cleanFolder
      ? joinPosix(cleanFolder, DEFAULT_CAR_EXPORT_PATH)
      : DEFAULT_CAR_EXPORT_PATH;

    await this.ensureVaultFoldersForFile(targetPath);
    const carBytes = await this.diskEngine.exportCar();
    const arrayBuffer = carBytes.buffer.slice(
      carBytes.byteOffset,
      carBytes.byteOffset + carBytes.byteLength
    ) as ArrayBuffer;
    await this.app.vault.adapter.writeBinary(targetPath, arrayBuffer);

    const rootCid = await this.diskEngine.getRootCidString();
    const kb = Math.max(1, Math.round(carBytes.byteLength / 1024));
    new Notice(
      `Pacote IPLD exportado (${kb} KB) em ${targetPath}${rootCid ? ` | CID: ${rootCid}` : ""}`
    );
  }

  private async promptAndImportIpldCar(): Promise<void> {
    if (!this.diskEngine || !this.controller) {
      new Notice("Motor Git/IPLD ainda não inicializado.");
      return;
    }

    new VaultFolderSuggestModal(
      this.app,
      this.listVaultFolders(),
      "Escolha a pasta onde está o pacote IPLD (.car)",
      (folderPath) => {
        void this.importIpldCarFromFolder(folderPath);
      }
    ).open();
  }

  private async importIpldCarFromFolder(folderPath: string): Promise<void> {
    const cleanFolder = folderPath.replace(/^\/+|\/+$/g, "");
    const listed = await this.app.vault.adapter.list(cleanFolder);
    const carFiles = listed.files
      .filter((p) => p.toLowerCase().endsWith(".car"))
      .sort((a, b) => a.localeCompare(b));

    if (carFiles.length === 0) {
      new Notice(
        `Nenhum arquivo .car encontrado em ${cleanFolder || "/ (Raiz do vault)"}.`
      );
      return;
    }

    if (carFiles.length === 1) {
      await this.runCarImport(carFiles[0]);
      return;
    }

    new CarFileSuggestModal(this.app, carFiles, (selectedPath) => {
      void this.runCarImport(selectedPath);
    }).open();
  }

  private async runCarImport(carPath: string): Promise<void> {
    if (!this.diskEngine || !this.controller) return;

    try {
      const rawBuf = await this.app.vault.adapter.readBinary(carPath);
      const importRes = await this.diskEngine.importCar(new Uint8Array(rawBuf));
      const activeFiles = await this.diskEngine.collectActiveVaultFiles();

      let createdCount = 0;
      let updatedCount = 0;

      for (const item of activeFiles) {
        await this.controller.withSuppressed(item.vaultPath, async () => {
          await this.ensureVaultFoldersForFile(item.vaultPath);
          const existing = this.app.vault.getAbstractFileByPath(item.vaultPath);

          if (existing instanceof TFile) {
            const current = await this.app.vault.read(existing);
            if (current !== item.content) {
              await this.app.vault.modify(existing, item.content);
              updatedCount++;
            }
          } else if (!existing) {
            await this.app.vault.create(item.vaultPath, item.content);
            createdCount++;
          }
        });
        await this.controller.ensureFileTracked(item.vaultPath, item.content);
      }

      const bifurcated = importRes.mergedRefs.bifurcated.length;
      new Notice(
        `CAR importado (${importRes.blocksImported} blocos novos): ${createdCount} criada(s), ${updatedCount} atualizada(s)${bifurcated > 0 ? `, ${bifurcated} bifurcação(ões)` : ""}.`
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

  private async openAuditModal(targetFile?: TFile): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = targetFile ?? mdView?.file ?? this.app.workspace.getActiveFile();
    if (!isMarkdownFile(activeFile) || !this.engine || !this.controller) {
      new Notice("Abra uma nota Markdown para inspecionar o histórico de auditoria.");
      return;
    }

    try {
      if (mdView?.file?.path === activeFile.path) {
        await this.flushActiveEditor(formatCommitMessage("edit", "open_modal"));
      } else {
        await this.controller.closeEditGroup(
          activeFile.path,
          undefined,
          formatCommitMessage("edit", "open_modal")
        );
      }
    } catch (err) {
      console.error("Audit flush before modal failed:", err);
    }

    const modal = new AuditHistoryModal(
      this.app,
      activeFile.path,
      this.engine,
      this.controller,
      async (_branchName, _commitSha, content) => {
        const targetLeaf = this.app.workspace
          .getLeavesOfType("markdown")
          .find((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === activeFile.path);
        const targetMdView = targetLeaf?.view instanceof MarkdownView ? targetLeaf.view : null;
        const cmView = targetMdView ? this.getCmView(targetMdView) : null;

        await this.controller!.withSuppressed(activeFile.path, async () => {
          if (cmView) {
            replaceEditorContent(cmView, content);
          } else {
            await this.app.vault.modify(activeFile, content);
          }
        });
      }
    );
    modal.open();
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as StoredPluginData | null;
    this.settings = sanitizeSettings(raw?.settings);
    this.auditState = raw?.auditState ?? { cursors: {} };
  }

  private async savePluginData(): Promise<void> {
    const payload: StoredPluginData = {
      settings: sanitizeSettings(this.settings),
      auditState: this.auditState,
    };
    await this.saveData(payload);
  }
}

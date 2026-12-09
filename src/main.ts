import type { EditorView } from "@codemirror/view";
import { join } from "node:path";
import { FileSystemAdapter, MarkdownView, Notice, Plugin, TFile } from "obsidian";
import { AuditController, type PersistedAuditState } from "./audit/audit-controller";
import { createAuditEditorExtension, replaceEditorContent } from "./editor/cm6-audit-extension";
import { formatCommitMessage } from "./git/commit-message";
import type { IGitAuditEngine } from "./git/types";
import { WasmGitEngine } from "./git/wasm-git-engine";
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

export default class ObsidianAuditPlugin extends Plugin implements AuditSettingsHost {
  settings: AuditPluginSettings = { ...DEFAULT_SETTINGS };
  private auditState: PersistedAuditState = { cursors: {} };
  private engine: IGitAuditEngine | null = null;
  private controller: AuditController | null = null;
  private lastActiveMdPath: string | null = null;
  private navigating = false;

  async onload(): Promise<void> {
    await this.loadPluginData();

    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Audit Plugin: apenas vaults locais (Desktop) são suportados nesta versão.");
      return;
    }

    const basePath = adapter.getBasePath();
    const pluginDir = join(basePath, this.app.vault.configDir, "plugins", this.manifest.id);
    const repoDir = join(pluginDir, "audit-repo");

    const engine = new WasmGitEngine({
      repoDir,
      pluginDir,
      authorName: this.settings.authorName,
      authorEmail: this.settings.authorEmail,
    });

    try {
      await engine.init();
    } catch (err) {
      console.error("Falha ao inicializar WasmGitEngine:", err);
      new Notice("Audit Plugin: erro ao inicializar motor Git (veja o console).");
      return;
    }

    this.engine = engine;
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
            formatCommitMessage("edit", "live"),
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
    this.addRibbonIcon("history", "Abrir Histórico de Auditoria", () => {
      void this.openAuditModal();
    });

    this.addCommand({
      id: "open-audit-modal",
      name: "Abrir histórico de auditoria da nota atual",
      callback: () => {
        void this.openAuditModal();
      },
    });

    this.addCommand({
      id: "audit-flush-commit",
      name: "Salvar snapshot de auditoria agora",
      callback: () => {
        void this.flushActiveEditor(formatCommitMessage("edit", "manual_snapshot"));
      },
    });

    this.addCommand({
      id: "audit-undo",
      name: "Desfazer via histórico Git (Audit Undo)",
      callback: () => {
        void this.runActiveNavigation((path, view) => this.performUndo(path, view));
      },
    });

    this.addCommand({
      id: "audit-redo",
      name: "Refazer via histórico Git (Audit Redo)",
      callback: () => {
        void this.runActiveNavigation((path, view) => this.performRedo(path, view));
      },
    });

    this.addSettingTab(new AuditSettingTab(this.app, this, this));
  }

  private async runActiveNavigation(
    action: (vaultPath: string, view: EditorView) => Promise<void>
  ): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!mdView || !isMarkdownFile(file)) return;
    const cmView = this.getCmView(mdView);
    if (cmView) {
      await action(file.path, cmView);
    }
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

  private async performUndo(vaultPath: string, view: EditorView): Promise<void> {
    if (!this.controller || this.navigating) return;
    this.navigating = true;
    try {
      const currentContent = view.state.doc.toString();
      const result = await this.controller.undo(vaultPath, currentContent);
      if (!result) {
        new Notice("Audit: já está no commit inicial da nota.");
        return;
      }

      await this.controller.withSuppressed(vaultPath, () => {
        replaceEditorContent(view, result.content);
      });
    } finally {
      this.navigating = false;
    }
  }

  private async performRedo(vaultPath: string, view: EditorView): Promise<void> {
    if (!this.controller || this.navigating) return;
    this.navigating = true;
    try {
      const result = await this.controller.redo(vaultPath);
      if (!result) {
        new Notice("Audit: já está no commit mais recente da branch.");
        return;
      }

      await this.controller.withSuppressed(vaultPath, () => {
        replaceEditorContent(view, result.content);
      });
    } finally {
      this.navigating = false;
    }
  }

  private async openAuditModal(): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = mdView?.file ?? this.app.workspace.getActiveFile();
    if (!isMarkdownFile(activeFile) || !this.engine || !this.controller) {
      new Notice("Abra uma nota Markdown para inspecionar o histórico de auditoria.");
      return;
    }

    try {
      await this.flushActiveEditor(formatCommitMessage("edit", "open_modal"));
    } catch (err) {
      console.error("Audit flush before modal failed:", err);
    }

    const modal = new AuditHistoryModal(
      this.app,
      activeFile.path,
      this.engine,
      this.controller,
      async (_branchName, _commitSha, content) => {
        const cmView = mdView && mdView.file?.path === activeFile.path ? this.getCmView(mdView) : null;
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

import type { EditorView } from "@codemirror/view";
import { join } from "node:path";
import {
  App,
  FileSystemAdapter,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
} from "obsidian";
import { AuditController, type PersistedAuditState } from "./audit/audit-controller";
import { createAuditEditorExtension, replaceEditorContent } from "./editor/cm6-audit-extension";
import type { IGitAuditEngine } from "./git/types";
import { WasmGitEngine } from "./git/wasm-git-engine";
import { AuditHistoryModal } from "./ui/audit-modal";

interface AuditPluginSettings {
  authorName: string;
  authorEmail: string;
  idleFlushMs: number;
  notifyOnBifurcation: boolean;
}

interface StoredPluginData {
  settings?: Partial<AuditPluginSettings>;
  auditState?: PersistedAuditState;
}

const DEFAULT_SETTINGS: AuditPluginSettings = {
  authorName: "Obsidian Audit",
  authorEmail: "audit@obsidian.local",
  idleFlushMs: 2000,
  notifyOnBifurcation: true,
};

function isMarkdownFile(file: unknown): file is TFile {
  return file instanceof TFile && file.extension.toLowerCase() === "md";
}

export default class ObsidianAuditPlugin extends Plugin {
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

    this.registerEditorExtension(
      createAuditEditorExtension({
        getActiveMarkdownPath: () => this.getActiveMarkdownFile()?.path ?? null,
        isSuppressed: (vaultPath) => this.controller?.isSuppressed(vaultPath) ?? false,
        getIdleFlushMs: () => this.settings.idleFlushMs,
        onLiveEdit: (vaultPath, currentContent) => {
          this.controller?.recordLiveEdit(vaultPath, currentContent, "edit: live", (branchName) => {
            this.notifyBifurcation(branchName);
          });
        },
        onGroupBoundary: (vaultPath, closedContent, nextContent) => {
          void this.handleGroupBoundary(vaultPath, closedContent, nextContent);
        },
        onIdleSeal: (vaultPath, currentContent) => {
          void this.controller?.closeEditGroup(vaultPath, currentContent, "edit: idle-flush", (branchName) => {
            this.notifyBifurcation(branchName);
          });
        },
        onUndo: (vaultPath, view) => {
          void this.performUndo(vaultPath, view);
        },
        onRedo: (vaultPath, view) => {
          void this.performRedo(vaultPath, view);
        },
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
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
      void this.flushActiveEditor("edit: window-blur");
    });

    // Intercepta Ctrl+Z / Ctrl+Y em fase de captura antes que o keymap nativo do Obsidian/CM6 atue
    this.registerDomEvent(
      window,
      "keydown",
      (evt: KeyboardEvent) => {
        if (!(evt.ctrlKey || evt.metaKey) || evt.altKey) return;
        if (document.querySelector(".modal-container")) return;
        if (!(evt.target instanceof HTMLElement) || !evt.target.closest(".cm-editor")) return;

        const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = mdView?.file;
        if (!mdView || !isMarkdownFile(file)) return;
        const cmView = this.getCmView(mdView);
        if (!cmView) return;

        const key = evt.key.toLowerCase();
        if (key === "z" && !evt.shiftKey) {
          evt.preventDefault();
          evt.stopImmediatePropagation();
          void this.performUndo(file.path, cmView);
        } else if (key === "y" || (key === "z" && evt.shiftKey)) {
          evt.preventDefault();
          evt.stopImmediatePropagation();
          void this.performRedo(file.path, cmView);
        }
      },
      { capture: true }
    );

    this.addRibbonIcon("history", "Abrir Histórico de Auditoria", () => {
      this.openAuditModal();
    });

    this.addCommand({
      id: "open-audit-modal",
      name: "Abrir histórico de auditoria da nota atual",
      callback: () => this.openAuditModal(),
    });

    this.addCommand({
      id: "audit-flush-commit",
      name: "Salvar snapshot de auditoria agora",
      callback: () => {
        void this.flushActiveEditor("manual: snapshot");
      },
    });

    this.addCommand({
      id: "audit-undo",
      name: "Desfazer via histórico Git (Audit Undo)",
      callback: () => {
        const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = mdView?.file;
        if (!mdView || !isMarkdownFile(file)) return;
        const cmView = this.getCmView(mdView);
        if (cmView) {
          void this.performUndo(file.path, cmView);
        }
      },
    });

    this.addCommand({
      id: "audit-redo",
      name: "Refazer via histórico Git (Audit Redo)",
      callback: () => {
        const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = mdView?.file;
        if (!mdView || !isMarkdownFile(file)) return;
        const cmView = this.getCmView(mdView);
        if (cmView) {
          void this.performRedo(file.path, cmView);
        }
      },
    });

    this.addSettingTab(new AuditSettingTab(this.app, this));

    // Garante rastreamento da nota já aberta ao iniciar o plugin
    const initialFile = this.getActiveMarkdownFile();
    if (initialFile) {
      this.lastActiveMdPath = initialFile.path;
      const content = await this.app.vault.read(initialFile);
      await this.controller.ensureFileTracked(initialFile.path, content);
    }
  }

  async onunload(): Promise<void> {
    await this.flushActiveEditor("edit: unload");
    await this.engine?.dispose();
    this.engine = null;
    this.controller = null;
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
  }

  private getActiveMarkdownFile(): TFile | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view && isMarkdownFile(view.file) ? view.file : null;
  }

  private getCmView(mdView: MarkdownView): EditorView | null {
    const editor = mdView.editor as unknown as { cm?: EditorView };
    return editor?.cm ?? null;
  }

  private notifyBifurcation(branchName: string): void {
    if (this.settings.notifyOnBifurcation) {
      new Notice(`Nova bifurcação criada: ${branchName}`);
    }
  }

  private async handleGroupBoundary(vaultPath: string, closedContent: string, nextContent: string): Promise<void> {
    if (!this.controller) return;
    await this.controller.closeEditGroup(vaultPath, closedContent, "edit: undo-group", (branchName) => {
      this.notifyBifurcation(branchName);
    });
    this.controller.recordLiveEdit(vaultPath, nextContent, "edit: live", (branchName) => {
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

    if (this.lastActiveMdPath) {
      const prevAbstract = this.app.vault.getAbstractFileByPath(this.lastActiveMdPath);
      if (isMarkdownFile(prevAbstract)) {
        const prevContent = await this.app.vault.read(prevAbstract);
        await this.controller.closeEditGroup(prevAbstract.path, prevContent, "edit: switch-note", (branchName) => {
          this.notifyBifurcation(branchName);
        });
      }
    }

    const currentFile = this.getActiveMarkdownFile();
    this.lastActiveMdPath = currentFile?.path ?? null;
    if (currentFile) {
      const content = await this.app.vault.read(currentFile);
      await this.controller.ensureFileTracked(currentFile.path, content);
    }
  }

  private async handleFileRename(oldPath: string, file: TFile): Promise<void> {
    if (!this.controller) return;
    const content = await this.app.vault.read(file);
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

  private openAuditModal(): void {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!mdView || !isMarkdownFile(file) || !this.engine || !this.controller) {
      new Notice("Abra uma nota Markdown para inspecionar o histórico de auditoria.");
      return;
    }

    const modal = new AuditHistoryModal(
      this.app,
      file.path,
      this.engine,
      this.controller,
      async (_branchName, _commitSha, content) => {
        const cmView = this.getCmView(mdView);
        await this.controller!.withSuppressed(file.path, async () => {
          if (cmView) {
            replaceEditorContent(cmView, content);
          } else {
            await this.app.vault.modify(file, content);
          }
        });
      }
    );
    modal.open();
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as StoredPluginData | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw?.settings ?? {});
    this.auditState = raw?.auditState ?? { cursors: {} };
  }

  private async savePluginData(): Promise<void> {
    const payload: StoredPluginData = {
      settings: this.settings,
      auditState: this.auditState,
    };
    await this.saveData(payload);
  }
}

class AuditSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ObsidianAuditPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Autor dos commits")
      .setDesc("Nome registrado nos commits de auditoria.")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.authorName)
          .onChange(async (value) => {
            this.plugin.settings.authorName = value.trim() || DEFAULT_SETTINGS.authorName;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("E-mail do autor")
      .setDesc("E-mail registrado nos commits de auditoria.")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.authorEmail)
          .onChange(async (value) => {
            this.plugin.settings.authorEmail = value.trim() || DEFAULT_SETTINGS.authorEmail;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Pausa para flush automático (ms)")
      .setDesc("Tempo de inatividade após digitar para garantir commit de segurança.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.idleFlushMs))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (!Number.isNaN(parsed) && parsed >= 300) {
              this.plugin.settings.idleFlushMs = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Notificar ao criar bifurcação")
      .setDesc("Exibe um aviso quando uma edição após Ctrl+Z cria uma nova branch de ponta.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.notifyOnBifurcation)
          .onChange(async (value) => {
            this.plugin.settings.notifyOnBifurcation = value;
            await this.plugin.saveSettings();
          })
      );
  }
}

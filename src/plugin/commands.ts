import { MarkdownView, Notice, type Plugin, type TFile } from "obsidian";
import { replaceEditorContent } from "../editor/cm6-audit-extension";
import { formatCommitMessage } from "../git/commit-message";
import type { AuditPluginSettings } from "../settings/settings-model";
import { AuditHistoryModal } from "../ui/audit-modal";
import type { AuditServices } from "./audit-services";
import { findMarkdownView, getCmView, isTrackedNoteFile } from "./workspace-notes";

export interface AuditCommandsContext {
  services: () => AuditServices | null;
  getSettings: () => AuditPluginSettings;
  flushActiveEditor: (reason: string) => Promise<void>;
  syncNow: () => Promise<void>;
}

/** Comandos da paleta e item "Histórico de Auditoria" no menu de arquivo. */
export function registerAuditCommands(plugin: Plugin, ctx: AuditCommandsContext): void {
  const commands: Array<{ id: string; name: string; run: () => unknown; hotkey?: string }> = [
    {
      id: "open-audit-modal",
      name: "Abrir histórico de auditoria da nota atual",
      hotkey: "h",
      run: () => openAuditModal(plugin, ctx),
    },
    { id: "copy-ipld-root-cid", name: "Copiar CID raiz IPLD do repositório", run: () => copyIpldRootCid(ctx) },
    {
      id: "export-ipld-car",
      name: "Exportar pacote IPLD (.car) para sincronização",
      run: () => exportIpldCar(ctx),
    },
    {
      id: "import-ipld-car",
      name: "Importar pacote IPLD (.car) e restaurar notas",
      run: () => ctx.services()?.materializer.importCarWithNativePicker(ctx.getSettings().syncChain.deviceIpns),
    },
    { id: "sync-chain-now", name: "Sincronizar agora", run: () => ctx.syncNow() },
    {
      id: "copy-sync-chain-invite",
      name: "Copiar convite da cadeia de sincronização",
      run: () => ctx.services()?.sync.copyInvite(),
    },
  ];

  for (const command of commands) {
    plugin.addCommand({
      id: command.id,
      name: command.name,
      ...(command.hotkey ? { hotkeys: [{ modifiers: ["Mod", "Shift"], key: command.hotkey }] } : {}),
      callback: () => {
        void command.run();
      },
    });
  }

  plugin.registerEvent(
    plugin.app.workspace.on("file-menu", (menu, file) => {
      if (!isTrackedNoteFile(file)) return;
      menu.addItem((item) => {
        item
          .setTitle("Histórico de Auditoria")
          .setIcon("history")
          .onClick(() => {
            void openAuditModal(plugin, ctx, file);
          });
      });
    })
  );
}

async function copyIpldRootCid(ctx: AuditCommandsContext): Promise<void> {
  const bridge = ctx.services()?.engine.getIpldBridge();
  if (!bridge) {
    new Notice("Repositório IPLD ainda não inicializado.");
    return;
  }

  const cidStr = ((await bridge.getRootCid()) ?? (await bridge.syncRoot())).toString();
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(cidStr);
      new Notice(`CID raiz IPLD copiado: ${cidStr}`);
      return;
    }
  } catch {
    // sem área de transferência: mostra o CID no aviso
  }
  new Notice(`CID raiz IPLD: ${cidStr}`);
}

async function exportIpldCar(ctx: AuditCommandsContext): Promise<void> {
  const materializer = ctx.services()?.materializer;
  if (!materializer) {
    new Notice("Motor Git/IPLD ainda não inicializado.");
    return;
  }
  await ctx.flushActiveEditor(formatCommitMessage("edit", "group_closed"));
  await materializer.exportCarWithNativePicker();
}

async function openAuditModal(plugin: Plugin, ctx: AuditCommandsContext, targetFile?: TFile): Promise<void> {
  const app = plugin.app;
  const s = ctx.services();
  const mdView = app.workspace.getActiveViewOfType(MarkdownView);
  const activeFile = targetFile ?? mdView?.file ?? app.workspace.getActiveFile();
  if (!isTrackedNoteFile(activeFile) || !s) {
    new Notice("Abra uma nota Markdown para inspecionar o histórico de auditoria.");
    return;
  }

  s.sync.scheduler.requestFileSyncThrottled(activeFile.path);

  try {
    if (mdView?.file?.path === activeFile.path) {
      await ctx.flushActiveEditor(formatCommitMessage("edit", "open_modal"));
    } else {
      await s.controller.closeEditGroup(activeFile.path, undefined, formatCommitMessage("edit", "open_modal"));
    }
  } catch (err) {
    console.error("Audit flush before modal failed:", err);
  }

  new AuditHistoryModal(
    app,
    activeFile.path,
    s.engine,
    s.controller,
    async (_branchName, _commitSha, content) => {
      const targetView = findMarkdownView(app, activeFile.path);
      const cmView = targetView ? getCmView(targetView) : null;
      await s.controller.withSuppressed(activeFile.path, async () => {
        if (cmView) {
          replaceEditorContent(cmView, content);
        } else {
          await app.vault.modify(activeFile, content);
        }
      });
    },
    {
      localDeviceIpns: ctx.getSettings().syncChain.deviceIpns,
      resolveDeviceName: (ipnsKey) => s.engine.getIpldBridge().getPeerDisplayName(ipnsKey) ?? null,
    }
  ).open();
}

import { type App, Notice } from "obsidian";
import type { SyncOrchestrator } from "../../sync/sync-orchestrator";
import type { AuditPluginSettings } from "../settings-model";

/** O que a aba de configurações precisa do plugin. */
export interface AuditSettingsHost {
  settings: AuditPluginSettings;
  saveSettings(): Promise<void>;
  onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void>;
  getDetectedExternalSync(): string | null;
  /** Sincronização do vault; `null` antes do motor iniciar ou após descarregar. */
  readonly sync: SyncOrchestrator | null;
  /** Fecha a edição em andamento e sincroniza. */
  syncNow(): Promise<void>;
  openRecentLogsModal(): void;
}

/** Contexto comum a todas as seções da aba. */
export interface SettingsSectionContext {
  app: App;
  host: AuditSettingsHost;
  /** Redesenha a aba inteira (após mudar estado da cadeia). */
  refresh: () => void;
}

/** Bloco com título, no estilo das demais seções. */
export function createSection(containerEl: HTMLElement, title: string, heading: "h3" | "h4" = "h3"): HTMLElement {
  const section = containerEl.createDiv({ cls: "audit-settings-section" });
  section.createEl(heading, { text: title, cls: "audit-settings-section-title" });
  return section;
}

/** Executa uma ação da tela e mostra o erro num aviso em vez de deixá-lo escapar. */
export async function runWithNotice(action: () => Promise<void>, fallbackMessage: string): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (err) {
    new Notice(err instanceof Error ? err.message : fallbackMessage);
    return false;
  }
}

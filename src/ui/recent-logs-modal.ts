import { App, Modal } from "obsidian";
import type {
  SyncLogDirection,
  SyncLogEntry,
  SyncLogPage,
  SyncLogStore,
} from "extramobs-sync-chain";

export interface RecentLogsModalOptions {
  logStore: SyncLogStore;
  pageSize?: number;
}

const DIRECTION_LABEL: Record<SyncLogDirection, string> = {
  out: "↑ Enviado",
  in: "↓ Recebido",
  local: "• Local",
};

function formatLogTimestamp(ms: number): string {
  if (!ms || ms <= 0) return "Data desconhecida";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Modal paginado para exibir logs locais da cadeia de sincronização dos últimos 7 dias,
 * carregando do disco apenas os chunks correspondentes à página atual.
 */
export class RecentLogsModal extends Modal {
  private currentPage = 1;
  private loading = false;
  private closed = false;
  private listEl!: HTMLElement;
  private pageInfoEl!: HTMLElement;
  private prevBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private refreshBtn!: HTMLButtonElement;

  constructor(
    app: App,
    private readonly options: RecentLogsModalOptions
  ) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    const { contentEl, modalEl } = this;
    modalEl.addClass("audit-recent-logs-modal");
    contentEl.empty();

    const headerEl = contentEl.createDiv({ cls: "audit-recent-logs-header" });
    headerEl.createEl("h3", {
      text: "Logs da cadeia de sincronização (últimos 7 dias)",
      cls: "audit-recent-logs-title",
    });

    this.refreshBtn = headerEl.createEl("button", {
      text: "Atualizar",
      cls: "audit-recent-logs-refresh-btn",
    });
    this.refreshBtn.addEventListener("click", () => {
      if (!this.loading) {
        void this.renderPage(1);
      }
    });

    this.listEl = contentEl.createDiv({ cls: "audit-recent-logs-list" });

    const footerEl = contentEl.createDiv({ cls: "audit-recent-logs-footer" });
    this.prevBtn = footerEl.createEl("button", {
      text: "← Anterior",
      cls: "audit-recent-logs-nav-btn",
    });
    this.pageInfoEl = footerEl.createSpan({
      text: "Página 1",
      cls: "audit-recent-logs-page-info",
    });
    this.nextBtn = footerEl.createEl("button", {
      text: "Próxima →",
      cls: "audit-recent-logs-nav-btn",
    });

    this.prevBtn.addEventListener("click", () => {
      if (!this.loading && this.currentPage > 1) {
        void this.renderPage(this.currentPage - 1);
      }
    });

    this.nextBtn.addEventListener("click", () => {
      if (!this.loading) {
        void this.renderPage(this.currentPage + 1);
      }
    });

    void this.renderPage(1);
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async renderPage(pageNumber: number): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.prevBtn.disabled = true;
    this.nextBtn.disabled = true;
    this.refreshBtn.disabled = true;
    this.listEl.empty();
    this.listEl.createDiv({
      cls: "audit-recent-logs-empty",
      text: "Carregando registros...",
    });

    try {
      const pageData = await this.options.logStore.loadPage(
        pageNumber,
        this.options.pageSize ?? 25
      );
      if (this.closed) return;
      this.currentPage = pageData.page;
      this.renderPageData(pageData);
    } catch (err) {
      if (this.closed) return;
      this.listEl.empty();
      this.listEl.createDiv({
        cls: "audit-recent-logs-empty",
        text: err instanceof Error ? err.message : "Erro ao carregar logs.",
      });
      this.pageInfoEl.setText(`Página ${this.currentPage}`);
    } finally {
      this.loading = false;
      this.refreshBtn.disabled = false;
    }
  }

  private renderPageData(data: SyncLogPage): void {
    this.listEl.empty();

    if (data.items.length === 0) {
      this.listEl.createDiv({
        cls: "audit-recent-logs-empty",
        text: "Nenhuma operação de sincronização registrada nos últimos 7 dias.",
      });
    } else {
      for (const entry of data.items) {
        this.renderEntry(entry);
      }
    }

    this.prevBtn.disabled = !data.hasPrevPage;
    this.nextBtn.disabled = !data.hasNextPage;
    this.pageInfoEl.setText(`Página ${data.page} · ${data.items.length} registro(s)`);
  }

  private renderEntry(entry: SyncLogEntry): void {
    const row = this.listEl.createDiv({ cls: "audit-recent-log-item" });
    const top = row.createDiv({ cls: "audit-recent-log-top" });

    top.createSpan({
      cls: `audit-commit-badge is-level-${entry.level}`,
      text: DIRECTION_LABEL[entry.direction],
    });

    top.createSpan({
      cls: "audit-recent-log-op",
      text: entry.operation,
    });

    row.createDiv({
      cls: "audit-recent-log-detail",
      text: entry.summary,
    });

    if (entry.details) {
      row.createDiv({
        cls: "audit-recent-log-meta",
        text: entry.details,
      });
    }

    row.createDiv({
      cls: "audit-recent-log-meta",
      text: formatLogTimestamp(entry.timestampMs),
    });
  }
}

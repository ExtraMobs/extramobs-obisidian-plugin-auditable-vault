import { Notice, Setting } from "obsidian";
import type { SyncTransportStatus } from "extramobs-sync-chain";
import { confirmLeaveChain, promptChainPassword, promptChainSetup } from "../../ui/chain-password-modal";
import { formatLocalDateTime } from "../../ui/time-format";
import { createSection, runWithNotice, type SettingsSectionContext } from "./section-context";

/** Sincronização em cadeia: outro sincronizador, estado, este aparelho e os demais aparelhos. */
export function renderSyncSection(containerEl: HTMLElement, ctx: SettingsSectionContext): void {
  const section = createSection(containerEl, "Sincronização");
  renderExternalSyncSetting(section, ctx);

  if (!ctx.host.settings.syncChain.enabled) {
    renderActivateChain(section, ctx);
    return;
  }

  const status = ctx.host.sync?.getStatus() ?? "disconnected";
  renderChainStatus(section, ctx, status);
  renderThisDevice(section, ctx);
  renderDevices(section, ctx, status);
}

function renderExternalSyncSetting(section: HTMLElement, { host, refresh }: SettingsSectionContext): void {
  const sync = host.settings.syncChain;
  const detected = host.getDetectedExternalSync();
  const desc = createFragment((frag) => {
    frag.appendText(
      detected ? `Detectado neste dispositivo: ${detected}. ` : "Nenhum outro sincronizador detectado. "
    );
    frag.appendText(
      "Quando ativo, a sincronização em cadeia leva só o histórico e deixa as notas com o outro serviço; " +
        "mudanças que chegarem por ele são registradas como chegada externa e repassadas aos demais dispositivos."
    );
    frag.createEl("br");
    frag.createEl("strong", {
      text: "Recomendado: use apenas uma forma de sincronização. Combinar várias pode gerar conflitos.",
    });
  });

  new Setting(section)
    .setName("Outro sincronizador de notas")
    .setDesc(desc)
    .addDropdown((dropdown) =>
      dropdown
        .addOption("auto", `Automático (${detected ?? "nenhum detectado"})`)
        .addOption("on", "Sim, as notas chegam por outro serviço")
        .addOption("off", "Não, a cadeia sincroniza as notas")
        .setValue(sync.externalFileSync)
        .onChange(async (value) => {
          sync.externalFileSync = value === "on" || value === "off" ? value : "auto";
          await host.saveSettings();
          refresh();
        })
    );
}

function renderActivateChain(section: HTMLElement, { app, host, refresh }: SettingsSectionContext): void {
  new Setting(section)
    .setName("Sincronização em cadeia")
    .setDesc("Sincronize suas notas e todo o histórico entre seus dispositivos de forma opcional.")
    .addButton((btn) =>
      btn
        .setButtonText("Ativar sincronização")
        .setCta()
        .onClick(async () => {
          const result = await promptChainSetup(app);
          if (!result) return;
          await runWithNotice(async () => {
            if (result.action === "create") {
              await host.sync?.activateNewChain(result.password);
            } else {
              await host.sync?.joinWithInvite(result.inviteCode, result.password);
            }
            refresh();
          }, "Erro ao ativar a sincronização.");
        })
    );
}

function renderChainStatus(
  section: HTMLElement,
  { app, host, refresh }: SettingsSectionContext,
  status: SyncTransportStatus
): void {
  const stats = host.sync?.getNetworkStats() ?? { connectedPeers: 0, channelSubscribers: 0, listenMultiaddrs: [] };
  const statusSetting = new Setting(section)
    .setName("Estado da cadeia")
    .setDesc(
      status === "connected"
        ? `Conectado · ${stats.connectedPeers} peer(s) na rede · ${stats.channelSubscribers} no canal.`
        : `Sincronização ativa em cadeia (${status}).`
    );

  if (status === "connected") {
    statusSetting.addButton((btn) =>
      btn.setButtonText("Sincronizar").onClick(async () => {
        await runWithNotice(async () => {
          await host.syncNow();
          refresh();
        }, "Erro ao sincronizar.");
      })
    );
    return;
  }

  statusSetting.addButton((btn) =>
    btn
      .setButtonText("Desbloquear cadeia")
      .setCta()
      .onClick(async () => {
        const hasCreds = Boolean(host.sync?.hasActiveCredentials()) || Boolean(host.settings.syncChain.savedCredentials);
        const pwd = hasCreds ? undefined : await promptChainPassword(app, "unlock");
        if (!hasCreds && !pwd) return;
        await runWithNotice(async () => {
          await host.sync?.connect(pwd ?? undefined);
          refresh();
        }, "Erro ao conectar à cadeia.");
      })
  );
}

function renderThisDevice(section: HTMLElement, { host }: SettingsSectionContext): void {
  const sync = host.settings.syncChain;

  new Setting(section)
    .setName("Nome deste dispositivo")
    .setDesc("Um nome amigável para o IPNS")
    .addText((text) =>
      text
        .setPlaceholder("Ex.: Meu-PC / SM-S928B")
        .setValue(sync.deviceName)
        .onChange(async (value) => {
          sync.deviceName = value.trim();
          await host.saveSettings();
        })
    );

  new Setting(section)
    .setName("ID IPNS")
    .setDesc("Identificador único deste dispositivo na cadeia.")
    .addText((text) => {
      text.setValue(sync.deviceIpns || "");
      text.inputEl.readOnly = true;
      text.inputEl.addClass("audit-ipns-readonly");
    })
    .addExtraButton((btn) =>
      btn
        .setIcon("copy")
        .setTooltip("Copiar ID IPNS")
        .onClick(async () => {
          if (!sync.deviceIpns) return;
          if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(sync.deviceIpns);
            new Notice("ID IPNS copiado.");
          }
        })
    );

  new Setting(section)
    .setName("Lembrar credencial da cadeia neste dispositivo")
    .setDesc("Por padrão a chave derivada fica apenas em memória. Ative para reconectar automaticamente.")
    .addToggle((toggle) =>
      toggle.setValue(sync.rememberCredentials).onChange(async (value) => {
        sync.rememberCredentials = value;
        if (value) {
          await host.sync?.persistSessionCredentials();
        } else {
          sync.savedCredentials = null;
          await host.sync?.clearSavedCredentials();
        }
        await host.saveSettings();
      })
    );
}

function renderDevices(
  section: HTMLElement,
  { app, host, refresh }: SettingsSectionContext,
  status: SyncTransportStatus
): void {
  new Setting(section)
    .setName("Dispositivos na cadeia")
    .setDesc("Adicione outro aparelho por convite ou saia da cadeia neste dispositivo.")
    .addButton((btn) =>
      btn
        .setButtonText("Adicionar dispositivo por convite")
        .setCta()
        .onClick(async () => {
          await runWithNotice(async () => {
            await host.sync?.copyInvite();
          }, "Erro ao gerar convite.");
        })
    )
    .addButton((btn) =>
      btn
        .setButtonText("Sair")
        .setWarning()
        .onClick(async () => {
          if (!(await confirmLeaveChain(app))) return;
          await runWithNotice(async () => {
            await host.sync?.leaveChain();
            refresh();
          }, "Erro ao sair da cadeia.");
        })
    );

  const peers = host.sync?.getPeers() ?? [];
  const peersListEl = section.createDiv({ cls: "audit-sync-peers-list" });
  if (peers.length === 0) {
    peersListEl.createDiv({ cls: "audit-sync-peer-ipns", text: "Nenhum dispositivo registrado ainda." });
    return;
  }

  const isConnected = status === "connected";
  for (const peer of peers) {
    const row = peersListEl.createDiv({ cls: "audit-sync-peer-item" });
    const info = row.createDiv({ cls: "audit-sync-peer-info" });
    const header = info.createDiv({ cls: "audit-sync-peer-header" });
    header.createSpan({
      cls: "audit-sync-peer-name",
      text: peer.isCurrent ? `${peer.deviceName} (Este dispositivo)` : peer.deviceName,
    });
    header.createSpan({
      cls: "audit-sync-peer-meta",
      text: formatLastActive(peer.lastActiveAt, peer.isCurrent, isConnected),
    });
    info.createSpan({ cls: "audit-sync-peer-ipns", text: peer.ipnsKey });

    if (peer.isCurrent) continue;
    const removeBtn = row.createEl("button", { cls: "audit-sync-peer-remove-btn mod-warning", text: "Remover" });
    removeBtn.addEventListener("click", () => {
      removeBtn.disabled = true;
      void runWithNotice(async () => {
        await host.sync?.removePeer(peer.ipnsKey);
        refresh();
      }, "Erro ao remover dispositivo da cadeia.").then((ok) => {
        if (!ok) removeBtn.disabled = false;
      });
    });
  }
}

function formatLastActive(ts: number, isCurrent: boolean, isConnected: boolean): string {
  if (isCurrent && isConnected) return "Ativo agora";
  if (!ts || ts <= 0) return "Atividade desconhecida";
  const diffMs = Math.max(0, Date.now() - ts);
  if (diffMs < 60_000) return "Ativo agora";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Última atividade: há ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Última atividade: há ${hours} h`;
  return `Última atividade: ${formatLocalDateTime(ts)}`;
}

import type { App } from "obsidian";
import {
  HybridChainAuth,
  type SerializedChainCredentials,
  SyncChainManager,
  type SyncChainInvite,
  type SyncNetworkStats,
} from "extramobs-sync-chain";
import { ChainJoinProgressModal } from "../ui/chain-password-modal";

const JOIN_POLL_INTERVAL_MS = 5_000;
const JOIN_POLL_TIMEOUT_S = 60;

export interface InviteChainKeys {
  chainSaltHex: string;
  chainFingerprint: string;
}

/**
 * Confere a senha (ou a credencial já salva) contra o convite e devolve o sal e a impressão digital da cadeia.
 * Lança erro com mensagem para o usuário quando não confere.
 */
export async function resolveInviteChainKeys(
  invite: SyncChainInvite,
  password: string | undefined,
  cachedCredentials: SerializedChainCredentials | null
): Promise<InviteChainKeys> {
  if (password) {
    const decrypted = await SyncChainManager.decryptInvite(invite, password);
    const chainSaltHex = decrypted.chainSaltHex ?? "";
    const candidate = await HybridChainAuth.fromPassword(password, invite.topic, chainSaltHex || undefined);
    if ((await candidate.getPublicKeyFingerprint()) !== decrypted.chainFingerprint) {
      throw new Error("Senha incorreta para este convite.");
    }
    return { chainSaltHex, chainFingerprint: decrypted.chainFingerprint };
  }

  if (!cachedCredentials) {
    throw new Error("Informe a senha da cadeia para entrar.");
  }
  const chainFingerprint = invite.version === 2 ? invite.chainFingerprint : "";
  const candidate = HybridChainAuth.fromSerializedCredentials(cachedCredentials);
  if (!chainFingerprint || (await candidate.getPublicKeyFingerprint()) !== chainFingerprint) {
    throw new Error("Credencial salva não corresponde a este convite.");
  }
  return { chainSaltHex: candidate.getChainSaltHex() ?? "", chainFingerprint };
}

/**
 * Modal de progresso da entrada na cadeia: mostra etapas, pede a raiz periodicamente
 * e fecha quando a primeira sincronização chega (`finish`) ou o usuário fecha a janela.
 */
export class JoinProgress {
  private readonly modal: ChainJoinProgressModal;
  private timer: number | null = null;
  private closed = false;

  constructor(
    app: App,
    private readonly onClosed: () => void
  ) {
    this.modal = new ChainJoinProgressModal(app, () => this.close());
    this.modal.open();
  }

  setStage(text: string): void {
    this.modal.setStage(text);
  }

  /** Atualiza o estado da rede e repete o pedido de raiz até o tempo limite. */
  startPolling(getStats: () => SyncNetworkStats, requestRootSync: () => void): void {
    let elapsed = 0;
    this.timer = window.setInterval(() => {
      elapsed += JOIN_POLL_INTERVAL_MS / 1000;
      const stats = getStats();
      const hasRelay = stats.listenMultiaddrs.some((a) => a.includes("/p2p-circuit"));
      this.modal.setPeerInfo(
        `Rede IPFS: ${stats.connectedPeers} peer(s) · Relay: ${hasRelay ? "OK" : "aguardando"} · No canal: ${stats.channelSubscribers}`
      );
      if (elapsed >= JOIN_POLL_TIMEOUT_S) {
        this.modal.setStage("Aguardando outros dispositivos ficarem online...");
        this.stopPolling();
        return;
      }
      requestRootSync();
    }, JOIN_POLL_INTERVAL_MS);
  }

  /** Sincronização concluída: encerra o modal mostrando sucesso. */
  finish(): void {
    if (this.closed) return;
    this.close();
    this.modal.finish();
  }

  private stopPolling(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPolling();
    this.onClosed();
  }
}

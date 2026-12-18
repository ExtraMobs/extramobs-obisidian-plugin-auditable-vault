import type { CID } from "multiformats/cid";
import type { HybridChainAuth, IRootVerifier } from "../crypto/chain-auth";

export interface SyncPeerRecord {
  ipnsKey: string;
  deviceName: string;
  addedAt: number;
  lastActiveAt?: number;
  removedAt?: number;
}

export interface RepoResetState {
  resetId: string;
  resetAt: number;
  clearVault: boolean;
  resetByIpns: string;
  resetByDeviceName: string;
}

export type RemoteRootInspection =
  | { valid: false; reason: string }
  | {
      valid: true;
      remoteHasUpdates: boolean;
      localHasUpdatesForRemote: boolean;
      pendingRemoteReset?: RepoResetState;
    };

export interface ItemSyncContext {
  itemPath: string;
  branchCid: string | null;
  renameHistory: string[];
}

export interface MatchedSyncItem {
  itemPath: string;
  branchName: string;
  branchCid: string;
}

/**
 * Contrato de estado do projeto hospedeiro para a Sync Chain.
 * Permite acoplar o protocolo P2P a qualquer engine de persistência (Git, SQLite, CRDT, etc.).
 */
export interface ISyncStateAdapter<TApplyResult = unknown> {
  getRootCidString(): Promise<string | null>;
  syncRoot(): Promise<string>;
  hasLocalData(): Promise<boolean>;
  setAuth(auth: HybridChainAuth | null): void;
  verifyCurrentSignedRoot(
    verifier: IRootVerifier
  ): Promise<{ hasSignedRoot: boolean; valid: boolean }>;

  getPeers(): SyncPeerRecord[];
  registerPeer(peer: SyncPeerRecord): void;
  touchPeerActivity(ipnsKey: string, deviceName: string, timestampMs: number): void;
  removePeer(ipnsKey: string, removedAt: number): boolean;

  inspectRemoteRoot(
    remoteCid: CID,
    rootBytes: Uint8Array,
    verifier: IRootVerifier,
    localDeviceIpns: string,
    senderIpns?: string
  ): Promise<RemoteRootInspection>;

  /**
   * CIDs locais que bastam para o peer remoto parar o percurso do DAG ao montar o delta
   * (ex.: a raiz e as pontas das refs). Não precisa listar o histórico inteiro.
   */
  collectKnownCids(rootCid: CID): Promise<Set<string>>;
  /** `false` se falta algum bloco abaixo de `cid` no disco local (ex.: gravação interrompida). Ausente: supõe completo. */
  isDagComplete?(cid: CID): Promise<boolean>;
  applyImportedRoot(remoteCidStr: string, blocksFetched: number): Promise<TApplyResult>;
  summarizeApplyResult?(result: TApplyResult): string;

  getItemSyncContext?(itemPath: string): Promise<ItemSyncContext>;
  findItemForSyncRequest?(
    itemPath: string,
    renameHistory: string[]
  ): Promise<MatchedSyncItem | null>;
  applyImportedItem?(branchName: string, branchCid: CID): Promise<void>;
}

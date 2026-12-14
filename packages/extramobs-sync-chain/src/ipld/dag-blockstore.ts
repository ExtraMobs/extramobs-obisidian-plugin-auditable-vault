import type { CID } from "multiformats/cid";

/**
 * Abstração agnóstica de blockstore DAG IPLD para o transporte P2P (`HeliaP2pTransport` / `helia-rpc`).
 * Permite reutilizar o protocolo sobre qualquer estrutura IPLD (Git, DAG-CBOR genérico, etc.).
 */
export interface IDagBlockstore {
  has(cid: CID): Promise<boolean>;
  get(cid: CID): Promise<Uint8Array>;
  put(cid: CID, bytes: Uint8Array): Promise<unknown>;
  walkDag(rootCid: CID, stopAt?: Set<string>): AsyncGenerator<{ cid: CID; bytes: Uint8Array }>;
  extractLinks(cid: CID, bytes: Uint8Array): CID[];
  toHeliaBlockstore(): Record<string, unknown>;
}

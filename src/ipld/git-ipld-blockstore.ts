import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  NoopBlockTransform,
  type IBlockTransform,
  type IDagBlockstore,
} from "extramobs-sync-chain";
import type { GitObjectStore } from "../git/git-object-store";
import { joinPosix, type IBinaryStorageAdapter } from "../git/storage-adapter";
import {
  cidToGitSha,
  DAG_CBOR_CODEC,
  extractGitObjectLinks,
  GIT_RAW_CODEC,
} from "./git-cid";

/**
 * Interface de Blockstore compatível com Helia (`get / put / has / delete`).
 */
export interface IpldBlockstore {
  get(cid: CID): Promise<Uint8Array>;
  put(cid: CID, bytes: Uint8Array): Promise<CID>;
  has(cid: CID): Promise<boolean>;
  delete(cid: CID): Promise<void>;
}

const IPLD_BLOCKS_DIR = ".git/ipld/blocks";

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function collectCidsFromValue(value: unknown, out: CID[]): void {
  if (value === null || value === undefined || typeof value !== "object") return;
  const maybeCid = CID.asCID(value);
  if (maybeCid) {
    out.push(maybeCid);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCidsFromValue(item, out);
    }
    return;
  }
  if (value instanceof Uint8Array) return;
  for (const prop of Object.values(value as Record<string, unknown>)) {
    collectCidsFromValue(prop, out);
  }
}

/**
 * Blockstore IPLD com armazenamento único:
 * - Blocos `git-raw` (`0x78`) são lidos e gravados direto em `.git/objects/xx/yyyy...`
 * - Blocos `dag-cbor` (`0x71`) ficam em `.git/ipld/blocks/<cid>.cbor`
 * - Suporta pipeline extensível `IBlockTransform` para futura criptografia simétrica de blocos.
 */
export class GitIpldBlockstore implements IpldBlockstore, IDagBlockstore {
  private transform: IBlockTransform;
  private readonly recentCborCache = new Map<string, Uint8Array>();
  // Blocos dag-cbor gravados por este processo: candidatos à limpeza quando nenhuma raiz os aponta
  private readonly sessionCborCids = new Set<string>();
  // Blocos com o sub-DAG inteiro no disco (conteúdo imutável); esquecido quando algo é apagado
  private readonly completeCids = new Set<string>();

  constructor(
    private readonly objects: GitObjectStore,
    private readonly storage: IBinaryStorageAdapter,
    blockTransform?: IBlockTransform
  ) {
    this.transform = blockTransform ?? new NoopBlockTransform();
  }

  private rememberRecentCbor(cid: CID, rawBytes: Uint8Array): void {
    const key = cid.toString();
    this.recentCborCache.delete(key);
    this.recentCborCache.set(key, new Uint8Array(rawBytes));
    if (this.recentCborCache.size > 16) {
      const oldest = this.recentCborCache.keys().next().value;
      if (oldest) this.recentCborCache.delete(oldest);
    }
  }

  cborRelPath(cid: CID): string {
    return joinPosix(IPLD_BLOCKS_DIR, `${cid.toString()}.cbor`);
  }

  drainSessionCborCids(): string[] {
    const keys = Array.from(this.sessionCborCids);
    this.sessionCborCids.clear();
    return keys;
  }

  clearRecentCborCache(): void {
    this.recentCborCache.clear();
  }

  /** Esquece os caches de leitura; chamar depois de apagar blocos fora de `delete` (limpeza, reset). */
  clearCaches(): void {
    this.recentCborCache.clear();
    this.completeCids.clear();
  }

  /**
   * `true` se o bloco e tudo abaixo dele estão legíveis no disco. Só um bloco completo pode ser anunciado
   * como conhecido: o par remoto para de enviar nele, e um buraco abaixo (gravação interrompida) nunca voltaria.
   */
  async isComplete(rootCid: CID): Promise<boolean> {
    const done = new Map<string, boolean>();
    const stack: Array<{ cid: CID; children: CID[] | null }> = [{ cid: rootCid, children: null }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const key = top.cid.toString();
      if (top.children === null) {
        if (done.has(key) || this.completeCids.has(key)) {
          done.set(key, done.get(key) ?? true);
          stack.pop();
          continue;
        }
        const bytes = await this.readIfPresent(top.cid);
        if (!bytes) {
          done.set(key, false);
          stack.pop();
          continue;
        }
        top.children = this.extractLinks(top.cid, bytes);
        for (const child of top.children) {
          if (!done.has(child.toString())) stack.push({ cid: child, children: null });
        }
        continue;
      }
      // Filhos já avaliados (pilha): o bloco é completo se todos forem
      const complete = top.children.every((c) => done.get(c.toString()) ?? this.completeCids.has(c.toString()));
      done.set(key, complete);
      if (complete) this.completeCids.add(key);
      stack.pop();
    }
    return done.get(rootCid.toString()) ?? false;
  }

  setBlockTransform(transform: IBlockTransform): void {
    this.transform = transform;
    this.recentCborCache.clear();
  }

  async has(cid: CID): Promise<boolean> {
    if (cid.code === GIT_RAW_CODEC) {
      const sha = cidToGitSha(cid);
      if (!sha) return false;
      return this.objects.hasObject(sha);
    }
    if (cid.code === DAG_CBOR_CODEC) {
      if (this.recentCborCache.has(cid.toString())) return true;
      return this.storage.exists(this.cborRelPath(cid));
    }
    return false;
  }

  async get(cid: CID): Promise<Uint8Array> {
    if (cid.code === GIT_RAW_CODEC) {
      const sha = cidToGitSha(cid);
      if (!sha) {
        throw new Error(`CID git-raw inválido: ${cid.toString()}`);
      }
      const obj = await this.objects.readRawObject(sha);
      if (!obj) {
        throw new Error(`Objeto Git não encontrado para CID ${cid.toString()}`);
      }
      return obj.raw;
    }

    if (cid.code === DAG_CBOR_CODEC) {
      const cached = this.recentCborCache.get(cid.toString());
      if (cached) return new Uint8Array(cached);
      const rel = this.cborRelPath(cid);
      if (!(await this.storage.exists(rel))) {
        throw new Error(`Bloco dag-cbor não encontrado: ${cid.toString()}`);
      }
      const stored = await this.storage.readBinary(rel);
      const decoded = await this.transform.decode(stored);
      this.rememberRecentCbor(cid, decoded);
      return decoded;
    }

    throw new Error(`Codec IPLD não suportado: 0x${cid.code.toString(16)}`);
  }

  async put(cid: CID, bytes: Uint8Array): Promise<CID> {
    if (cid.code === GIT_RAW_CODEC) {
      const expectedSha = cidToGitSha(cid);
      if (!expectedSha) {
        throw new Error(`CID git-raw inválido: ${cid.toString()}`);
      }
      await this.objects.writeRawGitBytes(bytes, expectedSha);
      return cid;
    }

    if (cid.code === DAG_CBOR_CODEC) {
      if (cid.multihash.code === sha256.code) {
        const digest = await sha256.digest(bytes);
        if (!bytesEqual(digest.digest, cid.multihash.digest)) {
          throw new Error(`Hash SHA-256 divergente para bloco dag-cbor ${cid.toString()}`);
        }
      }
      const rel = this.cborRelPath(cid);
      if (!(await this.storage.exists(rel))) {
        const encoded = await this.transform.encode(bytes);
        await this.storage.writeBinary(rel, encoded);
        this.sessionCborCids.add(cid.toString());
      }
      this.rememberRecentCbor(cid, bytes);
      return cid;
    }

    throw new Error(`Codec IPLD não suportado: 0x${cid.code.toString(16)}`);
  }

  async delete(cid: CID): Promise<void> {
    if (cid.code === GIT_RAW_CODEC) {
      const sha = cidToGitSha(cid);
      if (!sha) return;
      this.completeCids.clear();
      await this.storage.remove(this.objects.objectRelPath(sha));
      return;
    }
    if (cid.code === DAG_CBOR_CODEC) {
      this.recentCborCache.delete(cid.toString());
      await this.storage.remove(this.cborRelPath(cid));
    }
  }

  async listCborBlockFiles(): Promise<string[]> {
    const listed = await this.storage.list(IPLD_BLOCKS_DIR);
    return listed.files;
  }

  extractLinks(cid: CID, bytes: Uint8Array): CID[] {
    if (cid.code === DAG_CBOR_CODEC) {
      const decoded = dagCbor.decode<unknown>(bytes);
      const children: CID[] = [];
      collectCidsFromValue(decoded, children);
      return children;
    }
    if (cid.code === GIT_RAW_CODEC) {
      return extractGitObjectLinks(bytes);
    }
    return [];
  }

  /** Bytes do bloco ou `null` se ausente; lê o objeto Git uma vez só, em vez de `has` seguido de `get`. */
  private async readIfPresent(cid: CID): Promise<Uint8Array | null> {
    if (cid.code === GIT_RAW_CODEC) {
      const sha = cidToGitSha(cid);
      return sha ? ((await this.objects.readRawObject(sha))?.raw ?? null) : null;
    }
    return (await this.has(cid)) ? this.get(cid) : null;
  }

  /**
   * Percorre o DAG a partir de `rootCid` (suportando `dag-cbor` e `git-raw`),
   * parando em quaisquer CIDs presentes em `stopAtCids` (para sync incremental delta).
   */
  async *walkDag(
    rootCid: CID,
    stopAtCids?: Set<string>
  ): AsyncGenerator<{ cid: CID; bytes: Uint8Array }> {
    const queue: CID[] = [rootCid];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const cid = queue.shift()!;
      const key = cid.toString();
      if (visited.has(key) || stopAtCids?.has(key)) continue;
      visited.add(key);

      const bytes = await this.readIfPresent(cid);
      if (!bytes) continue;
      yield { cid, bytes };

      if (cid.code === DAG_CBOR_CODEC) {
        const decoded = dagCbor.decode<unknown>(bytes);
        const childCids: CID[] = [];
        collectCidsFromValue(decoded, childCids);
        for (const child of childCids) {
          const childKey = child.toString();
          if (!visited.has(childKey) && !stopAtCids?.has(childKey)) {
            queue.push(child);
          }
        }
      } else if (cid.code === GIT_RAW_CODEC) {
        for (const child of extractGitObjectLinks(bytes)) {
          const childKey = child.toString();
          if (!visited.has(childKey) && !stopAtCids?.has(childKey)) {
            queue.push(child);
          }
        }
      }
    }
  }
}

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

async function collectInputBytes(
  val: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>
): Promise<Uint8Array> {
  if (val instanceof Uint8Array) return val;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of val) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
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

  clearRecentCborCache(): void {
    this.recentCborCache.clear();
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

  /**
   * Adapta o `GitIpldBlockstore` para a interface completa esperada pelo `createHelia`.
   */
  toHeliaBlockstore() {
    const self = this;
    return {
      async open(): Promise<void> {},
      async close(): Promise<void> {},
      async has(key: CID): Promise<boolean> {
        return self.has(key);
      },
      async *get(key: CID): AsyncGenerator<Uint8Array> {
        yield await self.get(key);
      },
      async put(
        key: CID,
        val: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>
      ): Promise<CID> {
        return self.put(key, await collectInputBytes(val));
      },
      async delete(key: CID): Promise<void> {
        await self.delete(key);
      },
      async *putMany(
        source:
          | AsyncIterable<{
              cid: CID;
              bytes?: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
              block?: Uint8Array;
            }>
          | Iterable<{
              cid: CID;
              bytes?: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
              block?: Uint8Array;
            }>
      ): AsyncGenerator<CID> {
        for await (const entry of source) {
          const payload = entry.bytes ?? entry.block;
          if (!payload) continue;
          yield self.put(entry.cid, await collectInputBytes(payload));
        }
      },
      async *getMany(
        source: AsyncIterable<CID> | Iterable<CID>
      ): AsyncGenerator<{ cid: CID; bytes: AsyncGenerator<Uint8Array> }> {
        for await (const cid of source) {
          yield {
            cid,
            bytes: (async function* () {
              yield await self.get(cid);
            })(),
          };
        }
      },
      async *deleteMany(source: AsyncIterable<CID> | Iterable<CID>): AsyncGenerator<CID> {
        for await (const cid of source) {
          await self.delete(cid);
          yield cid;
        }
      },
      async *getAll(): AsyncGenerator<{ cid: CID; bytes: AsyncGenerator<Uint8Array> }> {
        for (const fileRel of await self.listCborBlockFiles()) {
          const name = fileRel.split("/").pop() ?? "";
          if (!name.endsWith(".cbor")) continue;
          try {
            const cid = CID.parse(name.slice(0, -5));
            yield {
              cid,
              bytes: (async function* () {
                yield await self.get(cid);
              })(),
            };
          } catch {
            // ignore malformed filename
          }
        }
      },
    };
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

      if (!(await this.has(cid))) continue;
      const bytes = await this.get(cid);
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

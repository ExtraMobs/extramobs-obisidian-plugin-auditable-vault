import { UTF8_DECODER, UTF8_ENCODER, type IBinaryStorageAdapter, type IMediaBlockProvider } from "extramobs-sync-chain";
import type { CID } from "multiformats/cid";
import { joinPosix } from "../git/storage-adapter";
import { type EncodedMedia, deriveMediaKey, encryptMediaChunk, rawCidOf } from "./media-codec";

const INDEX_PATH = ".git/media/index.json";
const BLOCKS_DIR = ".git/media/blocks";
// shortcut: o adaptador do Obsidian só lê o arquivo inteiro; guarda o último lido para servir os pedaços
// em sequência sem reler. Mídias muito grandes ocupam a memória inteira; ler em faixas quando houver API
const READ_CACHE_MS = 30_000;

export interface MediaVaultReader {
  readBinary(vaultPath: string): Promise<Uint8Array | null>;
}

interface BlobEntry {
  manifest: string;
  chunks: string[];
}

export interface PathEntry {
  sha: string;
  size: number;
  mtime: number;
}

interface MediaIndexData {
  v: 1;
  blobs: Record<string, BlobEntry>;
  paths: Record<string, PathEntry>;
}

/**
 * Estado local das mídias, na pasta do repositório (`.git/media/`):
 * - índice: conteúdo (sha) → CIDs do manifesto e dos pedaços; caminho do cofre → versão que está nele;
 * - `blocks/<cid>`: blocos cifrados guardados (manifestos e versões que saíram do cofre).
 * Responde pedidos de pedaços: guardado em `blocks/` ou recifrado na hora a partir do arquivo do cofre.
 */
export class MediaStore implements IMediaBlockProvider {
  private data: MediaIndexData = { v: 1, blobs: {}, paths: {} };
  private readonly chunkOwner = new Map<string, { sha: string; index: number }>();
  private loaded = false;
  private readCache: { path: string; bytes: Uint8Array; at: number } | null = null;

  constructor(
    private readonly storage: IBinaryStorageAdapter,
    private readonly vault: MediaVaultReader
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!(await this.storage.exists(INDEX_PATH))) return;
    try {
      const parsed = JSON.parse(UTF8_DECODER.decode(await this.storage.readBinary(INDEX_PATH))) as MediaIndexData;
      if (parsed?.v === 1 && parsed.blobs && parsed.paths) this.data = parsed;
    } catch (err) {
      // Índice corrompido: recomeça; as mídias citadas voltam a ser registradas na próxima varredura
      console.error("Índice de mídias ilegível, recriando:", err);
    }
    for (const [sha, blob] of Object.entries(this.data.blobs)) this.indexChunks(sha, blob);
  }

  private indexChunks(sha: string, blob: BlobEntry): void {
    blob.chunks.forEach((cid, index) => this.chunkOwner.set(cid, { sha, index }));
  }

  private async save(): Promise<void> {
    await this.storage.mkdir(".git/media");
    await this.storage.writeBinary(INDEX_PATH, UTF8_ENCODER.encode(JSON.stringify(this.data)));
  }

  getPath(vaultPath: string): PathEntry | null {
    return this.data.paths[vaultPath] ?? null;
  }

  hasBlob(sha: string): boolean {
    return Boolean(this.data.blobs[sha]);
  }

  /** Registra o conteúdo (CIDs) e guarda o manifesto cifrado, que é pequeno e não dá para recalcular sem o arquivo. */
  async registerBlob(encoded: Pick<EncodedMedia, "sha256Hex" | "manifestCid" | "manifestBytes" | "chunkCids">): Promise<void> {
    await this.putBlock(encoded.manifestCid, encoded.manifestBytes);
    const blob = { manifest: encoded.manifestCid, chunks: encoded.chunkCids };
    this.data.blobs[encoded.sha256Hex] = blob;
    this.indexChunks(encoded.sha256Hex, blob);
    await this.save();
  }

  async setPath(vaultPath: string, entry: PathEntry | null): Promise<void> {
    if (entry) this.data.paths[vaultPath] = entry;
    else delete this.data.paths[vaultPath];
    if (this.readCache?.path === vaultPath) this.readCache = null;
    await this.save();
  }

  async movePath(oldPath: string, newPath: string): Promise<void> {
    const entry = this.data.paths[oldPath];
    if (!entry) return;
    delete this.data.paths[oldPath];
    this.data.paths[newPath] = entry;
    this.readCache = null;
    await this.save();
  }

  /** Guarda todos os pedaços cifrados de um conteúdo que vai sair do cofre (versão antiga continua disponível). */
  async archiveContent(sha: string, content: Uint8Array): Promise<void> {
    const blob = this.data.blobs[sha];
    if (!blob) return;
    const key = await deriveMediaKey(sha);
    for (let i = 0; i < blob.chunks.length; i++) {
      if (await this.storage.exists(this.blockPath(blob.chunks[i]))) continue;
      await this.putBlock(blob.chunks[i], await encryptMediaChunk(key, content, i));
    }
  }

  async getLocalBlock(cid: string): Promise<Uint8Array | null> {
    const stored = await this.readBlock(cid);
    if (stored) return stored;
    const owner = this.chunkOwner.get(cid);
    if (!owner) return null;
    for (const [vaultPath, entry] of Object.entries(this.data.paths)) {
      if (entry.sha !== owner.sha) continue;
      const content = await this.readVaultCached(vaultPath);
      if (!content) continue;
      const sealed = await encryptMediaChunk(await deriveMediaKey(owner.sha), content, owner.index);
      // O arquivo pode ter mudado sem o índice saber: só responde se o pedaço bater com o CID
      if ((await rawCidOf(sealed)).toString() === cid) return sealed;
    }
    return null;
  }

  async getMediaBlock(cid: CID): Promise<Uint8Array | null> {
    return this.getLocalBlock(cid.toString());
  }

  private async readVaultCached(vaultPath: string): Promise<Uint8Array | null> {
    const now = Date.now();
    if (this.readCache?.path === vaultPath && now - this.readCache.at < READ_CACHE_MS) {
      return this.readCache.bytes;
    }
    const bytes = await this.vault.readBinary(vaultPath);
    this.readCache = bytes ? { path: vaultPath, bytes, at: now } : null;
    return bytes;
  }

  private blockPath(cid: string): string {
    return joinPosix(BLOCKS_DIR, cid);
  }

  private async readBlock(cid: string): Promise<Uint8Array | null> {
    const path = this.blockPath(cid);
    if (!(await this.storage.exists(path))) return null;
    const bytes = await this.storage.readBinary(path);
    return bytes.byteLength > 0 ? bytes : null;
  }

  async putBlock(cid: string, bytes: Uint8Array): Promise<void> {
    if (await this.readBlock(cid)) return;
    await this.storage.mkdir(BLOCKS_DIR);
    await this.storage.writeBinary(this.blockPath(cid), bytes);
  }
}

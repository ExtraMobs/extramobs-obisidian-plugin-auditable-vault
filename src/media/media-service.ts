import { AsyncSerialQueue, concatBytes } from "extramobs-sync-chain";
import { CID } from "multiformats/cid";
import { formatCommitMessage } from "../git/commit-message";
import type { DiskGitEngine } from "../git/disk-git-engine";
import { isMediaPath } from "../vault/tracked-files";
import {
  decryptMediaChunk,
  decryptMediaManifest,
  deriveMediaKey,
  encodeMedia,
  rawCidOf,
  sha256Hex,
} from "./media-codec";
import { formatMediaPointer, type MediaPointer, parseMediaPointer } from "./media-pointer";
import type { MediaStore } from "./media-store";

export interface MediaVaultAccess {
  readBinary(vaultPath: string): Promise<Uint8Array | null>;
  stat(vaultPath: string): Promise<{ size: number; mtime: number } | null>;
  /** Grava sem que o próprio plugin trate a gravação como mudança local. */
  writeBinary(vaultPath: string, bytes: Uint8Array): Promise<void>;
}

export interface ActivePointer {
  pointer: MediaPointer;
  commitSha: string;
}

export type TrackResult = "committed" | "unchanged" | "too-large" | "missing";
export type EnsureResult = "present" | "downloaded" | "kept-local" | "unavailable" | "too-large";

export interface MediaServiceOptions {
  engine: DiskGitEngine;
  store: MediaStore;
  vault: MediaVaultAccess;
  /** Busca um bloco na cadeia (já conferido pelo hash do CID); `null` se ninguém tiver ou desconectado. */
  fetchBlock: (cid: CID) => Promise<Uint8Array | null>;
  /** Limite por arquivo em bytes; 0 = sem limite. */
  getMaxBytes: () => number;
  onCommitted?: (vaultPath: string) => void;
}

/**
 * Mídias no histórico: a árvore Git guarda só o ponteiro (CID do manifesto cifrado, hash e tamanho).
 * Registrar = calcular os CIDs e gravar o ponteiro; baixar = buscar manifesto e pedaços pelo CID,
 * conferir e gravar no cofre. Operações em fila, uma de cada vez.
 */
export class MediaService {
  private readonly queue = new AsyncSerialQueue();

  constructor(private readonly options: MediaServiceOptions) {}

  private get engine(): DiskGitEngine {
    return this.options.engine;
  }

  private get store(): MediaStore {
    return this.options.store;
  }

  /**
   * Ponteiro ativo do caminho: o do ponteiro de edição deste aparelho (rápido; toda mídia registrada aqui
   * tem um) ou, para mídia que só veio de outro aparelho, a versão que o cofre deve ter (`activePointers`).
   */
  async readActivePointer(vaultPath: string): Promise<ActivePointer | null> {
    const edit = await this.engine.getEditPointer(vaultPath);
    if (edit) {
      const text = await this.engine.readFileAtCommit(vaultPath, edit.activeCommitSha);
      const pointer = text === null ? null : parseMediaPointer(text);
      return pointer ? { pointer, commitSha: edit.activeCommitSha } : null;
    }
    // Mídia nova (sem histórico em nenhum aparelho): evita calcular o estado do cofre inteiro
    if ((await this.engine.listBranches(vaultPath)).length === 0) return null;
    return (await this.activePointers()).get(vaultPath) ?? null;
  }

  /** Mídias que o cofre deve ter, com o ponteiro escolhido para cada caminho. */
  async activePointers(): Promise<Map<string, ActivePointer>> {
    const result = new Map<string, ActivePointer>();
    for (const item of await this.engine.collectActiveVaultFiles()) {
      const pointer = isMediaPath(item.vaultPath) ? parseMediaPointer(item.content) : null;
      if (pointer) result.set(item.vaultPath, { pointer, commitSha: item.commitSha });
    }
    return result;
  }

  /** Registra a versão do cofre no histórico, se mudou. */
  async track(vaultPath: string): Promise<TrackResult> {
    return this.queue.enqueue(() => this.trackInternal(vaultPath));
  }

  /** Registra só as que ainda não estão no índice deste aparelho ou mudaram de tamanho/data. */
  async trackIfChanged(vaultPaths: Iterable<string>): Promise<void> {
    for (const vaultPath of vaultPaths) {
      if (!isMediaPath(vaultPath)) continue;
      const known = this.store.getPath(vaultPath);
      const stat = await this.options.vault.stat(vaultPath);
      if (!stat || (known && known.size === stat.size && known.mtime === stat.mtime)) continue;
      try {
        await this.track(vaultPath);
      } catch (err) {
        console.error(`Falha ao registrar a mídia ${vaultPath}:`, err);
      }
    }
  }

  isKnown(vaultPath: string): boolean {
    return this.store.getPath(vaultPath) !== null;
  }

  private async trackInternal(vaultPath: string): Promise<TrackResult> {
    const stat = await this.options.vault.stat(vaultPath);
    if (!stat) return "missing";
    const maxBytes = this.options.getMaxBytes();
    if (maxBytes > 0 && stat.size > maxBytes) return "too-large";
    const content = await this.options.vault.readBinary(vaultPath);
    if (!content) return "missing";

    const encoded = await encodeMedia(content);
    if (!this.store.hasBlob(encoded.sha256Hex)) await this.store.registerBlob(encoded);
    const entry = { sha: encoded.sha256Hex, size: content.byteLength, mtime: stat.mtime };

    const current = await this.readActivePointer(vaultPath);
    if (current?.pointer.sha256Hex === encoded.sha256Hex) {
      await this.store.setPath(vaultPath, entry);
      return "unchanged";
    }
    const pointer = { manifestCid: encoded.manifestCid, sha256Hex: encoded.sha256Hex, size: content.byteLength };
    const message = current
      ? formatCommitMessage("edit", "media_changed", vaultPath)
      : formatCommitMessage("init", "media_added", vaultPath);
    // Primeira mudança aqui de uma mídia vinda de outro aparelho: continua a história dela, não começa outra
    const hasLocalBranch =
      (await this.engine.getRefStore().listDeviceBranches(vaultPath, this.engine.getDeviceIpns())).length > 0;
    const res = await this.engine.commitFile(
      vaultPath,
      formatMediaPointer(pointer),
      message,
      hasLocalBranch ? null : (current?.commitSha ?? null)
    );
    // Sem isso um ponteiro de edição antigo (criado num merge) manteria a versão anterior ativa
    await this.engine.setEditPointer(vaultPath, res.branchName, res.commitSha);
    await this.store.setPath(vaultPath, entry);
    this.options.onCommitted?.(vaultPath);
    return "committed";
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    return this.queue.enqueue(async () => {
      const active = await this.readActivePointer(oldPath);
      if (!active) return;
      await this.engine.renameFile(oldPath, newPath, formatMediaPointer(active.pointer));
      await this.store.movePath(oldPath, newPath);
      this.options.onCommitted?.(newPath);
    });
  }

  async remove(vaultPath: string): Promise<void> {
    return this.queue.enqueue(async () => {
      if ((await this.engine.listBranches(vaultPath)).length === 0) return;
      await this.engine.deleteFile(vaultPath);
      await this.store.setPath(vaultPath, null);
      this.options.onCommitted?.(vaultPath);
    });
  }

  /** Antes de outro aparelho apagar a mídia do cofre: guarda a versão local cifrada (o histórico continua abrindo). */
  async archiveBeforeRemoteDelete(vaultPath: string): Promise<void> {
    return this.queue.enqueue(async () => {
      await this.archiveVaultVersion(vaultPath);
      await this.store.setPath(vaultPath, null);
    });
  }

  private async archiveVaultVersion(vaultPath: string): Promise<void> {
    const known = this.store.getPath(vaultPath);
    if (!known) return;
    const content = await this.options.vault.readBinary(vaultPath);
    if (content && (await sha256Hex(content)) === known.sha) {
      await this.store.archiveContent(known.sha, content);
    }
  }

  /** Deixa no cofre a versão do ponteiro ativo: baixa se faltar ou estiver desatualizada. */
  async ensureLocal(vaultPath: string, knownPointer?: MediaPointer): Promise<EnsureResult> {
    return this.queue.enqueue(async () => {
      const pointer = knownPointer ?? (await this.readActivePointer(vaultPath))?.pointer ?? null;
      if (!pointer) return "unavailable";

      // Caminho rápido (cada abertura de nota passa aqui): arquivo igual ao último visto, sem reler nem recalcular o hash
      const known = this.store.getPath(vaultPath);
      const stat = await this.options.vault.stat(vaultPath);
      if (known?.sha === pointer.sha256Hex && stat && known.size === stat.size && known.mtime === stat.mtime) {
        return "present";
      }

      const current = stat ? await this.options.vault.readBinary(vaultPath) : null;
      if (current) {
        const currentSha = await sha256Hex(current);
        if (currentSha === pointer.sha256Hex) {
          if (!this.store.hasBlob(currentSha)) await this.store.registerBlob(await encodeMedia(current));
          await this.store.setPath(vaultPath, { sha: currentSha, size: current.byteLength, mtime: stat?.mtime ?? 0 });
          return "present";
        }
        if (this.store.getPath(vaultPath)?.sha !== currentSha) {
          // Mudou aqui sem entrar no histórico: registra a versão local; o reconciliador decide a vencedora
          await this.trackInternal(vaultPath);
          return "kept-local";
        }
      }

      const maxBytes = this.options.getMaxBytes();
      if (maxBytes > 0 && pointer.size > maxBytes) return "too-large";
      const content = await this.fetchContent(pointer);
      if (!content) return "unavailable";

      if (current) await this.archiveVaultVersion(vaultPath);
      await this.options.vault.writeBinary(vaultPath, content);
      const written = await this.options.vault.stat(vaultPath);
      await this.store.setPath(vaultPath, { sha: pointer.sha256Hex, size: content.byteLength, mtime: written?.mtime ?? 0 });
      return "downloaded";
    });
  }

  /** Conteúdo de uma versão pelo ponteiro: blocos locais primeiro, depois a cadeia; tudo conferido. */
  async fetchContent(pointer: MediaPointer): Promise<Uint8Array | null> {
    const manifestBytes = await this.getBlock(pointer.manifestCid);
    if (!manifestBytes) return null;
    const key = await deriveMediaKey(pointer.sha256Hex);
    const manifest = await decryptMediaManifest(key, manifestBytes);
    if (manifest.size !== pointer.size) return null;

    const parts: Uint8Array[] = [];
    for (let i = 0; i < manifest.chunks.length; i++) {
      const sealed = await this.getBlock(manifest.chunks[i]);
      if (!sealed) return null;
      parts.push(await decryptMediaChunk(key, i, sealed));
    }
    const content = concatBytes(...parts);
    if (content.byteLength !== pointer.size || (await sha256Hex(content)) !== pointer.sha256Hex) return null;

    if (!this.store.hasBlob(pointer.sha256Hex)) {
      await this.store.registerBlob({
        sha256Hex: pointer.sha256Hex,
        manifestCid: pointer.manifestCid,
        manifestBytes,
        chunkCids: manifest.chunks,
      });
    }
    return content;
  }

  private async getBlock(cid: string): Promise<Uint8Array | null> {
    const local = await this.store.getLocalBlock(cid);
    if (local) return local;
    const remote = await this.options.fetchBlock(CID.parse(cid));
    // O transporte já confere o hash; confere de novo porque a busca é injetável
    if (!remote || (await rawCidOf(remote)).toString() !== cid) return null;
    return remote;
  }
}

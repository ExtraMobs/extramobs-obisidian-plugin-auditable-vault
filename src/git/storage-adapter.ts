import type { DataAdapter } from "obsidian";
import type { IBinaryStorageAdapter, StorageListResult } from "extramobs-sync-chain";

export type { IBinaryStorageAdapter, StorageListResult };

export function normalizePosixPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function joinPosix(...parts: string[]): string {
  return parts
    .map((p) => normalizePosixPath(p))
    .filter((p) => p.length > 0)
    .join("/");
}

export function dirnamePosix(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : "";
  return normalized.slice(0, idx);
}

/**
 * Implementação de `IBinaryStorageAdapter` usando `this.app.vault.adapter` do Obsidian,
 * compatível com Windows, macOS, Linux, Android e iOS.
 */
export class ObsidianVaultStorageAdapter implements IBinaryStorageAdapter {
  private readonly root: string;
  // Pastas já confirmadas: evita um `exists()` por segmento do caminho em toda gravação
  private readonly knownDirs = new Set<string>();

  constructor(
    private readonly adapter: DataAdapter,
    rootPath: string
  ) {
    this.root = normalizePosixPath(rootPath);
  }

  async exists(relPath: string): Promise<boolean> {
    return this.adapter.exists(this.resolve(relPath));
  }

  async mkdir(relPath: string): Promise<void> {
    const clean = normalizePosixPath(relPath);
    if (!clean) {
      if (!(await this.adapter.exists(this.root))) {
        await this.adapter.mkdir(this.root);
      }
      return;
    }

    const target = this.resolve(clean);
    if (this.knownDirs.has(target)) return;
    const parts = [this.root, ...clean.split("/").filter(Boolean)];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (this.knownDirs.has(current)) continue;
      if (!(await this.adapter.exists(current))) {
        try {
          await this.adapter.mkdir(current);
        } catch {
          // ignore concurrent directory creation
        }
      }
      this.knownDirs.add(current);
    }
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const buf = await this.adapter.readBinary(this.resolve(relPath));
    return new Uint8Array(buf);
  }

  async writeBinary(relPath: string, data: Uint8Array): Promise<void> {
    const parent = dirnamePosix(normalizePosixPath(relPath));
    await this.mkdir(parent);
    const arrayBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    try {
      await this.adapter.writeBinary(this.resolve(relPath), arrayBuffer);
    } catch {
      // Pasta apagada por fora (ex.: sincronizador de arquivos): revalida o cache e tenta de novo uma vez
      this.knownDirs.clear();
      await this.mkdir(parent);
      await this.adapter.writeBinary(this.resolve(relPath), arrayBuffer);
    }
  }

  async remove(relPath: string): Promise<void> {
    const full = this.resolve(relPath);
    if (await this.adapter.exists(full)) {
      await this.adapter.remove(full);
    }
    // `remove` pode apagar uma pasta inteira (ex.: reset): esquece ela e tudo abaixo
    for (const dir of this.knownDirs) {
      if (dir === full || dir.startsWith(`${full}/`)) this.knownDirs.delete(dir);
    }
  }

  async list(relDir: string): Promise<StorageListResult> {
    const full = this.resolve(relDir);
    if (!(await this.adapter.exists(full))) {
      return { files: [], folders: [] };
    }
    const listed = await this.adapter.list(full);
    const prefix = `${this.root}/`;
    const stripPrefix = (p: string) => (p.startsWith(prefix) ? p.slice(prefix.length) : p);
    return {
      files: listed.files.map(stripPrefix),
      folders: listed.folders.map(stripPrefix),
    };
  }

  private resolve(relPath: string): string {
    const clean = normalizePosixPath(relPath);
    return clean ? `${this.root}/${clean}` : this.root;
  }
}

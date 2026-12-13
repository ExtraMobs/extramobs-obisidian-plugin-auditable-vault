import type { DataAdapter } from "obsidian";

export interface StorageListResult {
  files: string[];
  folders: string[];
}

/**
 * Abstração multiplataforma de armazenamento binário (Desktop e Mobile)
 * sobre caminhos relativos ao diretório do repositório de auditoria.
 */
export interface IBinaryStorageAdapter {
  exists(relPath: string): Promise<boolean>;
  mkdir(relPath: string): Promise<void>;
  readBinary(relPath: string): Promise<Uint8Array>;
  writeBinary(relPath: string, data: Uint8Array): Promise<void>;
  remove(relPath: string): Promise<void>;
  list(relDir: string): Promise<StorageListResult>;
}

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

    const parts = [this.root, ...clean.split("/").filter(Boolean)];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.adapter.exists(current))) {
        try {
          await this.adapter.mkdir(current);
        } catch {
          // ignore concurrent directory creation
        }
      }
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
    await this.adapter.writeBinary(this.resolve(relPath), arrayBuffer);
  }

  async remove(relPath: string): Promise<void> {
    const full = this.resolve(relPath);
    if (await this.adapter.exists(full)) {
      await this.adapter.remove(full);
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

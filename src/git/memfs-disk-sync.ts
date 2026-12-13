import type { WasmGitModule } from "wasm-git/lg2.js";
import { type IBinaryStorageAdapter, joinPosix } from "./storage-adapter";

/**
 * Sincroniza o diretório `.git` em MEMFS com um `IBinaryStorageAdapter`
 * (compatível com Desktop e Mobile), evitando regravações de objetos Git imutáveis
 * e permitindo reciclagem rápida em memória RAM.
 */
export class MemfsDiskSync {
  private readonly flushedObjects = new Set<string>();
  private readonly createdDiskDirs = new Set<string>();
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly storage: IBinaryStorageAdapter,
    private readonly repoMount: string
  ) {}

  async hydrateFromDiskAsync(FS: WasmGitModule["FS"]): Promise<void> {
    if (!(await this.storage.exists(".git"))) return;

    const copyRecursive = async (relDir: string, vfsDir: string, inObjectsDir: boolean): Promise<void> => {
      FS.mkdirTree(vfsDir);
      this.createdDiskDirs.add(relDir);
      const { files, folders } = await this.storage.list(relDir);

      for (const relFile of files) {
        const name = relFile.slice(relFile.lastIndexOf("/") + 1);
        const vfsPath = `${vfsDir}/${name}`;
        const data = await this.storage.readBinary(relFile);
        FS.writeFile(vfsPath, data);
        if (inObjectsDir) {
          this.flushedObjects.add(vfsPath);
        }
      }

      for (const relSub of folders) {
        const name = relSub.slice(relSub.lastIndexOf("/") + 1);
        await copyRecursive(relSub, `${vfsDir}/${name}`, inObjectsDir || name === "objects");
      }
    };

    await copyRecursive(".git", `${this.repoMount}/.git`, false);
  }

  snapshotVfsGitDir(FS: WasmGitModule["FS"]): Map<string, Uint8Array> {
    const snapshot = new Map<string, Uint8Array>();
    const vfsGit = `${this.repoMount}/.git`;

    const walk = (vfsDir: string) => {
      let entries: string[] = [];
      try {
        entries = FS.readdir(vfsDir);
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry === "." || entry === "..") continue;
        const vfsPath = `${vfsDir}/${entry}`;
        const st = FS.stat(vfsPath);
        if (FS.isDir(st.mode)) {
          walk(vfsPath);
        } else {
          snapshot.set(vfsPath, new Uint8Array(FS.readFile(vfsPath)));
        }
      }
    };

    walk(vfsGit);
    return snapshot;
  }

  restoreSnapshotToVfs(FS: WasmGitModule["FS"], snapshot: Map<string, Uint8Array>): void {
    for (const [vfsPath, data] of snapshot.entries()) {
      const dir = vfsPath.slice(0, vfsPath.lastIndexOf("/"));
      if (dir) {
        FS.mkdirTree(dir);
      }
      FS.writeFile(vfsPath, data);
    }
  }

  async flushRefToDiskAsync(branchName: string, commitSha: string): Promise<void> {
    const relPath = joinPosix(".git/refs/heads", branchName);
    await this.storage.writeBinary(relPath, this.encoder.encode(`${commitSha.trim()}\n`));
  }

  async removeDiskRefAsync(branchName: string): Promise<void> {
    const relPath = joinPosix(".git/refs/heads", branchName);
    await this.storage.remove(relPath);
  }

  async removeDiskObjectAsync(vfsObjPath: string): Promise<void> {
    this.flushedObjects.delete(vfsObjPath);
    const prefix = `${this.repoMount}/.git/objects/`;
    if (!vfsObjPath.startsWith(prefix)) return;
    const rel = vfsObjPath.slice(prefix.length);
    await this.storage.remove(joinPosix(".git/objects", rel));
  }

  async flushGitDirToDiskAsync(FS: WasmGitModule["FS"]): Promise<void> {
    const vfsGit = `${this.repoMount}/.git`;

    const syncRecursive = async (vfsDir: string, relDir: string, inObjectsDir: boolean): Promise<void> => {
      await this.ensureStorageDirAsync(relDir);
      let entries: string[] = [];
      try {
        entries = FS.readdir(vfsDir);
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry === "." || entry === "..") continue;
        const vfsPath = `${vfsDir}/${entry}`;
        const relPath = joinPosix(relDir, entry);
        const st = FS.stat(vfsPath);
        if (FS.isDir(st.mode)) {
          await syncRecursive(vfsPath, relPath, inObjectsDir || entry === "objects");
        } else {
          // Objetos Git são imutáveis por hash SHA: evita syscalls e regravações
          if (inObjectsDir && this.flushedObjects.has(vfsPath)) continue;
          const data = FS.readFile(vfsPath);
          await this.storage.writeBinary(relPath, data);
          if (inObjectsDir) {
            this.flushedObjects.add(vfsPath);
          }
        }
      }
    };

    await syncRecursive(vfsGit, ".git", false);
  }

  private async ensureStorageDirAsync(relDir: string): Promise<void> {
    if (this.createdDiskDirs.has(relDir)) return;
    await this.storage.mkdir(relDir);
    this.createdDiskDirs.add(relDir);
  }
}

import { existsSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WasmGitModule } from "wasm-git/lg2.js";

/**
 * Sincroniza o diretório `.git` em MEMFS com o armazenamento físico em disco,
 * evitando regravações de objetos Git imutáveis já persistidos e permitindo
 * reciclagem rápida em memória RAM.
 */
export class MemfsDiskSync {
  private readonly flushedObjects = new Set<string>();
  private readonly createdDiskDirs = new Set<string>();

  constructor(
    private readonly repoDir: string,
    private readonly repoMount: string
  ) {}

  async hydrateFromDiskAsync(FS: WasmGitModule["FS"]): Promise<void> {
    const diskGit = join(this.repoDir, ".git");
    if (!existsSync(diskGit)) return;

    const copyRecursive = async (diskDir: string, vfsDir: string, inObjectsDir: boolean): Promise<void> => {
      FS.mkdirTree(vfsDir);
      const entries = await readdir(diskDir);
      for (const entry of entries) {
        const diskPath = join(diskDir, entry);
        const vfsPath = `${vfsDir}/${entry}`;
        const st = await stat(diskPath);
        if (st.isDirectory()) {
          await copyRecursive(diskPath, vfsPath, inObjectsDir || entry === "objects");
        } else {
          const data = await readFile(diskPath);
          FS.writeFile(vfsPath, new Uint8Array(data));
          if (inObjectsDir) {
            this.flushedObjects.add(vfsPath);
          }
        }
      }
    };

    await copyRecursive(diskGit, `${this.repoMount}/.git`, false);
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
    const diskRefPath = join(this.repoDir, ".git", "refs", "heads", ...branchName.split("/"));
    await this.ensureDiskDirAsync(dirname(diskRefPath));
    await writeFile(diskRefPath, `${commitSha.trim()}\n`);
  }

  removeDiskRef(branchName: string): void {
    const diskRefPath = join(this.repoDir, ".git", "refs", "heads", ...branchName.split("/"));
    rmSync(diskRefPath, { force: true });
  }

  async removeDiskObjectAsync(vfsObjPath: string): Promise<void> {
    this.flushedObjects.delete(vfsObjPath);
    const prefix = `${this.repoMount}/.git/objects/`;
    if (!vfsObjPath.startsWith(prefix)) return;
    const rel = vfsObjPath.slice(prefix.length).split("/");
    const diskPath = join(this.repoDir, ".git", "objects", ...rel);
    await rm(diskPath, { force: true });
  }

  async flushGitDirToDiskAsync(FS: WasmGitModule["FS"]): Promise<void> {
    const vfsGit = `${this.repoMount}/.git`;
    const diskGit = join(this.repoDir, ".git");

    const syncRecursive = async (vfsDir: string, diskDir: string, inObjectsDir: boolean): Promise<void> => {
      await this.ensureDiskDirAsync(diskDir);
      let entries: string[] = [];
      try {
        entries = FS.readdir(vfsDir);
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry === "." || entry === "..") continue;
        const vfsPath = `${vfsDir}/${entry}`;
        const diskPath = join(diskDir, entry);
        const st = FS.stat(vfsPath);
        if (FS.isDir(st.mode)) {
          await syncRecursive(vfsPath, diskPath, inObjectsDir || entry === "objects");
        } else {
          // Objetos Git são imutáveis por hash SHA: evita syscalls e regravações
          if (inObjectsDir && this.flushedObjects.has(vfsPath)) continue;
          const data = FS.readFile(vfsPath);
          await writeFile(diskPath, data);
          if (inObjectsDir) {
            this.flushedObjects.add(vfsPath);
          }
        }
      }
    };

    await syncRecursive(vfsGit, diskGit, false);
  }

  private async ensureDiskDirAsync(diskDir: string): Promise<void> {
    if (this.createdDiskDirs.has(diskDir)) return;
    await mkdir(diskDir, { recursive: true });
    this.createdDiskDirs.add(diskDir);
  }
}

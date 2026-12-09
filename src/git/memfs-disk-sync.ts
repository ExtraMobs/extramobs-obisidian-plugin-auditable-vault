import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WasmGitModule } from "wasm-git/lg2.js";

/**
 * Sincroniza o diretório `.git` em MEMFS com o armazenamento físico em disco,
 * evitando regravações de objetos Git imutáveis já persistidos.
 */
export class MemfsDiskSync {
  private readonly flushedObjects = new Set<string>();
  private readonly createdDiskDirs = new Set<string>();

  constructor(
    private readonly repoDir: string,
    private readonly repoMount: string
  ) {}

  hydrateFromDisk(FS: WasmGitModule["FS"]): void {
    const diskGit = join(this.repoDir, ".git");
    if (!existsSync(diskGit)) return;

    const copyRecursive = (diskDir: string, vfsDir: string, inObjectsDir: boolean) => {
      FS.mkdirTree(vfsDir);
      for (const entry of readdirSync(diskDir)) {
        const diskPath = join(diskDir, entry);
        const vfsPath = `${vfsDir}/${entry}`;
        const st = statSync(diskPath);
        if (st.isDirectory()) {
          copyRecursive(diskPath, vfsPath, inObjectsDir || entry === "objects");
        } else {
          FS.writeFile(vfsPath, new Uint8Array(readFileSync(diskPath)));
          if (inObjectsDir) {
            this.flushedObjects.add(vfsPath);
          }
        }
      }
    };

    copyRecursive(diskGit, `${this.repoMount}/.git`, false);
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

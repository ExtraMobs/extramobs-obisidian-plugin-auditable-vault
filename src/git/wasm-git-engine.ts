import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";
import initGit, { type WasmGitModule } from "wasm-git/lg2.js";
import {
  formatBranchName,
  formatEditBranchName,
  isEditBranchName,
  parseBranchName,
  parseEditBranchName,
  sanitizePathForRef,
} from "./branch-naming";
import type { AuditBranch, AuditCommit, IGitAuditEngine } from "./types";

export interface WasmGitEngineOptions {
  /** Diretório físico onde o repositório de auditoria será persistido. */
  repoDir: string;
  /** Diretório do plugin onde `lg2.wasm` está localizado. */
  pluginDir: string;
  authorName?: string;
  authorEmail?: string;
  /** Força o uso de MEMFS sincronizado com disco (útil para testes e fallback Electron). */
  forceMemfs?: boolean;
}

interface TreeEntry {
  kind: "blob" | "tree";
  sha: string;
  name: string;
}

const REPO_MOUNT = "/repo";
const MAX_CALLS_BEFORE_RECYCLE = 60;

export class WasmGitEngine implements IGitAuditEngine {
  private lg: WasmGitModule | null = null;
  private wasmBytes: Buffer | null = null;
  private initialized = false;
  private useMemfsSync = false;
  private callMainCount = 0;
  private readonly flushedObjects = new Set<string>();
  private readonly createdDiskDirs = new Set<string>();
  private mutex: Promise<unknown> = Promise.resolve();
  private readonly options: Omit<Required<WasmGitEngineOptions>, "forceMemfs"> & { forceMemfs: boolean };

  constructor(options: WasmGitEngineOptions) {
    this.options = {
      authorName: "Obsidian Audit",
      authorEmail: "audit@obsidian.local",
      forceMemfs: false,
      ...options,
    };
  }

  async init(): Promise<void> {
    return this.enqueue(async () => {
      if (this.initialized) return;

      mkdirSync(this.options.repoDir, { recursive: true });
      const wasmPath = join(this.options.pluginDir, "lg2.wasm");
      if (!existsSync(wasmPath)) {
        throw new Error(`Arquivo lg2.wasm não encontrado em: ${wasmPath}`);
      }
      this.wasmBytes = readFileSync(wasmPath);

      await this.bootWasmInstance();

      if (!existsSync(join(this.options.repoDir, ".git"))) {
        this.exec(["init", "."]);
        if (this.useMemfsSync) {
          await this.flushGitDirToDiskAsync();
        }
      }

      this.initialized = true;
    });
  }

  async dispose(): Promise<void> {
    return this.enqueue(async () => {
      if (this.initialized && this.useMemfsSync) {
        await this.flushGitDirToDiskAsync();
      }
      this.lg = null;
      this.initialized = false;
    });
  }

  async commitFile(
    vaultPath: string,
    content: string,
    message: string,
    fromCommitSha?: string | null
  ): Promise<{ branchName: string; commitSha: string; bifurcated: boolean }> {
    return this.enqueue(() =>
      this.runWithRecycleRetry(async () => {
        const lg = this.requireModule();
        const FS = lg.FS;
        const normalizedPath = vaultPath.replace(/\\/g, "/").replace(/^\/+/, "");
        const branches = this.listBranchesSync(vaultPath);

        let branchName: string;
        let bifurcated = false;

        if (branches.length === 0) {
          branchName = formatBranchName(vaultPath, 1);
          this.setOrphanHead(branchName);
        } else if (fromCommitSha) {
          const matchingTip = branches.find((b) => b.tipSha === fromCommitSha);
          if (matchingTip) {
            branchName = matchingTip.name;
            this.pointHeadToBranch(branchName);
          } else {
            const nextSeq = Math.max(...branches.map((b) => b.sequence)) + 1;
            branchName = formatBranchName(vaultPath, nextSeq);
            this.createBranchAt(branchName, fromCommitSha);
            this.pointHeadToBranch(branchName);
            bifurcated = true;
          }
        } else {
          const latest = branches[branches.length - 1];
          branchName = latest.name;
          this.pointHeadToBranch(branchName);
        }

        this.clearIndex();
        const virtualFilePath = `${REPO_MOUNT}/${normalizedPath}`;
        const parentDir = dirname(virtualFilePath).replace(/\\/g, "/");
        if (parentDir && parentDir !== REPO_MOUNT) {
          FS.mkdirTree(parentDir);
        }
        FS.writeFile(virtualFilePath, content);

        this.exec(["add", normalizedPath]);
        this.exec(["commit", "-m", message]);

        const commitSha = this.resolveBranchTipSync(branchName);
        if (this.useMemfsSync) {
          await this.flushGitDirToDiskAsync();
        }
        return { branchName, commitSha, bifurcated };
      })
    );
  }

  async amendFile(
    vaultPath: string,
    branchName: string,
    content: string,
    message: string
  ): Promise<{ branchName: string; commitSha: string }> {
    return this.enqueue(() =>
      this.runWithRecycleRetry(async () => {
        const lg = this.requireModule();
        const FS = lg.FS;
        const normalizedPath = vaultPath.replace(/\\/g, "/").replace(/^\/+/, "");

        const currentTip = this.resolveBranchTipSync(branchName);
        const commitObj = this.readCommitText(currentTip);
        const parentMatch = commitObj.match(/^parent\s+([0-9a-f]{40})/m);

        if (parentMatch) {
          this.createBranchAt(branchName, parentMatch[1]);
          this.pointHeadToBranch(branchName);
        } else {
          this.deleteBranchRef(branchName);
          this.setOrphanHead(branchName);
        }

        this.clearIndex();
        const virtualFilePath = `${REPO_MOUNT}/${normalizedPath}`;
        const parentDir = dirname(virtualFilePath).replace(/\\/g, "/");
        if (parentDir && parentDir !== REPO_MOUNT) {
          FS.mkdirTree(parentDir);
        }
        FS.writeFile(virtualFilePath, content);

        this.exec(["add", normalizedPath]);
        this.exec(["commit", "-m", message]);

        const commitSha = this.resolveBranchTipSync(branchName);
        if (this.useMemfsSync) {
          await this.flushGitDirToDiskAsync();
        }
        return { branchName, commitSha };
      })
    );
  }

  async renameFile(
    oldVaultPath: string,
    newVaultPath: string,
    content: string
  ): Promise<{ branchName: string; commitSha: string }> {
    return this.enqueue(() =>
      this.runWithRecycleRetry(async () => {
        const oldBranches = this.listBranchesSync(oldVaultPath);
        const newBranches = this.listBranchesSync(newVaultPath);
        const nextSeq = newBranches.length === 0 ? 1 : Math.max(...newBranches.map((b) => b.sequence)) + 1;
        const branchName = formatBranchName(newVaultPath, nextSeq);

        if (oldBranches.length > 0) {
          const parentSha = oldBranches[oldBranches.length - 1].tipSha;
          this.createBranchAt(branchName, parentSha);
          this.pointHeadToBranch(branchName);
        } else {
          this.setOrphanHead(branchName);
        }

        const lg = this.requireModule();
        const FS = lg.FS;
        const normalizedNew = newVaultPath.replace(/\\/g, "/").replace(/^\/+/, "");
        this.clearIndex();

        const virtualFilePath = `${REPO_MOUNT}/${normalizedNew}`;
        const parentDir = dirname(virtualFilePath).replace(/\\/g, "/");
        if (parentDir && parentDir !== REPO_MOUNT) {
          FS.mkdirTree(parentDir);
        }
        FS.writeFile(virtualFilePath, content);

        this.exec(["add", normalizedNew]);
        this.exec(["commit", "-m", `rename: ${oldVaultPath} -> ${newVaultPath}`]);

        const commitSha = this.resolveBranchTipSync(branchName);
        this.clearEditPointerSync(oldVaultPath);
        this.setEditPointerSync(newVaultPath, branchName, commitSha);
        if (this.useMemfsSync) {
          await this.flushGitDirToDiskAsync();
        }
        return { branchName, commitSha };
      })
    );
  }

  async deleteFile(vaultPath: string): Promise<{ branchName: string; commitSha: string } | null> {
    return this.enqueue(() =>
      this.runWithRecycleRetry(async () => {
        const branches = this.listBranchesSync(vaultPath);
        if (branches.length === 0) return null;

        const latest = branches[branches.length - 1];
        this.pointHeadToBranch(latest.name);
        this.clearIndex();

        const lg = this.requireModule();
        const normalizedPath = vaultPath.replace(/\\/g, "/").replace(/^\/+/, "");
        const tombstonePath = `${REPO_MOUNT}/.deleted`;
        lg.FS.writeFile(tombstonePath, `deleted: ${normalizedPath}\n`);
        this.exec(["add", ".deleted"]);
        this.exec(["commit", "-m", `delete: ${normalizedPath}`]);

        const commitSha = this.resolveBranchTipSync(latest.name);
        const ts = this.formatDeleteTimestamp();

        for (const branch of branches) {
          const tipSha = branch.name === latest.name ? commitSha : branch.tipSha;
          const archivedName = `deleted-${ts}-${branch.name}`;
          this.createBranchAt(archivedName, tipSha);
          this.deleteBranchRef(branch.name);
        }

        const archivedLatestName = `deleted-${ts}-${latest.name}`;
        this.pointHeadToBranch(archivedLatestName);
        this.clearEditPointerSync(vaultPath);

        if (this.useMemfsSync) {
          await this.flushGitDirToDiskAsync();
        }
        return { branchName: archivedLatestName, commitSha };
      })
    );
  }

  async listBranches(vaultPath: string): Promise<AuditBranch[]> {
    return this.enqueue(() => this.listBranchesSync(vaultPath));
  }

  async getLog(branchName: string, limit = 50): Promise<AuditCommit[]> {
    return this.enqueue(() => this.getLogSync(branchName, limit));
  }

  async readFileAtCommit(vaultPath: string, commitSha: string): Promise<string | null> {
    return this.enqueue(() => {
      try {
        const commitObj = this.readCommitText(commitSha);
        const treeMatch = commitObj.match(/^tree\s+([0-9a-f]{40})/m);
        if (!treeMatch) return null;

        const rootTreeSha = treeMatch[1];
        const exact = this.readPathFromTree(rootTreeSha, vaultPath);
        if (exact !== null) return exact;

        return this.findFirstMarkdownBlobInTree(rootTreeSha);
      } catch {
        return null;
      }
    });
  }

  async getParentCommit(commitSha: string): Promise<string | null> {
    return this.enqueue(() => {
      try {
        const commitObj = this.readCommitText(commitSha);
        const parentMatch = commitObj.match(/^parent\s+([0-9a-f]{40})/m);
        return parentMatch ? parentMatch[1] : null;
      } catch {
        return null;
      }
    });
  }

  async getChildCommit(branchName: string, commitSha: string): Promise<string | null> {
    return this.enqueue(() => {
      const commits = this.getLogSync(branchName, 500);
      const idx = commits.findIndex((c) => c.sha === commitSha);
      if (idx <= 0) return null;
      return commits[idx - 1].sha;
    });
  }

  async setEditPointer(vaultPath: string, branchName: string, commitSha: string): Promise<void> {
    return this.enqueue(async () => {
      this.setEditPointerSync(vaultPath, branchName, commitSha);
      if (this.useMemfsSync) {
        await this.flushRefToDiskAsync(formatEditBranchName(branchName), commitSha);
      }
    });
  }

  async getEditPointer(vaultPath: string): Promise<{ activeBranch: string; activeCommitSha: string } | null> {
    return this.enqueue(() => {
      const matches = this.findEditBranchesSync(vaultPath);
      if (matches.length === 0) return null;
      const latest = matches[matches.length - 1];
      return {
        activeBranch: latest.targetBranch,
        activeCommitSha: latest.tipSha,
      };
    });
  }

  async clearEditPointer(vaultPath: string): Promise<void> {
    return this.enqueue(async () => {
      this.clearEditPointerSync(vaultPath);
      if (this.useMemfsSync) {
        await this.flushGitDirToDiskAsync();
      }
    });
  }

  private async bootWasmInstance(): Promise<void> {
    const wasmBytes = this.wasmBytes!;
    // IMPORTANTE: não passar `print` ou `printErr` para que `lg2.js` anexe `callWithOutput`.
    this.lg = await initGit({
      instantiateWasm: (imports, receiveInstance) => {
        void WebAssembly.instantiate(new Uint8Array(wasmBytes), imports).then((result) => {
          receiveInstance(result.instance);
        });
        return {};
      },
    });

    const FS = this.lg.FS;
    try {
      FS.mkdir("/home");
    } catch {
      // already exists
    }
    try {
      FS.mkdir("/home/web_user");
    } catch {
      // already exists
    }
    FS.writeFile(
      "/home/web_user/.gitconfig",
      `[user]\nname = ${this.options.authorName}\nemail = ${this.options.authorEmail}\n`
    );

    try {
      FS.mkdir(REPO_MOUNT);
    } catch {
      // already exists
    }

    if (!this.options.forceMemfs) {
      try {
        FS.mount(FS.filesystems.NODEFS, { root: this.options.repoDir }, REPO_MOUNT);
        this.useMemfsSync = false;
      } catch {
        this.useMemfsSync = true;
      }
    } else {
      this.useMemfsSync = true;
    }

    FS.chdir(REPO_MOUNT);
    this.callMainCount = 0;

    if (this.useMemfsSync && existsSync(join(this.options.repoDir, ".git"))) {
      this.hydrateGitDirFromDisk();
    }
  }

  private async runWithRecycleRetry<T>(op: () => Promise<T> | T): Promise<T> {
    if (this.callMainCount >= MAX_CALLS_BEFORE_RECYCLE) {
      if (this.useMemfsSync) {
        await this.flushGitDirToDiskAsync();
      }
      await this.bootWasmInstance();
    }

    try {
      return await op();
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        await this.bootWasmInstance();
        return await op();
      }
      throw err;
    }
  }

  private enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.mutex.then(fn, fn);
    this.mutex = next.catch(() => {});
    return next;
  }

  private readAllHeadRefsSync(): Array<{ name: string; sha: string }> {
    const FS = this.requireModule().FS;
    const headsDir = `${REPO_MOUNT}/.git/refs/heads`;
    const refs: Array<{ name: string; sha: string }> = [];

    const walk = (vfsDir: string, prefix: string) => {
      let entries: string[] = [];
      try {
        entries = FS.readdir(vfsDir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry === "." || entry === "..") continue;
        const vfsPath = `${vfsDir}/${entry}`;
        const refName = prefix ? `${prefix}/${entry}` : entry;
        let st;
        try {
          st = FS.stat(vfsPath);
        } catch {
          continue;
        }
        if (FS.isDir(st.mode)) {
          walk(vfsPath, refName);
        } else {
          try {
            const sha = FS.readFile(vfsPath, { encoding: "utf8" }).trim();
            if (/^[0-9a-f]{40}$/i.test(sha)) {
              refs.push({ name: refName, sha });
            }
          } catch {
            // ignore unreadable ref
          }
        }
      }
    };

    walk(headsDir, "");
    return refs;
  }

  private resolveBranchTipSync(branchName: string): string {
    const FS = this.requireModule().FS;
    const refPath = `${REPO_MOUNT}/.git/refs/heads/${branchName}`;
    try {
      const sha = FS.readFile(refPath, { encoding: "utf8" }).trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
    } catch {
      // fallback to rev-parse
    }
    return this.exec(["rev-parse", `refs/heads/${branchName}`]).trim();
  }

  private listBranchesSync(vaultPath: string): AuditBranch[] {
    const pathKey = sanitizePathForRef(vaultPath);
    const branches: AuditBranch[] = [];

    for (const ref of this.readAllHeadRefsSync()) {
      if (isEditBranchName(ref.name)) continue;
      const parsed = parseBranchName(ref.name);
      if (!parsed || parsed.pathKey !== pathKey) continue;

      branches.push({
        name: ref.name,
        pathKey: parsed.pathKey,
        sequence: parsed.seq,
        tipSha: ref.sha,
      });
    }

    return branches.sort((a, b) => a.sequence - b.sequence);
  }

  private getLogSync(branchName: string, limit = 50): AuditCommit[] {
    let currentSha: string;
    try {
      currentSha = this.resolveBranchTipSync(branchName);
    } catch {
      return [];
    }

    const commits: AuditCommit[] = [];
    const seen = new Set<string>();

    while (currentSha && !seen.has(currentSha) && commits.length < limit) {
      seen.add(currentSha);
      let raw = "";
      try {
        raw = this.readCommitText(currentSha);
      } catch {
        break;
      }

      const parentMatch = raw.match(/^parent\s+([0-9a-f]{40})/m);
      const authorLine = raw.match(/^author\s+(.+?)\s+(\d+)\s+([+-]\d{4})$/m);
      const sepIdx = raw.indexOf("\n\n");
      const message = sepIdx !== -1 ? raw.slice(sepIdx + 2).trim() : "";

      let author = "";
      let timestamp = "";
      if (authorLine) {
        author = authorLine[1].trim();
        const epochMs = Number.parseInt(authorLine[2], 10) * 1000;
        timestamp = new Date(epochMs).toLocaleString();
      }

      commits.push({
        sha: currentSha,
        parentSha: parentMatch ? parentMatch[1] : null,
        author,
        timestamp,
        message,
      });

      currentSha = parentMatch ? parentMatch[1] : "";
    }

    return commits;
  }

  private readLooseObject(sha: string): { type: string; body: Buffer } | null {
    const FS = this.requireModule().FS;
    const objPath = `${REPO_MOUNT}/.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
    try {
      const compressed = FS.readFile(objPath);
      const raw = Buffer.from(inflateSync(compressed));
      const nullIdx = raw.indexOf(0);
      if (nullIdx === -1) return null;
      const header = raw.subarray(0, nullIdx).toString("utf8");
      const spaceIdx = header.indexOf(" ");
      const type = spaceIdx !== -1 ? header.slice(0, spaceIdx) : header;
      return { type, body: raw.subarray(nullIdx + 1) };
    } catch {
      return null;
    }
  }

  private readCommitText(commitSha: string): string {
    const obj = this.readLooseObject(commitSha);
    if (obj && obj.type === "commit") {
      return obj.body.toString("utf8");
    }
    return this.exec(["cat-file", "-p", commitSha]);
  }

  private readTreeEntries(treeSha: string): TreeEntry[] {
    const obj = this.readLooseObject(treeSha);
    if (obj && obj.type === "tree") {
      const entries: TreeEntry[] = [];
      let offset = 0;
      const buf = obj.body;
      while (offset < buf.length) {
        const spaceIdx = buf.indexOf(0x20, offset);
        const nullIdx = buf.indexOf(0x00, spaceIdx + 1);
        if (spaceIdx === -1 || nullIdx === -1 || nullIdx + 21 > buf.length) break;

        const mode = buf.subarray(offset, spaceIdx).toString("utf8");
        const name = buf.subarray(spaceIdx + 1, nullIdx).toString("utf8");
        const sha = buf.subarray(nullIdx + 1, nullIdx + 21).toString("hex");
        const kind: "blob" | "tree" = mode === "40000" || mode === "040000" ? "tree" : "blob";

        entries.push({ kind, sha, name });
        offset = nullIdx + 21;
      }
      return entries;
    }

    const raw = this.exec(["cat-file", "-p", treeSha]);
    const entries: TreeEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\d+\s+(blob|tree)\s+([0-9a-f]{40})\t(.+)$/);
      if (match) {
        entries.push({ kind: match[1] as "blob" | "tree", sha: match[2], name: match[3] });
      }
    }
    return entries;
  }

  private readPathFromTree(rootTreeSha: string, vaultPath: string): string | null {
    let currentTreeSha = rootTreeSha;
    const segments = vaultPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const entry = this.readTreeEntries(currentTreeSha).find((e) => e.name === seg);
      if (!entry) return null;

      if (i === segments.length - 1) {
        if (entry.kind !== "blob") return null;
        return this.readBlob(entry.sha);
      }

      if (entry.kind !== "tree") return null;
      currentTreeSha = entry.sha;
    }

    return null;
  }

  private findFirstMarkdownBlobInTree(treeSha: string): string | null {
    for (const entry of this.readTreeEntries(treeSha)) {
      if (entry.kind === "blob" && entry.name.toLowerCase().endsWith(".md")) {
        return this.readBlob(entry.sha);
      }
      if (entry.kind === "tree") {
        const nested = this.findFirstMarkdownBlobInTree(entry.sha);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  private readBlob(blobSha: string): string {
    const obj = this.readLooseObject(blobSha);
    if (obj) {
      return obj.body.toString("utf8");
    }
    return this.exec(["cat-file", "-p", blobSha]);
  }

  private requireModule(): WasmGitModule {
    if (!this.lg) {
      throw new Error("WasmGitEngine não inicializado. Chame init() primeiro.");
    }
    this.lg.FS.chdir(REPO_MOUNT);
    return this.lg;
  }

  private exec(args: string[]): string {
    const lg = this.requireModule();
    this.callMainCount++;
    return lg.callWithOutput(args);
  }

  private clearIndex(): void {
    const FS = this.requireModule().FS;
    try {
      FS.unlink(`${REPO_MOUNT}/.git/index`);
    } catch {
      // index may not exist yet
    }
  }

  private setOrphanHead(branchName: string): void {
    this.clearIndex();
    this.pointHeadToBranch(branchName);
  }

  private pointHeadToBranch(branchName: string): void {
    const FS = this.requireModule().FS;
    FS.writeFile(`${REPO_MOUNT}/.git/HEAD`, `ref: refs/heads/${branchName}\n`);
  }

  private createBranchAt(branchName: string, commitSha: string): void {
    const FS = this.requireModule().FS;
    const refPath = `${REPO_MOUNT}/.git/refs/heads/${branchName}`;
    const dir = refPath.slice(0, refPath.lastIndexOf("/"));
    FS.mkdirTree(dir);
    FS.writeFile(refPath, `${commitSha.trim()}\n`);
  }

  private deleteBranchRef(branchName: string): void {
    const FS = this.requireModule().FS;
    const vfsRefPath = `${REPO_MOUNT}/.git/refs/heads/${branchName}`;
    try {
      FS.unlink(vfsRefPath);
    } catch {
      // ref pode não existir
    }

    if (this.useMemfsSync) {
      const diskRefPath = join(this.options.repoDir, ".git", "refs", "heads", ...branchName.split("/"));
      rmSync(diskRefPath, { force: true });
    }
  }

  private findEditBranchesSync(
    vaultPath: string
  ): Array<{ editBranch: string; targetBranch: string; seq: number; tipSha: string }> {
    const pathKey = sanitizePathForRef(vaultPath);
    const result: Array<{ editBranch: string; targetBranch: string; seq: number; tipSha: string }> = [];

    for (const ref of this.readAllHeadRefsSync()) {
      const targetBranch = parseEditBranchName(ref.name);
      if (!targetBranch) continue;
      const parsed = parseBranchName(targetBranch);
      if (!parsed || parsed.pathKey !== pathKey) continue;

      result.push({ editBranch: ref.name, targetBranch, seq: parsed.seq, tipSha: ref.sha });
    }

    return result.sort((a, b) => a.seq - b.seq);
  }

  private setEditPointerSync(vaultPath: string, branchName: string, commitSha: string): void {
    const targetEditBranch = formatEditBranchName(branchName);
    for (const existing of this.findEditBranchesSync(vaultPath)) {
      if (existing.editBranch !== targetEditBranch) {
        this.deleteBranchRef(existing.editBranch);
      }
    }
    this.createBranchAt(targetEditBranch, commitSha);
  }

  private clearEditPointerSync(vaultPath: string): void {
    for (const existing of this.findEditBranchesSync(vaultPath)) {
      this.deleteBranchRef(existing.editBranch);
    }
  }

  private formatDeleteTimestamp(date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
      date.getHours()
    )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  }

  private hydrateGitDirFromDisk(): void {
    const FS = this.lg!.FS;
    const diskGit = join(this.options.repoDir, ".git");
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

    copyRecursive(diskGit, `${REPO_MOUNT}/.git`, false);
  }

  private async ensureDiskDirAsync(diskDir: string): Promise<void> {
    if (this.createdDiskDirs.has(diskDir)) return;
    await mkdir(diskDir, { recursive: true });
    this.createdDiskDirs.add(diskDir);
  }

  private async flushRefToDiskAsync(branchName: string, commitSha: string): Promise<void> {
    const diskRefPath = join(this.options.repoDir, ".git", "refs", "heads", ...branchName.split("/"));
    await this.ensureDiskDirAsync(dirname(diskRefPath));
    await writeFile(diskRefPath, `${commitSha.trim()}\n`);
  }

  private async flushGitDirToDiskAsync(): Promise<void> {
    if (!this.lg) return;
    const FS = this.lg.FS;
    const vfsGit = `${REPO_MOUNT}/.git`;
    const diskGit = join(this.options.repoDir, ".git");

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
}

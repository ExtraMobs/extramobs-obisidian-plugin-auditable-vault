import initGit, { type WasmGitModule } from "wasm-git/lg2.js";
import embeddedWasmBinary from "wasm-git/lg2.wasm";
import type { MemfsDiskSync } from "./memfs-disk-sync";
import type { IBinaryStorageAdapter } from "./storage-adapter";

export interface WasmRuntimeOptions {
  storage: IBinaryStorageAdapter;
  repoMount: string;
  authorName: string;
  authorEmail: string;
}

const MAX_CALLS_BEFORE_RECYCLE = 60;

function sanitizeGitConfigValue(value: string, fallback: string): string {
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Gerencia o ciclo de vida da instância WebAssembly do `wasm-git` em MEMFS
 * (100% compatível com Desktop e Mobile), com reciclagem periódica em RAM
 * para evitar vazamento de stack.
 */
export class WasmGitRuntime {
  private lg: WasmGitModule | null = null;
  private wasmBytes: Uint8Array | null = null;
  private callMainCount = 0;
  private authorName: string;
  private authorEmail: string;

  constructor(
    private readonly options: WasmRuntimeOptions,
    private readonly diskSync: MemfsDiskSync
  ) {
    this.authorName = sanitizeGitConfigValue(options.authorName, "Obsidian Audit");
    this.authorEmail = sanitizeGitConfigValue(options.authorEmail, "audit@obsidian.local");
  }

  async init(): Promise<void> {
    await this.options.storage.mkdir("");
    if (!embeddedWasmBinary || embeddedWasmBinary.byteLength === 0) {
      throw new Error("Binário lg2.wasm embutido indisponível.");
    }
    this.wasmBytes = embeddedWasmBinary;
    await this.bootInstance(false);
  }

  async bootInstance(reuseMemorySnapshot = false): Promise<void> {
    if (!this.wasmBytes) {
      throw new Error("WasmGitRuntime não inicializado. Chame init() primeiro.");
    }

    const memorySnapshot =
      reuseMemorySnapshot && this.lg ? this.diskSync.snapshotVfsGitDir(this.lg.FS) : null;

    const wasmBytes = this.wasmBytes;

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
    this.ensureVfsDir(FS, "/home");
    this.ensureVfsDir(FS, "/home/web_user");
    this.writeGitConfig(FS);
    this.ensureVfsDir(FS, this.options.repoMount);

    FS.chdir(this.options.repoMount);
    this.callMainCount = 0;

    if (memorySnapshot) {
      this.diskSync.restoreSnapshotToVfs(FS, memorySnapshot);
    } else if (await this.options.storage.exists(".git")) {
      await this.diskSync.hydrateFromDiskAsync(FS);
    }
  }

  updateAuthor(authorName: string, authorEmail: string): void {
    this.authorName = sanitizeGitConfigValue(authorName, "Obsidian Audit");
    this.authorEmail = sanitizeGitConfigValue(authorEmail, "audit@obsidian.local");
    if (this.lg) {
      this.writeGitConfig(this.lg.FS);
    }
  }

  requireModule(): WasmGitModule {
    if (!this.lg) {
      throw new Error("WasmGitEngine não inicializado. Chame init() primeiro.");
    }
    this.lg.FS.chdir(this.options.repoMount);
    return this.lg;
  }

  exec(args: string[]): string {
    const lg = this.requireModule();
    this.callMainCount++;
    return lg.callWithOutput(args);
  }

  async runWithRecycleRetry<T>(
    op: () => Promise<T> | T,
    onBeforeRetry?: () => void
  ): Promise<T> {
    if (this.callMainCount >= MAX_CALLS_BEFORE_RECYCLE) {
      if (this.lg) {
        await this.diskSync.flushGitDirToDiskAsync(this.lg.FS);
      }
      await this.bootInstance(true);
    }

    try {
      return await op();
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        onBeforeRetry?.();
        await this.bootInstance(false);
        return await op();
      }
      throw err;
    }
  }

  async flushToDiskIfNeeded(): Promise<void> {
    if (this.lg) {
      await this.diskSync.flushGitDirToDiskAsync(this.lg.FS);
    }
  }

  dispose(): void {
    this.lg = null;
  }

  private writeGitConfig(FS: WasmGitModule["FS"]): void {
    FS.writeFile(
      "/home/web_user/.gitconfig",
      `[user]\nname = ${this.authorName}\nemail = ${this.authorEmail}\n`
    );
  }

  private ensureVfsDir(FS: WasmGitModule["FS"], path: string): void {
    try {
      FS.mkdir(path);
    } catch {
      // directory already exists
    }
  }
}

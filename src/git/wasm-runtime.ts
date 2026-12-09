import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import initGit, { type WasmGitModule } from "wasm-git/lg2.js";
import type { MemfsDiskSync } from "./memfs-disk-sync";

export interface WasmRuntimeOptions {
  repoDir: string;
  pluginDir: string;
  repoMount: string;
  authorName: string;
  authorEmail: string;
  forceMemfs: boolean;
}

const MAX_CALLS_BEFORE_RECYCLE = 60;

/**
 * Gerencia o ciclo de vida da instância WebAssembly do `wasm-git`,
 * incluindo boot com `instantiateWasm`, detecção NODEFS/MEMFS,
 * configuração de autor e reciclagem periódica para evitar vazamento de stack.
 */
export class WasmGitRuntime {
  private lg: WasmGitModule | null = null;
  private wasmBytes: Buffer | null = null;
  private callMainCount = 0;
  private memfsSyncMode = false;
  private authorName: string;
  private authorEmail: string;

  constructor(
    private readonly options: WasmRuntimeOptions,
    private readonly diskSync: MemfsDiskSync
  ) {
    this.authorName = options.authorName;
    this.authorEmail = options.authorEmail;
  }

  get isMemfsSync(): boolean {
    return this.memfsSyncMode;
  }

  get isLoaded(): boolean {
    return this.lg !== null;
  }

  async init(): Promise<void> {
    mkdirSync(this.options.repoDir, { recursive: true });
    const wasmPath = join(this.options.pluginDir, "lg2.wasm");
    if (!existsSync(wasmPath)) {
      throw new Error(`Arquivo lg2.wasm não encontrado em: ${wasmPath}`);
    }
    this.wasmBytes = readFileSync(wasmPath);
    await this.bootInstance();
  }

  async bootInstance(): Promise<void> {
    if (!this.wasmBytes) {
      throw new Error("WasmGitRuntime não inicializado. Chame init() primeiro.");
    }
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

    if (!this.options.forceMemfs) {
      try {
        FS.mount(FS.filesystems.NODEFS, { root: this.options.repoDir }, this.options.repoMount);
        this.memfsSyncMode = false;
      } catch {
        this.memfsSyncMode = true;
      }
    } else {
      this.memfsSyncMode = true;
    }

    FS.chdir(this.options.repoMount);
    this.callMainCount = 0;

    if (this.memfsSyncMode && existsSync(join(this.options.repoDir, ".git"))) {
      this.diskSync.hydrateFromDisk(FS);
    }
  }

  updateAuthor(authorName: string, authorEmail: string): void {
    this.authorName = authorName;
    this.authorEmail = authorEmail;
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

  async runWithRecycleRetry<T>(op: () => Promise<T> | T): Promise<T> {
    if (this.callMainCount >= MAX_CALLS_BEFORE_RECYCLE) {
      if (this.memfsSyncMode && this.lg) {
        await this.diskSync.flushGitDirToDiskAsync(this.lg.FS);
      }
      await this.bootInstance();
    }

    try {
      return await op();
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        await this.bootInstance();
        return await op();
      }
      throw err;
    }
  }

  async flushToDiskIfNeeded(): Promise<void> {
    if (this.memfsSyncMode && this.lg) {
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

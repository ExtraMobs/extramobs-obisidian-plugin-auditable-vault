declare module "wasm-git/lg2.js" {
  export interface EmscriptenFS {
    mkdir(path: string): void;
    mkdirTree(path: string): void;
    mount(type: unknown, opts: { root: string }, mountpoint: string): void;
    chdir(path: string): void;
    writeFile(path: string, data: string | Uint8Array): void;
    readFile(path: string, opts: { encoding: "utf8" }): string;
    readFile(path: string): Uint8Array;
    unlink(path: string): void;
    readdir(path: string): string[];
    stat(path: string): { mode: number };
    isDir(mode: number): boolean;
    filesystems: {
      NODEFS: unknown;
    };
  }

  export interface WasmGitModule {
    FS: EmscriptenFS;
    callMain(args: string[]): number;
    callWithOutput(args: string[]): string;
  }

  export default function initGit(options?: {
    instantiateWasm?: (
      imports: WebAssembly.Imports,
      receiveInstance: (instance: WebAssembly.Instance) => void
    ) => Record<string, unknown>;
    locateFile?: (path: string) => string;
    print?: (text: string) => void;
    printErr?: (text: string) => void;
  }): Promise<WasmGitModule>;
}

declare module "wasm-git/lg2.wasm" {
  const wasmBinary: Uint8Array;
  export default wasmBinary;
}

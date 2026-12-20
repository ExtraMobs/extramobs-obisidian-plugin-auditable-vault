// Infraestrutura compartilhada dos testes: bundle esbuild dos módulos e utilitários de storage/rede.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import esbuild from "esbuild";

export function createNodeFsStorage(repoDir) {
  const resolveRel = (rel) => {
    const clean = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return clean ? join(repoDir, ...clean.split("/")) : repoDir;
  };
  return {
    async exists(rel) {
      return existsSync(resolveRel(rel));
    },
    async mkdir(rel) {
      await mkdir(resolveRel(rel), { recursive: true });
    },
    async readBinary(rel) {
      return new Uint8Array(await readFile(resolveRel(rel)));
    },
    async writeBinary(rel, data) {
      const target = resolveRel(rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
    },
    async remove(rel) {
      await rm(resolveRel(rel), { force: true });
    },
    async list(relDir) {
      const cleanDir = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const full = resolveRel(cleanDir);
      if (!existsSync(full)) return { files: [], folders: [] };
      const entries = await readdir(full);
      const files = [];
      const folders = [];
      for (const entry of entries) {
        const st = await stat(join(full, entry));
        const rel = cleanDir ? `${cleanDir}/${entry}` : entry;
        if (st.isDirectory()) folders.push(rel);
        else files.push(rel);
      }
      return { files, folders };
    },
  };
}

export function createInMemoryStorage() {
  const files = new Map();
  const dirs = new Set([""]);
  const norm = (p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return {
    async exists(rel) {
      const c = norm(rel);
      return files.has(c) || dirs.has(c);
    },
    async mkdir(rel) {
      const c = norm(rel);
      if (!c) return;
      let cur = "";
      for (const part of c.split("/").filter(Boolean)) {
        cur = cur ? `${cur}/${part}` : part;
        dirs.add(cur);
      }
    },
    async readBinary(rel) {
      const data = files.get(norm(rel));
      if (!data) throw new Error(`Missing in-memory file: ${rel}`);
      return new Uint8Array(data);
    },
    async writeBinary(rel, data) {
      const c = norm(rel);
      const idx = c.lastIndexOf("/");
      if (idx > 0) await this.mkdir(c.slice(0, idx));
      files.set(c, new Uint8Array(data));
    },
    async remove(rel) {
      files.delete(norm(rel));
    },
    async list(relDir) {
      const c = norm(relDir);
      const prefix = c ? `${c}/` : "";
      const outFiles = [];
      const outFolders = new Set();
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          if (!rest.includes("/")) outFiles.push(f);
        }
      }
      for (const d of dirs) {
        if (d && d.startsWith(prefix)) {
          const rest = d.slice(prefix.length);
          if (rest && !rest.includes("/")) outFolders.add(d);
        }
      }
      return { files: outFiles, folders: Array.from(outFolders) };
    },
  };
}


const require = createRequire(import.meta.url);
const projectRoot = resolve(".");

const testBundleDir = mkdtempSync(join(tmpdir(), "obsidian-audit-test-"));
const entryFile = join(testBundleDir, "entry.ts");
const obsidianStubFile = join(testBundleDir, "obsidian-stub.ts");
const outFile = join(testBundleDir, "bundle.cjs");

writeFileSync(
  obsidianStubFile,
  `
import { StateField } from "@codemirror/state";
export const editorInfoField = StateField.define({ create: () => ({ file: null }), update: (v) => v });
export class Plugin {}
export class PluginSettingTab { constructor(_app, _plugin) {} }
export class Setting {
setName() { return this; }
setDesc() { return this; }
addText() { return this; }
addToggle() { return this; }
}
export class App {}
export class Notice {}
export class Modal {}
export class TFile {
constructor(public path: string) {
  const idx = path.lastIndexOf(".");
  this.extension = idx !== -1 ? path.slice(idx + 1) : "";
}
extension: string;
}
`
);

writeFileSync(
  entryFile,
  `
export * as branchNaming from ${JSON.stringify(join(projectRoot, "src/git/branch-naming.ts"))};
export { DiskGitEngine } from ${JSON.stringify(join(projectRoot, "src/git/disk-git-engine.ts"))};
export * as gitCid from ${JSON.stringify(join(projectRoot, "src/ipld/git-cid.ts"))};
export { CID } from "multiformats/cid";
export {
AesGcmBlockTransform,
AsyncSerialQueue,
DynamicBlockTransform,
generateChainSaltHex,
generateLocalDeviceIpns,
generateNodePrivateKeyBase64,
HeliaP2pTransport,
HybridChainAuth,
HybridClock,
HybridEnvelopeCodec,
SyncChainManager,
SyncLogStore,
} from ${JSON.stringify(join(projectRoot, "packages/extramobs-sync-chain/src/index.ts"))};
export { createGitSyncChainManager, GitSyncStateAdapter } from ${JSON.stringify(join(projectRoot, "src/sync/git-sync-state-adapter.ts"))};
export { encodeRepoRoot, verifyRepoRootBytes } from ${JSON.stringify(join(projectRoot, "src/ipld/repo-root.ts"))};
export { AuditController } from ${JSON.stringify(join(projectRoot, "src/audit/audit-controller.ts"))};
export { DraftQueue } from ${JSON.stringify(join(projectRoot, "src/audit/draft-queue.ts"))};
export { sanitizeSettings, splitDeviceLocalSettings } from ${JSON.stringify(join(projectRoot, "src/settings/settings-model.ts"))};
export { detectDefaultDeviceName } from ${JSON.stringify(join(projectRoot, "src/settings/device-name.ts"))};
export { VaultNoteMaterializer } from ${JSON.stringify(join(projectRoot, "src/audit/vault-note-materializer.ts"))};
export { TFile as MockTFile } from "obsidian";
export { createAuditEditorExtension } from ${JSON.stringify(join(projectRoot, "src/editor/cm6-audit-extension.ts"))};
export { EditorState } from "@codemirror/state";
export { history, undo, redo } from "@codemirror/commands";
export { buildCommitGraph } from ${JSON.stringify(join(projectRoot, "src/ui/commit-graph.ts"))};
export { buildLinearTimeline } from ${JSON.stringify(join(projectRoot, "src/ui/linear-timeline.ts"))};
export { TimestampMergeReconciler } from ${JSON.stringify(join(projectRoot, "src/git/branch-reconciler.ts"))};
export { formatCommitMessage, parseCommitMessage } from ${JSON.stringify(join(projectRoot, "src/git/commit-message.ts"))};
export { presentCommit } from ${JSON.stringify(join(projectRoot, "src/ui/commit-presenter.ts"))};
export { formatLocalDateTime } from ${JSON.stringify(join(projectRoot, "src/ui/time-format.ts"))};
export { isTrackedNotePath, isMediaPath, isTrackedHistoryPath } from ${JSON.stringify(join(projectRoot, "src/vault/tracked-files.ts"))};
export * as mediaCodec from ${JSON.stringify(join(projectRoot, "src/media/media-codec.ts"))};
export { formatMediaPointer, parseMediaPointer } from ${JSON.stringify(join(projectRoot, "src/media/media-pointer.ts"))};
export { MediaStore } from ${JSON.stringify(join(projectRoot, "src/media/media-store.ts"))};
export { MediaService } from ${JSON.stringify(join(projectRoot, "src/media/media-service.ts"))};
export { resolveMediaLink } from ${JSON.stringify(join(projectRoot, "src/media/media-links.ts"))};
export { computeLineDiff, computeDiffStats } from ${JSON.stringify(join(projectRoot, "src/ui/text-diff.ts"))};
`
);

await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  platform: "browser",
  format: "cjs",
  nodePaths: [join(projectRoot, "node_modules")],
  loader: {
    ".wasm": "binary",
  },
  alias: {
    obsidian: obsidianStubFile,
    "extramobs-sync-chain": join(projectRoot, "packages/extramobs-sync-chain/src/index.ts"),
  },
  define: {
    "import.meta.url": "import_meta_url",
  },
  banner: {
    js: 'var import_meta_url = require("node:url").pathToFileURL(__filename).href;',
  },
  outfile: outFile,
});

const loaded = require(outFile);
process.on("exit", () => rmSync(testBundleDir, { recursive: true, force: true }));

export const {
  branchNaming,
  DiskGitEngine,
  gitCid,
  CID,
  HybridChainAuth,
  AesGcmBlockTransform,
  DynamicBlockTransform,
  HybridEnvelopeCodec,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  encodeRepoRoot,
  verifyRepoRootBytes,
  SyncChainManager,
  createGitSyncChainManager,
  GitSyncStateAdapter,
  SyncLogStore,
  AuditController,
  buildCommitGraph,
  buildLinearTimeline,
  TimestampMergeReconciler,
  HybridClock,
  formatLocalDateTime,
  isTrackedNotePath,
  isMediaPath,
  isTrackedHistoryPath,
  mediaCodec,
  formatMediaPointer,
  parseMediaPointer,
  MediaStore,
  MediaService,
  resolveMediaLink,
  formatCommitMessage,
  parseCommitMessage,
  presentCommit,
  computeLineDiff,
  computeDiffStats,
  AsyncSerialQueue,
  DraftQueue,
  sanitizeSettings,
  splitDeviceLocalSettings,
  detectDefaultDeviceName,
  VaultNoteMaterializer,
  MockTFile,
  HeliaP2pTransport,
  generateNodePrivateKeyBase64,
  createAuditEditorExtension,
  EditorState,
  history,
  undo,
  redo,
} = loaded;

export const createSharedMockNetwork = () => {
  const envelopeListeners = new Set();
  const peerSubListeners = new Set();
  const networkEngines = [];
  const publishedEnvelopes = [];

  const createTransport = (ownEngine, peerIdStr) => {
    if (!networkEngines.includes(ownEngine)) networkEngines.push(ownEngine);
    let status = "disconnected";
    return {
      async start() {
        status = "connected";
      },
      async stop() {
        status = "disconnected";
      },
      getStatus() {
        return status;
      },
      getPeerId() {
        return peerIdStr;
      },
      getMultiaddrs() {
        return [`/p2p-circuit/p2p/${peerIdStr}`];
      },
      getNetworkStats() {
        return { connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: this.getMultiaddrs() };
      },
      async dialPeer() {
        return true;
      },
      async publishEnvelope(envelope) {
        publishedEnvelopes.push(envelope);
        for (const listener of envelopeListeners) {
          listener(envelope);
        }
      },
      onEnvelope(listener) {
        envelopeListeners.add(listener);
        return () => envelopeListeners.delete(listener);
      },
      onPeerSubscribed(listener) {
        peerSubListeners.add(listener);
        return () => peerSubListeners.delete(listener);
      },
      async fetchBlock(cid) {
        for (const eng of networkEngines) {
          if (await eng.getIpldBridge().getBlockstore().has(cid)) {
            return eng.getIpldBridge().getBlockstore().get(cid);
          }
        }
        throw new Error(`Block not found: ${cid.toString()}`);
      },
      async fetchDag(rootCid, stopAtCids) {
        let count = 0;
        for (const eng of networkEngines) {
          const bs = eng.getIpldBridge().getBlockstore();
          if (!(await bs.has(rootCid))) continue;
          for await (const blk of bs.walkDag(rootCid, stopAtCids)) {
            const existed = await ownEngine.getIpldBridge().getBlockstore().has(blk.cid);
            await ownEngine.getIpldBridge().getBlockstore().put(blk.cid, blk.bytes);
            if (!existed) count++;
          }
          return count;
        }
        return count;
      },
    };
  };

  return { createTransport, publishedEnvelopes };
};

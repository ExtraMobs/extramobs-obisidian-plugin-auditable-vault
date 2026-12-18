import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";

function createNodeFsStorage(repoDir) {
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

function createInMemoryStorage() {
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

let testBundleDir;
let branchNaming;
let DiskGitEngine;
let gitCid;
let CID;
let HybridChainAuth;
let AesGcmBlockTransform;
let DynamicBlockTransform;
let HybridEnvelopeCodec;
let generateChainSaltHex;
let generateLocalDeviceIpns;
let encodeRepoRoot;
let verifyRepoRootBytes;
let SyncChainManager;
let createGitSyncChainManager;
let GitSyncStateAdapter;
let SyncLogStore;
let AuditController;
let buildCommitGraph;
let buildLinearTimeline;
let TimestampMergeReconciler;
let HybridClock;
let formatLocalDateTime;
let formatCommitMessage;
let parseCommitMessage;
let presentCommit;
let computeLineDiff;
let computeDiffStats;
let AsyncSerialQueue;
let DraftQueue;
let sanitizeSettings;
let splitDeviceLocalSettings;
let detectDefaultDeviceName;
let VaultNoteMaterializer;
let MockTFile;
let HeliaP2pTransport;
let generateNodePrivateKeyBase64;
let createAuditEditorExtension;
let EditorState;
let history;
let undo;
let redo;

before(async () => {
  testBundleDir = mkdtempSync(join(tmpdir(), "obsidian-audit-test-"));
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
export { sanitizeSettings, splitDeviceLocalSettings } from ${JSON.stringify(join(projectRoot, "src/settings/audit-settings.ts"))};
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
  branchNaming = loaded.branchNaming;
  DiskGitEngine = loaded.DiskGitEngine;
  gitCid = loaded.gitCid;
  CID = loaded.CID;
  HybridChainAuth = loaded.HybridChainAuth;
  AesGcmBlockTransform = loaded.AesGcmBlockTransform;
  DynamicBlockTransform = loaded.DynamicBlockTransform;
  HybridEnvelopeCodec = loaded.HybridEnvelopeCodec;
  generateChainSaltHex = loaded.generateChainSaltHex;
  generateLocalDeviceIpns = loaded.generateLocalDeviceIpns;
  encodeRepoRoot = loaded.encodeRepoRoot;
  verifyRepoRootBytes = loaded.verifyRepoRootBytes;
  SyncChainManager = loaded.SyncChainManager;
  createGitSyncChainManager = loaded.createGitSyncChainManager;
  GitSyncStateAdapter = loaded.GitSyncStateAdapter;
  SyncLogStore = loaded.SyncLogStore;
  AuditController = loaded.AuditController;
  buildCommitGraph = loaded.buildCommitGraph;
  buildLinearTimeline = loaded.buildLinearTimeline;
  TimestampMergeReconciler = loaded.TimestampMergeReconciler;
  HybridClock = loaded.HybridClock;
  formatLocalDateTime = loaded.formatLocalDateTime;
  formatCommitMessage = loaded.formatCommitMessage;
  parseCommitMessage = loaded.parseCommitMessage;
  presentCommit = loaded.presentCommit;
  computeLineDiff = loaded.computeLineDiff;
  computeDiffStats = loaded.computeDiffStats;
  AsyncSerialQueue = loaded.AsyncSerialQueue;
  DraftQueue = loaded.DraftQueue;
  sanitizeSettings = loaded.sanitizeSettings;
  splitDeviceLocalSettings = loaded.splitDeviceLocalSettings;
  detectDefaultDeviceName = loaded.detectDefaultDeviceName;
  VaultNoteMaterializer = loaded.VaultNoteMaterializer;
  MockTFile = loaded.MockTFile;
  HeliaP2pTransport = loaded.HeliaP2pTransport;
  generateNodePrivateKeyBase64 = loaded.generateNodePrivateKeyBase64;
  createAuditEditorExtension = loaded.createAuditEditorExtension;
  EditorState = loaded.EditorState;
  history = loaded.history;
  undo = loaded.undo;
  redo = loaded.redo;
});

after(() => {
  if (testBundleDir) {
    rmSync(testBundleDir, { recursive: true, force: true });
  }
});

describe("branch-naming", () => {
  it("sanitizes vault paths without collisions and formats edit/archive names", () => {
    const withSpaces = branchNaming.sanitizePathForRef("Pasta Com Espaços/Nota 1.md");
    const withUnderscores = branchNaming.sanitizePathForRef("Pasta_Com_Espaços/Nota_1.md");
    assert.notEqual(withSpaces, withUnderscores);
    assert.equal(withUnderscores, "Pasta_Com_Espaços/Nota_1.md");

    const lockSanitized = branchNaming.sanitizePathForRef("a\\b\\nota.lock");
    assert.match(lockSanitized, /^a\/b\/nota_lock_[0-9a-f]{8}$/);

    const full = branchNaming.formatBranchName("Pasta/Nota_A.md", 3);
    assert.equal(full, "Pasta/Nota_A.md/3");

    const editName = branchNaming.formatEditBranchName(full);
    assert.equal(editName, "edit_Pasta/Nota_A.md/3");

    const archived = branchNaming.formatArchivedBranchName(full, "20261209-080000");
    assert.equal(archived, "deleted-20261209-080000-Pasta/Nota_A.md/3");
  });
});

for (const mode of ["nodefs-adapter", "mobile-in-memory"]) {
  describe(`DiskGitEngine (${mode})`, () => {
    it("isolates orphan branches, supports bifurcation, rename, delete, and persistence", async () => {
      const repoDir = mode === "nodefs-adapter" ? mkdtempSync(join(tmpdir(), "audit-repo-")) : null;
      const sharedStorage = mode === "nodefs-adapter" ? createNodeFsStorage(repoDir) : createInMemoryStorage();
      try {
        const engine = new DiskGitEngine({
          storage: sharedStorage,
        });
        await engine.init();

        // 1. Duas notas em branches órfãs isoladas
        const a1 = await engine.commitFile("Pasta/NotaA.md", "conteudo A v1", "v1");
        const a2 = await engine.commitFile("Pasta/NotaA.md", "conteudo A v2", "v2", a1.commitSha);
        const b1 = await engine.commitFile("NotaB.md", "conteudo B v1", "b1");

        assert.equal(a1.branchName, "Pasta/NotaA.md/1");
        assert.equal(a2.branchName, "Pasta/NotaA.md/1");
        assert.equal(a2.bifurcated, false);
        assert.equal(b1.branchName, "NotaB.md/1");

        // Amend em commit não-raiz mantém o mesmo pai e não cria commit extra
        const a2Amended = await engine.amendFile("Pasta/NotaA.md", "Pasta/NotaA.md/1", "conteudo A v2 amended", "v2-amend");
        assert.equal(await engine.getParentCommit(a2Amended.commitSha), a1.commitSha);
        assert.equal((await engine.getLog("Pasta/NotaA.md/1")).length, 2);
        assert.equal(await engine.readFileAtCommit("Pasta/NotaA.md", a2Amended.commitSha), "conteudo A v2 amended");
        const a2Restored = await engine.amendFile("Pasta/NotaA.md", "Pasta/NotaA.md/1", "conteudo A v2", "v2");
        a2.commitSha = a2Restored.commitSha;

        assert.equal(await engine.readFileAtCommit("Pasta/NotaA.md", a1.commitSha), "conteudo A v1");
        assert.equal(await engine.readFileAtCommit("Pasta/NotaA.md", a2.commitSha), "conteudo A v2");
        assert.equal(await engine.readFileAtCommit("NotaB.md", b1.commitSha), "conteudo B v1");

        // 2. Navegação pai/filho e bifurcação a partir de a1
        assert.equal(await engine.getParentCommit(a2.commitSha), a1.commitSha);
        assert.equal(await engine.getParentCommit(a1.commitSha), null);
        assert.equal(await engine.getChildCommit("Pasta/NotaA.md/1", a1.commitSha), a2.commitSha);

        const aBif = await engine.commitFile("Pasta/NotaA.md", "conteudo A ramo 2", "ramo2", a1.commitSha);
        assert.equal(aBif.bifurcated, true);
        assert.equal(aBif.branchName, "Pasta/NotaA.md/2");

        const branchesA = await engine.listBranches("Pasta/NotaA.md");
        assert.equal(branchesA.length, 2);
        assert.equal(branchesA[0].tipSha, a2.commitSha);
        assert.equal(branchesA[1].tipSha, aBif.commitSha);

        // 3. Rename mantém branches antigas congeladas e continua histórico no novo caminho
        const renamed = await engine.renameFile("Pasta/NotaA.md", "Arquivo/NotaARenomeada.md", "conteudo A renomeada");
        assert.equal(renamed.branchName, "Arquivo/NotaARenomeada.md/1");
        const renamedParent = await engine.getParentCommit(renamed.commitSha);
        assert.equal(renamedParent, aBif.commitSha);
        assert.equal(await engine.readFileAtCommit("Arquivo/NotaARenomeada.md", a1.commitSha), "conteudo A v1");

        // 4. Delete arquiva branches sob `deleted-<timestamp>-...` e permite recriar com histórico limpo
        const del = await engine.deleteFile("NotaB.md");
        assert.ok(del);
        assert.match(del.branchName, /^deleted-\d{8}-\d{6}-NotaB\.md\/1$/);
        const logB = await engine.getLog(del.branchName);
        assert.equal(logB.length, 2);
        assert.equal(logB[0].message, formatCommitMessage("delete", "note_deleted", "NotaB.md"));
        assert.deepEqual(await engine.listBranches("NotaB.md"), []);

        const recreatedB = await engine.commitFile("NotaB.md", "nova nota B", "new b1");
        assert.equal(recreatedB.branchName, "NotaB.md/1");
        assert.equal(await engine.getParentCommit(recreatedB.commitSha), null);
        const logNewB = await engine.getLog("NotaB.md/1");
        assert.equal(logNewB.length, 1);

        // 5. Persistência após dispose + re-init
        await engine.dispose();
        const engine2 = new DiskGitEngine({
          storage: sharedStorage,
        });
        await engine2.init();
        const branchesAfterReload = await engine2.listBranches("Pasta/NotaA.md");
        assert.equal(branchesAfterReload.length, 0);
        assert.equal(await engine2.readFileAtCommit("Arquivo/NotaARenomeada.md", a2.commitSha), "conteudo A v2");
        assert.equal((await engine2.getLog("NotaB.md/1")).length, 1);
        assert.equal(await engine2.readFileAtCommit("NotaB.md", recreatedB.commitSha), "nova nota B");
        await engine2.dispose();
      } finally {
        if (repoDir) rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it("handles 100 consecutive amends without WASM memory out-of-bounds", async () => {
      const repoDir = mode === "nodefs-adapter" ? mkdtempSync(join(tmpdir(), "audit-stress-")) : null;
      const storage = mode === "nodefs-adapter" ? createNodeFsStorage(repoDir) : createInMemoryStorage();
      try {
        const engine = new DiskGitEngine({
          storage,
        });
        await engine.init();

        const initRes = await engine.commitFile("Stress.md", "0", "init");
        let lastSha = initRes.commitSha;
        for (let i = 1; i <= 100; i++) {
          const res = await engine.amendFile("Stress.md", initRes.branchName, `conteudo ${i}`, "edit: live");
          lastSha = res.commitSha;
        }

        const log = await engine.getLog(initRes.branchName);
        assert.equal(log.length, 1);
        assert.equal(log[0].sha, lastSha);
        assert.equal(await engine.readFileAtCommit("Stress.md", lastSha), "conteudo 100");
        await engine.dispose();
      } finally {
        if (repoDir) rmSync(repoDir, { recursive: true, force: true });
      }
    });
  });
}

describe("AuditController", () => {
  it("handles flush-before-undo, redo, and bifurcation on edit after undo", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-ctrl-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Teste.md";
      await controller.ensureFileTracked(path, "linha 1");
      // Sem alteração não deve gerar commit duplicado
      assert.equal(await controller.commitSnapshot(path, "linha 1", "noop"), null);

      await controller.commitSnapshot(path, "linha 1\nlinha 2", "edit 2");

      // Undo com edição pendente não commitada: deve fazer flush antes de recuar
      const undo1 = await controller.undo(path, "linha 1\nlinha 2\nlinha 3");
      assert.ok(undo1);
      assert.equal(undo1.content, "linha 1\nlinha 2");
      assert.equal(undo1.branchName, "Notas/Teste.md/1");

      // Simula abrir o modal de histórico após Ctrl+Z e depois dar Ctrl+Z novamente
      const midState = await controller.getFileAuditState(path);
      const midLog = await engine.getLog(midState.activeBranch);
      assert.ok(midLog.length >= 3);
      await engine.readFileAtCommit(path, midState.activeCommitSha);

      const undoSecond = await controller.undo(path, undo1.content);
      assert.ok(undoSecond);
      assert.equal(undoSecond.content, "linha 1");
      assert.equal(await controller.redo(path).then((r) => r?.content), "linha 1\nlinha 2");

      // Redo volta para o flush
      const redo1 = await controller.redo(path);
      assert.ok(redo1);
      assert.equal(redo1.content, "linha 1\nlinha 2\nlinha 3");

      // Undo duas vezes até v1 e edita -> cria bifurcação /2
      await controller.undo(path, redo1.content);
      const undoRoot = await controller.undo(path, "linha 1\nlinha 2");
      assert.ok(undoRoot);
      assert.equal(undoRoot.content, "linha 1");

      const bif = await controller.commitSnapshot(path, "linha 1 alternativa", "alt");
      assert.ok(bif);
      assert.equal(bif.bifurcated, true);
      assert.equal(bif.branchName, "Notas/Teste.md/2");

      const state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 2);
      assert.equal(savedState.cursors[path].activeBranch, "Notas/Teste.md/2");

      const log1 = await engine.getLog("Notas/Teste.md/1");
      assert.ok(log1.length >= 2);
      assert.equal(log1[log1.length - 1].parentSha, null);
      assert.equal(log1[0].parentSha, log1[1].sha);

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("coalesces rapid live edits with amend within open group and seals on closeEditGroup", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-live-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Live.md";
      await controller.ensureFileTracked(path, "");

      // Digitação rápida dentro do mesmo grupo: deve consolidar em 1 único commit (via amend)
      controller.recordLiveEdit(path, "o", "edit: live");
      controller.recordLiveEdit(path, "ol", "edit: live");
      controller.recordLiveEdit(path, "ola", "edit: live");
      controller.recordLiveEdit(path, "ola mundo", "edit: live");
      await controller.waitForIdle();

      let branches = await engine.listBranches(path);
      assert.equal(branches.length, 1);
      let log = await engine.getLog(branches[0].name);
      assert.equal(log.length, 2); // init + 1 commit consolidado
      assert.equal(await engine.readFileAtCommit(path, log[0].sha), "ola mundo");

      // Fecha o grupo: próxima edição gera um novo commit filho
      await controller.closeEditGroup(path, "ola mundo!", "edit: undo-group");
      controller.recordLiveEdit(path, "ola mundo! tudo", "edit: live");
      controller.recordLiveEdit(path, "ola mundo! tudo bem", "edit: live");
      await controller.waitForIdle();

      log = await engine.getLog(branches[0].name);
      assert.equal(log.length, 3);
      assert.equal(await engine.readFileAtCommit(path, log[0].sha), "ola mundo! tudo bem");

      // Undo + edições rápidas após undo -> cria exatamente 1 bifurcação (/2) e faz amend nela
      const undone = await controller.undo(path, "ola mundo! tudo bem");
      assert.ok(undone);
      assert.equal(undone.content, "ola mundo!");

      let bifurcations = 0;
      controller.recordLiveEdit(path, "ola mundo! ramo", "edit: live", () => bifurcations++);
      controller.recordLiveEdit(path, "ola mundo! ramo 2", "edit: live", () => bifurcations++);
      await controller.waitForIdle();

      assert.equal(bifurcations, 1);
      branches = await engine.listBranches(path);
      assert.equal(branches.length, 2);
      assert.equal(branches[1].name, "Notas/Live.md/2");
      const log2 = await engine.getLog("Notas/Live.md/2");
      assert.equal(log2.length, 3); // init -> ola mundo! -> ola mundo! ramo 2
      assert.equal(await engine.readFileAtCommit(path, log2[0].sha), "ola mundo! ramo 2");

      // Limpar para vazio nunca deve sobrescrever o commit anterior via amend
      controller.recordLiveEdit(path, "texto importante", "edit: live");
      await controller.waitForIdle();
      await controller.commitSnapshot(path, "", "edit: cleared");
      const undoCleared = await controller.undo(path, "");
      assert.ok(undoCleared);
      assert.equal(undoCleared.content, "texto importante");
      const redoCleared = await controller.redo(path);
      assert.ok(redoCleared);
      assert.equal(redoCleared.content, "");

      // Ponteiro de edição `edit_<branch>` acompanha o cursor e permite recuperação sem data.json
      const afterUndoPtr = await controller.undo(path, "");
      assert.ok(afterUndoPtr);
      const gitPtr = await engine.getEditPointer(path);
      assert.deepEqual(gitPtr, {
        activeBranch: afterUndoPtr.branchName,
        activeCommitSha: afterUndoPtr.commitSha,
      });

      const recoveredController = new AuditController(engine, { cursors: {} }, async () => {});
      await recoveredController.ensureFileTracked(path, "qualquer");
      const recoveredState = await recoveredController.getFileAuditState(path);
      assert.equal(recoveredState.activeBranch, afterUndoPtr.branchName);
      assert.equal(recoveredState.activeCommitSha, afterUndoPtr.commitSha);

      // Delete remove a branch `edit_*`
      await controller.handleDelete(path);
      assert.equal(await engine.getEditPointer(path), null);

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("syncs reactively on native CM6 undo/redo and bifurcates on subsequent edit", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-native-undo-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Nativa.md";
      await controller.ensureFileTracked(path, "v1");
      await controller.closeEditGroup(path, "v1", "init");

      controller.recordLiveEdit(path, "v2", "edit: live");
      await controller.waitForIdle();
      await controller.closeEditGroup(path, "v2", "edit: undo-group");

      // Simula Ctrl+Z nativo (com texto pendente v3 ainda não selado -> v2)
      await controller.syncAfterNativeUndo(path, "v3", "v2");
      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v2");

      // Simula Ctrl+Y nativo (volta para v3)
      await controller.syncAfterNativeRedo(path, "v3");
      state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v3");

      // Simula Ctrl+Z nativo de volta para v1 e nova edição -> bifurca para /2
      await controller.syncAfterNativeUndo(path, "v3", "v2");
      await controller.syncAfterNativeUndo(path, "v2", "v1");
      controller.recordLiveEdit(path, "v1-bif", "edit: live");
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 2);
      assert.equal(state.activeBranch, "Notas/Nativa.md/2");
      assert.deepEqual(await engine.getEditPointer(path), {
        activeBranch: "Notas/Nativa.md/2",
        activeCommitSha: state.activeCommitSha,
      });

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("avoids liveCoalesceMs race on group boundary, rapid native undo, and fallback parent step-back", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-race-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Corrida.md";
      await controller.ensureFileTracked(path, "v1");

      // 1) recordLiveEdit dentro dos 120ms seguido imediatamente por recordGroupBoundary
      controller.recordLiveEdit(path, "v1a");
      controller.recordGroupBoundary(path, "v1a", "v2");
      await controller.waitForIdle();

      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v2");
      let log1 = await engine.getLog("Notas/Corrida.md/1");
      assert.equal(log1.length, 3); // init(v1) -> undo-group(v1a) -> live(v2)

      // 2) recordLiveEdit dentro dos 120ms -> syncAfterNativeUndo -> recordLiveEdit imediato (<120ms)
      // Deve fazer flush de v2b, fechar grupo, recuar para v1a, preservar alt e bifurcar para /2
      controller.recordLiveEdit(path, "v2b");
      void controller.syncAfterNativeUndo(path, "v2b", "v1a");
      let bifurcations = 0;
      controller.recordLiveEdit(path, "v1a-alt", "edit: live", () => bifurcations++);
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(bifurcations, 1);
      assert.equal(state.branches.length, 2);
      assert.equal(state.activeBranch, "Notas/Corrida.md/2");
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v1a-alt");

      // 3) Undo nativo com conteúdo intermediário que não bate exatamente com nenhum ancestral:
      // deve recuar para o commit pai imediato (v1a) e bifurcar para /3 na próxima edição
      await controller.syncAfterNativeUndo(path, "v1a-alt", "v1a-parcial");
      controller.recordLiveEdit(path, "v1a-terceira");
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 3);
      assert.equal(state.activeBranch, "Notas/Corrida.md/3");
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v1a-terceira");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("commit-graph", () => {
  it("lays out commits bottom-up with root at bottom and bifurcations in separate lanes", () => {
    const branches = [
      { name: "Nota.md/1", pathKey: "Nota.md", sequence: 1, tipSha: "c2" },
      { name: "Nota.md/2", pathKey: "Nota.md", sequence: 2, tipSha: "c3" },
    ];
    const logsByBranch = new Map([
      [
        "Nota.md/1",
        [
          { sha: "c2", parentSha: "c1", message: "main 2", timestamp: "t2", author: "a" },
          { sha: "c1", parentSha: null, message: "root", timestamp: "t1", author: "a" },
        ],
      ],
      [
        "Nota.md/2",
        [
          { sha: "c3", parentSha: "c1", message: "fork 1", timestamp: "t3", author: "a" },
          { sha: "c1", parentSha: null, message: "root", timestamp: "t1", author: "a" },
        ],
      ],
    ]);

    const graph = buildCommitGraph(branches, logsByBranch);
    assert.equal(graph.rowCount, 3);
    assert.equal(graph.laneCount, 2);

    const bySha = new Map(graph.nodes.map((n) => [n.commit.sha, n]));
    const root = bySha.get("c1");
    const c2 = bySha.get("c2");
    const c3 = bySha.get("c3");

    // Raiz na base (row 2), filhos acima (rows 1 e 0)
    assert.equal(root.row, 2);
    assert.equal(root.lane, 0);
    assert.equal(c2.lane, 0);
    assert.equal(c3.lane, 1);
    assert.ok(c2.row < root.row);
    assert.ok(c3.row < root.row);

    // Aresta de bifurcação cresce de baixo (lane 0, row 2) para cima (lane 1, row < 2)
    const forkEdge = graph.edges.find((e) => e.toLane === 1);
    assert.ok(forkEdge);
    assert.equal(forkEdge.fromLane, 0);
    assert.equal(forkEdge.fromRow, root.row);
    assert.equal(forkEdge.toRow, c3.row);
  });
});

describe("text-diff", () => {
  it("computes added, removed, modified (with inline segments), and unchanged lines", () => {
    const before = "titulo\nlinha removida\nmeio\nola mundo antigo\nfim";
    const after = "titulo\nmeio\nola mundo novo\nlinha adicionada\nfim";

    const rows = computeLineDiff(before, after);
    const stats = computeDiffStats(rows);

    assert.equal(stats.modified, 1);
    assert.equal(stats.removed, 1);
    assert.equal(stats.added, 1);

    const modRow = rows.find((r) => r.type === "modified");
    assert.ok(modRow);
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "equal" && s.text.includes("ola mundo")));
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "del" && s.text.includes("antigo")));
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "add" && s.text.includes("novo")));
  });

  it("reuses common sub-word prefixes and suffixes when refining inline diffs", () => {
    const rows = computeLineDiff("testando versionamentr", "testando versionamento, do git");
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "equal", text: "testando versionament" },
      { kind: "del", text: "r" },
      { kind: "add", text: "o, do git" },
    ]);
  });

  it("groups unrelated edits without splitting on whitespace-only equal bridges", () => {
    const rows = computeLineDiff("Se eu testar com Lorem ipsum da certo?", "Talvezs n");
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "del", text: "Se eu testar com Lorem ipsum da certo?" },
      { kind: "add", text: "Talvezs n" },
    ]);
  });

  it("reuses single-char prefix on pure insertion or deletion without marking it deleted", () => {
    const rows = computeLineDiff(
      "Apenas testando o versionamento, muitas das vezes a",
      "Apenas testando o versionamento, muitas das vezes acontecem bi"
    );
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "equal", text: "Apenas testando o versionamento, muitas das vezes a" },
      { kind: "add", text: "contecem bi" },
    ]);
  });
});

describe("AsyncSerialQueue & DraftQueue", () => {
  it("preserves FIFO order and recovers cleanly after a rejected task", async () => {
    const queue = new AsyncSerialQueue();
    const order = [];

    const p1 = queue.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push("first");
      return 1;
    });

    const p2 = queue.enqueue(() => {
      order.push("failing");
      throw new Error("boom");
    });

    const p3 = queue.enqueue(() => {
      order.push("third");
      return 3;
    });

    assert.equal(await p1, 1);
    await assert.rejects(p2, /boom/);
    assert.equal(await p3, 3);
    await queue.whenIdle();
    assert.deepEqual(order, ["first", "failing", "third"]);
  });

  it("coalesces bursts, filters stale drafts, and preserves newer drafts", async () => {
    const drafts = new DraftQueue(20);
    const drained = [];

    drafts.enqueueDraft("A.md", { content: "1", message: "m1" }, async (_p, d) => {
      drained.push(d.content);
    });
    drafts.enqueueDraft("A.md", { content: "2", message: "m2" }, async (_p, d) => {
      drained.push(d.content);
    });
    await drafts.waitForIdle();
    assert.deepEqual(drained, ["2"]);

    const cutoff = drafts.nextSeq();
    drafts.enqueueDraft("B.md", { content: "new", message: "m" }, async (_p, d) => {
      drained.push(d.content);
    });
    drafts.clearStale("B.md", cutoff);
    const newer = drafts.takeNewer("B.md", cutoff);
    assert.equal(newer?.content, "new");
    await drafts.waitForIdle();
  });
});

describe("DiskGitEngine modular ref store & updateAuthor", () => {
  it("isolates branches across nested folders and updates commit author live", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-author-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
        authorName: "Autor Inicial",
        authorEmail: "inicial@obsidian.local",
      });
      await engine.init();

      const c1 = await engine.commitFile("Pasta A/Nota.md", "v1", "init A");
      await engine.setEditPointer("Pasta A/Nota.md", c1.branchName, c1.commitSha);
      const c2 = await engine.commitFile("Pasta A/Sub/Nota.md", "v1 sub", "init Sub");
      await engine.setEditPointer("Pasta A/Sub/Nota.md", c2.branchName, c2.commitSha);

      const branchesA = await engine.listBranches("Pasta A/Nota.md");
      const branchesSub = await engine.listBranches("Pasta A/Sub/Nota.md");
      assert.equal(branchesA.length, 1);
      assert.equal(branchesA[0].name, branchNaming.formatBranchName("Pasta A/Nota.md", 1));
      assert.equal(branchesSub.length, 1);
      assert.equal(branchesSub[0].name, branchNaming.formatBranchName("Pasta A/Sub/Nota.md", 1));

      assert.deepEqual(await engine.getEditPointer("Pasta A/Nota.md"), {
        activeBranch: branchesA[0].name,
        activeCommitSha: c1.commitSha,
      });
      assert.deepEqual(await engine.getEditPointer("Pasta A/Sub/Nota.md"), {
        activeBranch: branchesSub[0].name,
        activeCommitSha: c2.commitSha,
      });

      await engine.updateAuthor("Novo Autor", "novo@obsidian.local");
      await engine.commitFile("Pasta A/Nota.md", "v2", "edit com novo autor");

      const logA = await engine.getLog(branchesA[0].name);
      assert.equal(logA.length, 2);
      assert.match(logA[0].author, /Novo Autor <novo@obsidian\.local>/);
      assert.match(logA[1].author, /Autor Inicial <inicial@obsidian\.local>/);

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("prunes unreachable loose objects from amends without harming active or deleted branches", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-prune-"));
    const countLooseObjects = () => {
      const objsDir = join(repoDir, ".git", "objects");
      if (!existsSync(objsDir)) return 0;
      let total = 0;
      for (const bucket of readdirSync(objsDir)) {
        if (/^[0-9a-f]{2}$/i.test(bucket)) {
          total += readdirSync(join(objsDir, bucket)).length;
        }
      }
      return total;
    };

    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      const c1 = await engine.commitFile("Ativa.md", "v1", "init");
      for (let i = 0; i < 6; i++) {
        await engine.amendFile("Ativa.md", c1.branchName, `v1-amend-${i}`, "edit: live");
      }

      const d1 = await engine.commitFile("Deletada.md", "conteudo deletado", "init");
      await engine.deleteFile("Deletada.md");

      const beforePrune = countLooseObjects();
      const pruned = await engine.pruneUnreachableObjects();
      const afterPrune = countLooseObjects();

      assert.ok(pruned > 0, `expected pruned > 0, got ${pruned}`);
      assert.ok(afterPrune < beforePrune, `expected ${afterPrune} < ${beforePrune}`);

      const branchesAtiva = await engine.listBranches("Ativa.md");
      assert.equal(branchesAtiva.length, 1);
      assert.equal(await engine.readFileAtCommit("Ativa.md", branchesAtiva[0].tipSha), "v1-amend-5");
      assert.equal(await engine.readFileAtCommit("Deletada.md", d1.commitSha), "conteudo deletado");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("Double native undo after parent fallback & sanitizeSettings & CM6 extension", () => {
  it("does not skip a commit on double Ctrl+Z after immediate-parent fallback", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-double-undo-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
      const path = "Notas/DoubleUndo.md";
      await controller.ensureFileTracked(path, "a");
      await controller.closeEditGroup(path, "a", "init");
      await controller.commitSnapshot(path, "abc", "c1");
      await controller.commitSnapshot(path, "abcdef", "c2");

      // 1º Ctrl+Z parcial ("abcd") recua para c1 ("abc") via fallback
      await controller.syncAfterNativeUndo(path, "abcdef", "abcd");
      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "abc");

      // 2º Ctrl+Z para "abc" deve permanecer em c1 ("abc") e NÃO pular para "a"
      await controller.syncAfterNativeUndo(path, "abcd", "abc");
      state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "abc");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("sanitizes legacy settings and multiline author values", () => {
    const clean = sanitizeSettings({
      authorName: "Alice\n\rAdmin",
      authorEmail: "alice@example.com\n",
      notifyOnBifurcation: false,
      idleFlushMs: 2000,
    });
    assert.equal(clean.authorName, "Alice Admin");
    assert.equal(clean.authorEmail, "alice@example.com");
    assert.equal(clean.notifyOnBifurcation, false);
    assert.equal(clean.syncChain.enabled, false);
    assert.equal(clean.syncChain.rememberCredentials, false);
    assert.equal(clean.syncChain.savedCredentials, null);
    assert.equal(clean.syncChain.chainFingerprint, "");
    assert.equal("idleFlushMs" in clean, false);

    const validFp = "A".repeat(64);
    assert.equal(
      sanitizeSettings({ syncChain: { chainFingerprint: validFp } }).syncChain.chainFingerprint,
      validFp.toLowerCase()
    );
    assert.equal(
      sanitizeSettings({ syncChain: { chainFingerprint: "invalido" } }).syncChain.chainFingerprint,
      ""
    );
    const validSalt = "B".repeat(32);
    assert.equal(
      sanitizeSettings({ syncChain: { chainSaltHex: validSalt } }).syncChain.chainSaltHex,
      validSalt.toLowerCase()
    );
    assert.equal(
      sanitizeSettings({ syncChain: { chainSaltHex: "short" } }).syncChain.chainSaltHex,
      ""
    );
  });

  it("keeps device identity and secrets out of the shared data.json payload", () => {
    const settings = sanitizeSettings({
      syncChain: {
        deviceIpns: "k51device",
        deviceName: "PC",
        nodePrivateKeyBase64: "c2VjcmV0",
        rememberCredentials: true,
        savedCredentials: { ed25519SeedHex: "aa", mlDsaSeedHex: "bb" },
        topic: "canal",
        joinedAt: 123,
      },
    });
    const { shared, local } = splitDeviceLocalSettings(settings);
    for (const key of ["deviceIpns", "deviceName", "nodePrivateKeyBase64", "rememberCredentials", "savedCredentials"]) {
      assert.equal(key in shared.syncChain, false, key);
    }
    assert.equal(shared.syncChain.topic, "canal");
    assert.equal(shared.syncChain.joinedAt, 123);
    assert.equal(local.deviceIpns, "k51device");
    assert.equal(local.savedCredentials.ed25519SeedHex, "aa");
    const merged = sanitizeSettings({ ...shared, syncChain: { ...shared.syncChain, ...local } });
    assert.deepEqual(merged, settings);
  });

  it("translates real CM6 transactions into liveEdit, groupBoundary, undo, and redo hooks", () => {
    const events = [];
    const ext = createAuditEditorExtension({
      getActiveMarkdownPath: () => "Nota.md",
      isSuppressed: () => false,
      onLiveEdit: (p, c) => events.push(["live", p, c]),
      onGroupBoundary: (p, closed, next) => events.push(["boundary", p, closed, next]),
      onNativeUndo: (p, before, after) => events.push(["undo", p, before, after]),
      onNativeRedo: (p, after) => events.push(["redo", p, after]),
    });

    // Extrai o updateListener real de dentro do Extension[]
    const listenerFacet = ext[0];
    const notifyListener = (tr) => {
      listenerFacet.value({
        docChanged: tr.docChanged,
        startState: tr.startState,
        state: tr.state,
        transactions: [tr],
      });
    };

    let state = EditorState.create({ doc: "v1", extensions: [history()] });

    const tr1 = state.update({ changes: { from: 2, insert: " a" } });
    state = tr1.state;
    notifyListener(tr1);

    // Simula segunda digitação contínua dentro do mesmo grupo
    const tr2 = state.update({
      changes: { from: state.doc.length, insert: " b" },
      userEvent: "input.type",
    });
    state = tr2.state;
    notifyListener(tr2);

    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        notifyListener(tr);
      },
    });

    redo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        notifyListener(tr);
      },
    });

    assert.equal(events[0][0], "boundary");
    assert.equal(events[0][2], "v1");
    assert.equal(events[0][3], "v1 a");
    assert.ok(events.some((e) => e[0] === "undo" && e[3] === "v1"));
    assert.ok(events.some((e) => e[0] === "redo" && e[2] === "v1 a b"));
  });
});

describe("linear-timeline", () => {
  it("unifies bifurcated branches linearly with step-by-step Ctrl+Z hash repeats", () => {
    const mkCommit = (sha, parentSha, msg) => ({
      sha,
      parentSha,
      message: msg,
      timestamp: "2026-12-09 09:30:00",
      author: "Audit",
    });

    const branches = [
      { name: "Nota.md/1", pathKey: "Nota.md", sequence: 1, tipSha: "c3" },
      { name: "Nota.md/2", pathKey: "Nota.md", sequence: 2, tipSha: "c5" },
    ];
    const logs = new Map([
      ["Nota.md/1", [mkCommit("c3", "c2", "e3"), mkCommit("c2", "c1", "e2"), mkCommit("c1", null, "init")]],
      [
        "Nota.md/2",
        [
          mkCommit("c5", "c4", "e5"),
          mkCommit("c4", "c1", "e4"),
          mkCommit("c1", null, "init"),
        ],
      ],
    ]);

    // Passo a passo: c1 -> c2 -> c3 -> (Ctrl+Z c2) -> (Ctrl+Z c1) -> c4 -> c5
    const layout = buildLinearTimeline(branches, logs, "c5");
    assert.equal(layout.rowCount, 7);

    // Ordem bottom-up: row 0 é o mais recente (c5), row 6 é a raiz (c1)
    const chronological = [...layout.steps].reverse();
    assert.deepEqual(
      chronological.map((s) => [s.commit.sha, s.isUndoRepeat, s.diffBaseSha]),
      [
        ["c1", false, null],
        ["c2", false, "c1"],
        ["c3", false, "c2"],
        ["c2", true, "c3"],
        ["c1", true, "c2"],
        ["c4", false, "c1"],
        ["c5", false, "c4"],
      ]
    );
    assert.equal(chronological[6].isActive, true);
    assert.equal(layout.edges.filter((e) => e.isUndoEdge).length, 2);

    // Quando usuário deu Ctrl+Z até c4 sem editar ainda: adiciona retorno virtual para c4 no topo
    const afterUndoLayout = buildLinearTimeline(branches, logs, "c4");
    assert.equal(afterUndoLayout.rowCount, 8);
    const topStep = afterUndoLayout.steps[0];
    assert.equal(topStep.commit.sha, "c4");
    assert.equal(topStep.isUndoRepeat, true);
    assert.equal(topStep.diffBaseSha, "c5");
    assert.equal(topStep.isActive, true);
  });
});

describe("commit-message & presenter & message sealing", () => {
  it("formats and parses structured commit messages strictly with empty-body edit and unknown fallback", () => {
    const bareEdit = formatCommitMessage("edit");
    assert.equal(bareEdit, "edit");
    assert.deepEqual(parseCommitMessage(bareEdit), {
      group: "edit",
      detail: null,
      context: null,
      raw: "edit",
    });

    const barePres = presentCommit({
      sha: "abcdef1234567890",
      parentSha: null,
      message: bareEdit,
      timestamp: "2026-12-09 10:00:00",
      author: "Audit",
    });
    assert.equal(barePres.groupLabel, "edit");
    assert.equal(barePres.groupBadgeClass, "is-group-edit");
    assert.equal(barePres.displayText, null);

    const renameMsg = formatCommitMessage("rename", "note_renamed", "A.md -> B.md");
    assert.equal(renameMsg, "rename\n\nnote_renamed\nA.md -> B.md");
    assert.deepEqual(parseCommitMessage(renameMsg), {
      group: "rename",
      detail: "note_renamed",
      context: "A.md -> B.md",
      raw: renameMsg,
    });

    // Mensagens legadas ou `live` removido caem estritamente em `unknown`
    const legacy = parseCommitMessage("edit: live");
    assert.equal(legacy.group, "unknown");
    assert.equal(legacy.detail, "unknown");

    const removedLive = parseCommitMessage("edit\n\nlive");
    assert.equal(removedLive.group, "edit");
    assert.equal(removedLive.detail, "unknown");

    const pres = presentCommit({
      sha: "abcdef1234567890",
      parentSha: null,
      message: formatCommitMessage("edit", "switch_note"),
      timestamp: "2026-12-09 10:00:00",
      author: "Audit",
    });
    assert.equal(pres.groupLabel, "edit");
    assert.equal(pres.groupBadgeClass, "is-group-edit");
    assert.equal(pres.displayText, "Salvo ao trocar de nota");

    const undoPres = presentCommit(
      {
        sha: "abcdef1234567890",
        parentSha: null,
        message: formatCommitMessage("edit", "undo_group"),
        timestamp: "2026-12-09 10:00:00",
        author: "Audit",
      },
      { isUndoRepeat: true }
    );
    assert.equal(undoPres.displayText, "Retorno para abcdef1 — Bloco de edição finalizado");
  });

  it("seals open group commit message via --amend when closed without text changes", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-seal-msg-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
      const path = "Notas/SealMsg.md";
      await controller.ensureFileTracked(path, "v1");
      await controller.closeEditGroup(path, "v1", formatCommitMessage("edit", "group_closed"));

      controller.recordLiveEdit(path, "v2", formatCommitMessage("edit"));
      await controller.waitForIdle();

      let log = await engine.getLog("Notas/SealMsg.md/1");
      assert.equal(log[0].message, "edit");

      // Fecha o grupo ao trocar de nota sem alterar o texto: deve selar a mensagem via --amend
      await controller.closeEditGroup(path, undefined, formatCommitMessage("edit", "switch_note"));
      log = await engine.getLog("Notas/SealMsg.md/1");
      assert.equal(log.length, 2);
      assert.equal(log[0].message, formatCommitMessage("edit", "switch_note"));

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("v0.0.2 IPLD layer, single storage, CAR v1, Git CLI & multi-machine sync", () => {
  it("passes git fsck --full, keeps single storage without duplication, and produces deterministic ROOT_CID", async () => {
    const repoA = mkdtempSync(join(tmpdir(), "audit-ipld-a-"));
    const repoB = mkdtempSync(join(tmpdir(), "audit-ipld-b-"));
    try {
      const storageA = createNodeFsStorage(repoA);
      const engineA = new DiskGitEngine({ storage: storageA });
      await engineA.init();

      const c1 = await engineA.commitFile("Pasta/Nota.md", "linha 1\n", "init: Pasta/Nota.md\n\nnote_created");
      const c2 = await engineA.commitFile(
        "Pasta/Nota.md",
        "linha 1\nlinha 2\n",
        "edit\n\nundo_group",
        c1.commitSha
      );
      await engineA.setEditPointer("Pasta/Nota.md", c2.branchName, c2.commitSha);

      // 1. Git CLI real valida todos os objetos e refs gerados pelo DiskGitEngine
      const fsckOut = execFileSync("git", ["fsck", "--full", "--strict"], {
        cwd: repoA,
        encoding: "utf8",
      });
      assert.equal(fsckOut.trim(), "");

      const revCount = execFileSync("git", ["rev-list", "--all", "--count"], {
        cwd: repoA,
        encoding: "utf8",
      }).trim();
      assert.equal(revCount, "2");

      // 2. Armazenamento único: .git/ipld/blocks/ contém apenas 1 arquivo (o RepoRoot dag-cbor)
      const ipldBlocks = await storageA.list(".git/ipld/blocks");
      assert.equal(ipldBlocks.files.length, 1);

      // 3. Conversão 1-para-1 Git SHA <-> CID git-raw (0x78) e leitura direta via Blockstore
      const cid2 = gitCid.gitShaToCid(c2.commitSha);
      assert.equal(cid2.code, gitCid.GIT_RAW_CODEC);
      assert.equal(gitCid.cidToGitSha(cid2), c2.commitSha);

      const bridgeA = engineA.getIpldBridge();
      const rawCommitBytes = await bridgeA.getBlockstore().get(cid2);
      assert.ok(rawCommitBytes.byteLength > 0);
      assert.ok(gitCid.extractGitObjectLinks(rawCommitBytes).length >= 2);

      // 4. Round-trip CAR v1 completo para repoB vazio -> mesmo ROOT_CID determinístico
      const fullCar = await engineA.exportCar();
      const storageB = createNodeFsStorage(repoB);
      const engineB = new DiskGitEngine({ storage: storageB });
      await engineB.init();

      const importRes = await engineB.importCar(fullCar);
      const rootA = await engineA.getRootCidString();
      const rootB = await engineB.getRootCidString();
      assert.ok(rootA);
      assert.equal(importRes.rootCid.toString(), rootA);
      assert.equal(rootB, rootA);

      const restoredContent = await engineB.readFileAtCommit("Pasta/Nota.md", c2.commitSha);
      assert.equal(restoredContent, "linha 1\nlinha 2\n");

      const fsckB = execFileSync("git", ["fsck", "--full", "--strict"], {
        cwd: repoB,
        encoding: "utf8",
      });
      assert.equal(fsckB.trim(), "");

      // 5. Delta CAR incremental após novo commit em A (usando CIDs conhecidos por B)
      const knownByB = await engineB.getIpldBridge().collectReachableCids(CID.parse(rootB));
      const c3 = await engineA.commitFile(
        "Pasta/Nota.md",
        "linha 1\nlinha 2\nlinha 3\n",
        "edit\n\nundo_group",
        c2.commitSha
      );
      await engineA.setEditPointer("Pasta/Nota.md", c3.branchName, c3.commitSha);
      const deltaCar = await engineA.exportCar(knownByB);
      assert.ok(deltaCar.byteLength < fullCar.byteLength);

      const deltaRes = await engineB.importCar(deltaCar);
      assert.equal(deltaRes.mergedRefs.fastForwarded.includes("refs/heads/Pasta/Nota.md/1"), true);
      assert.equal(await engineB.readFileAtCommit("Pasta/Nota.md", c3.commitSha), "linha 1\nlinha 2\nlinha 3\n");

      const activeFilesB = await engineB.collectActiveVaultFiles();
      assert.equal(activeFilesB.length, 1);
      assert.equal(activeFilesB[0].vaultPath, "Pasta/Nota.md");
      assert.equal(activeFilesB[0].content, "linha 1\nlinha 2\nlinha 3\n");

      await engineA.dispose();
      await engineB.dispose();
    } finally {
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
    }
  });

  it("merges concurrent offline edits across two machines by creating a safe bifurcation", async () => {
    const repoA = mkdtempSync(join(tmpdir(), "audit-merge-a-"));
    const repoB = mkdtempSync(join(tmpdir(), "audit-merge-b-"));
    try {
      const engineA = new DiskGitEngine({ storage: createNodeFsStorage(repoA) });
      await engineA.init();
      const base = await engineA.commitFile("Sync.md", "base\n", "init: Sync.md\n\nnote_created");
      const baseCar = await engineA.exportCar();
      const baseRoot = await engineA.getRootCidString();
      const knownBase = await engineA.getIpldBridge().collectReachableCids(CID.parse(baseRoot));

      const engineB = new DiskGitEngine({ storage: createNodeFsStorage(repoB) });
      await engineB.init();
      await engineB.importCar(baseCar);

      // Edição offline concorrente nas duas máquinas a partir do mesmo commit pai
      const editA = await engineA.commitFile("Sync.md", "base\nedicao A\n", "edit\n\nundo_group", base.commitSha);
      const editB = await engineB.commitFile("Sync.md", "base\nedicao B\n", "edit\n\nundo_group", base.commitSha);

      const deltaB = await engineB.exportCar(knownBase);
      const mergeResult = await engineA.importCar(deltaB);

      assert.equal(mergeResult.mergedRefs.bifurcated.length, 1);
      assert.equal(mergeResult.mergedRefs.bifurcated[0].createdBranch, "Sync.md/2");

      const branches = await engineA.listBranches("Sync.md");
      assert.equal(branches.length, 2);
      assert.equal(await engineA.readFileAtCommit("Sync.md", editA.commitSha), "base\nedicao A\n");
      assert.equal(await engineA.readFileAtCommit("Sync.md", editB.commitSha), "base\nedicao B\n");

      const fsckOut = execFileSync("git", ["fsck", "--full", "--strict"], {
        cwd: repoA,
        encoding: "utf8",
      });
      assert.equal(fsckOut.trim(), "");

      await engineA.dispose();
      await engineB.dispose();
    } finally {
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
    }
  });
});

describe("v0.0.3 Hybrid PQC (Ed25519 + ML-DSA-65), <IPNS>/... namespace, IBlockTransform & SyncChainManager", () => {
  it("signs and verifies RepoRoot v2 with Ed25519 + ML-DSA-65 and rejects tampered/forged payloads", async () => {
    const authA = await HybridChainAuth.fromPassword("senha-secreta-123", "meu-vault");
    const authA2 = await HybridChainAuth.fromPassword("senha-secreta-123", "meu-vault");
    const attackerAuth = await HybridChainAuth.fromPassword("senha-errada", "meu-vault");

    const pubA = authA.getPublicKeys();
    const pubA2 = authA2.getPublicKeys();
    assert.deepEqual(pubA.ed25519PubKey, pubA2.ed25519PubKey);
    assert.deepEqual(pubA.mlDsaPubKey, pubA2.mlDsaPubKey);

    const encoded = await encodeRepoRoot(
      "refs/heads/k51abc/Nota.md/1",
      { "refs/heads/k51abc/Nota.md/1": "a".repeat(40) },
      {
        peers: [{ ipnsKey: "k51abc00000000000001", deviceName: "PC", addedAt: 1000 }],
        signer: authA,
      }
    );

    const valid = await verifyRepoRootBytes(encoded.bytes, authA2);
    assert.equal(valid.ok, true);
    assert.equal(valid.root?.version, 2);
    assert.equal(valid.root?.peers?.[0]?.deviceName, "PC");

    // Rejeita verificação por outra senha (ou injeção no GossipSub)
    const wrongKey = await verifyRepoRootBytes(encoded.bytes, attackerAuth);
    assert.equal(wrongKey.ok, false);

    // Rejeita bloco adulterado
    const tampered = new Uint8Array(encoded.bytes);
    tampered[tampered.length - 5] ^= 0xff;
    const tamperedRes = await verifyRepoRootBytes(tampered, authA2);
    assert.equal(tamperedRes.ok, false);
  });

  it("isolates branches under <IPNS>/..., prioritizes current device in graph/timeline, and supports IBlockTransform", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    assert.equal(branchNaming.isDeviceIpnsSegment(ipnsA), true);
    assert.notEqual(ipnsA, ipnsB);

    const xorTransform = {
      id: "test-xor",
      async encode(plain) {
        return plain.map((b) => b ^ 0x5a);
      },
      async decode(stored) {
        return stored.map((b) => b ^ 0x5a);
      },
    };

    const storage = createInMemoryStorage();
    const engineA = new DiskGitEngine({
      storage,
      deviceIpns: ipnsA,
      blockTransform: xorTransform,
    });
    await engineA.init();

    const cA = await engineA.commitFile("Nota.md", "versao PC", "init: Nota.md\n\nnote_created");
    assert.equal(cA.branchName, `${ipnsA}/Nota.md/1`);

    // Simula outra branch remota vinda do dispositivo B
    const engineB = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsB,
    });
    await engineB.init();
    const cB = await engineB.commitFile("Nota.md", "versao Celular", "init: Nota.md\n\nnote_created");
    await engineA.importCar(await engineB.exportCar());

    const branchesForB = await engineA.getRefStore().listBranches("Nota.md", ipnsB);
    assert.equal(branchesForB.length, 2);
    assert.equal(branchesForB[0].deviceIpns, ipnsB);
    assert.equal(branchesForB[1].deviceIpns, ipnsA);

    const logsMap = new Map([
      [cA.branchName, await engineA.getLog(cA.branchName)],
      [cB.branchName, await engineA.getLog(cB.branchName)],
    ]);
    const graph = buildCommitGraph(branchesForB, logsMap, ipnsB);
    const nodeB = graph.nodes.find((n) => n.branchName === cB.branchName);
    const nodeA = graph.nodes.find((n) => n.branchName === cA.branchName);
    assert.equal(nodeB?.lane, 0);
    assert.equal(nodeA?.lane, 1);

    const timeline = buildLinearTimeline(branchesForB, logsMap, cB.commitSha, ipnsB);
    assert.equal(timeline.steps.some((s) => s.branchName === cB.branchName), true);

    await engineA.dispose();
    await engineB.dispose();
  });

  it("syncs via SyncChainManager over mock GossipSub transport and blocks injected fake RepoRoots", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    // Rede mock compartilhada simulando GossipSub + Bitswap entre A e B
    const envelopeListeners = new Set();
    const peerSubListeners = new Set();
    const publishedEnvelopes = [];
    const networkEngines = [engineA, engineB];

    const createMockTransport = (ownEngine, peerIdStr) => {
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

    const rejectionsA = [];
    const rejectionsB = [];
    const syncAppliedB = [];

    const managerA = createGitSyncChainManager(engineA, createMockTransport(engineA, "12D3KooWPeerA"), {
      onSecurityRejection: (reason) => rejectionsA.push(reason),
    });
    const managerB = createGitSyncChainManager(engineB, createMockTransport(engineB, "12D3KooWPeerB"), {
      onSecurityRejection: (reason, cid) => rejectionsB.push({ reason, cid }),
      onSyncApplied: (evt) => syncAppliedB.push(evt),
    });

    await managerA.connect({ topic: "vault-teste", deviceIpns: ipnsA, deviceName: "PC" }, { password: "pw" });
    await managerB.connect({ topic: "vault-teste", deviceIpns: ipnsB, deviceName: "Celular" }, { password: "pw" });

    // Atacante injeta um RepoRoot com senha errada no tópico
    const attackerEngine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await attackerEngine.init();
    const attackerAuth = await HybridChainAuth.fromPassword("senha-atacante", "vault-teste");
    attackerEngine.getIpldBridge().setAuth(attackerAuth);
    await attackerEngine.commitFile("Maliciosa.md", "hacked", "init: Maliciosa.md\n\nnote_created");
    networkEngines.push(attackerEngine);
    const fakeCid = await attackerEngine.getRootCidString();

    const attackerSync = await managerB.syncFromRemoteCid(fakeCid, { senderIpns: "k51attacker0000000000", deviceName: "Fake" });
    assert.equal(attackerSync, null);
    assert.equal(rejectionsB.length, 1);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    // PC cria nota legítima e publica via GossipSub -> Celular valida, baixa delta e mescla
    const prevAppliedCount = syncAppliedB.length;
    await engineA.commitFile("NotaSync.md", "ola celular!", "init: NotaSync.md\n\nnote_created");
    await managerA.syncNow();
    for (let i = 0; i < 50 && syncAppliedB.length === prevAppliedCount; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(syncAppliedB.length > prevAppliedCount, true);
    const filesOnB = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesOnB.length, 1);
    assert.equal(filesOnB[0].vaultPath, "NotaSync.md");
    assert.equal(filesOnB[0].content, "ola celular!");
    assert.equal(managerB.getPeers().some((p) => p.deviceName === "PC"), true);

    // Convite minimalista carrega extramobs-sync://<sha256-hex> (+ @<canal> quando != obsidian-vault)
    const inviteCode = await managerA.getInviteCode();
    assert.equal(inviteCode.startsWith("extramobs-sync://"), true);
    assert.equal(inviteCode.includes("@vault-teste"), true);
    const parsedInvite = SyncChainManager.parseInviteCode(inviteCode);
    assert.equal(parsedInvite.version, 2);
    assert.equal(parsedInvite.topic, "vault-teste");
    assert.match(parsedInvite.chainFingerprint, /^[0-9a-f]{64}$/);
    const defaultTopicInvite = SyncChainManager.parseInviteCode(
      `extramobs-sync://${parsedInvite.chainFingerprint}`
    );
    assert.equal(defaultTopicInvite.topic, "obsidian-vault");

    // Senha errada é rejeitada imediatamente pelo fingerprint antes de conectar
    await assert.rejects(
      () =>
        managerB.connect(
          { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
          { password: "senha-errada", expectedChainFingerprint: parsedInvite.chainFingerprint }
        ),
      /Senha incorreta/
    );

    // Defesa em profundidade: mesmo sem expectedChainFingerprint, desbloquear cadeia já assinada
    // com senha errada deve falhar e preservar o ROOT_CID local intacto
    const rootBeforeWrongUnlock = await engineB.getRootCidString();
    await managerB.disconnect();
    await assert.rejects(
      () =>
        managerB.connect(
          { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
          { password: "outra-senha-errada" }
        ),
      /Senha incorreta/
    );
    assert.equal(await engineB.getRootCidString(), rootBeforeWrongUnlock);
    await managerB.connect(
      { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
      { password: "pw" }
    );

    // SYNC_REQUEST assinado faz PC publicar o último CID para o novo dispositivo
    await engineA.commitFile("NotaSyncRequest.md", "via sync_request", "init: NotaSyncRequest.md\n\nnote_created");
    await managerB.requestRootSync();
    for (let i = 0; i < 50; i++) {
      const files = await engineB.collectActiveVaultFiles(ipnsB);
      if (files.some((f) => f.vaultPath === "NotaSyncRequest.md")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    let filesAfterReq = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesAfterReq.some((f) => f.vaultPath === "NotaSyncRequest.md"), true);

    // Envelope PubSub com fingerprint/assinatura adulterados é rejeitado
    const prevRejectionsA = rejectionsA.length;
    for (const cb of envelopeListeners) {
      cb({
        v: 1,
        chainFingerprint: "fingerprint_adulterado_0000000000000000000000",
        timestamp: Date.now(),
        nonce: "deadbeef",
        ivB64: "AAAAAAAAAAAAAAAA",
        ciphertextB64: "AAAA",
        signature: {
          alg: "ed25519+ml-dsa-65",
          ed25519PubKeyB64: "",
          mlDsaPubKeyB64: "",
          ed25519SigB64: "",
          mlDsaSigB64: "",
        },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rejectionsA.length > prevRejectionsA, true);

    // Re-anúncio automático quando um novo peer assina o canal GossipSub
    await engineA.commitFile("NotaAutoReannounce.md", "auto reannounce", "init: NotaAutoReannounce.md\n\nnote_created");
    for (const subCb of peerSubListeners) {
      subCb("12D3KooWPeerB");
    }
    for (let i = 0; i < 50; i++) {
      const files = await engineB.collectActiveVaultFiles(ipnsB);
      if (files.some((f) => f.vaultPath === "NotaAutoReannounce.md")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const filesAfterSub = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesAfterSub.some((f) => f.vaultPath === "NotaAutoReannounce.md"), true);

    // Convergência bidirecional: Celular cria nota offline -> PC publica -> Celular mescla e re-publica -> PC recebe nota e lista Celular
    await engineB.commitFile("NotaDoCelular.md", "criada no celular", "init: NotaDoCelular.md\n\nnote_created");
    await engineA.commitFile("NotaTriggerPC.md", "gatilho pc", "init: NotaTriggerPC.md\n\nnote_created");
    await managerA.syncNow();
    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      if (filesA.some((f) => f.vaultPath === "NotaDoCelular.md") && managerA.getPeers().some((p) => p.deviceName === "Celular")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const filesOnA = await engineA.collectActiveVaultFiles(ipnsA);
    assert.equal(filesOnA.some((f) => f.vaultPath === "NotaDoCelular.md" && f.content === "criada no celular"), true);
    assert.equal(managerA.getPeers().some((p) => p.deviceName === "Celular"), true);

    // Salt aleatório de 128 bits + convite cifrado v3 (sem expor salt nem sha256 em claro)
    const salt1 = generateChainSaltHex();
    const salt2 = generateChainSaltHex();
    assert.notEqual(salt1, salt2);
    const saltedAuth1 = await HybridChainAuth.fromPassword("mesma-senha", "obsidian-vault", salt1);
    const saltedAuth2 = await HybridChainAuth.fromPassword("mesma-senha", "obsidian-vault", salt2);
    const fpSalted1 = await saltedAuth1.getPublicKeyFingerprint();
    const fpSalted2 = await saltedAuth2.getPublicKeyFingerprint();
    assert.notEqual(fpSalted1, fpSalted2);

    const encEngine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await encEngine.init();
    const encManager = createGitSyncChainManager(encEngine, createMockTransport(encEngine, "12D3KooWEnc"));
    await encManager.connect(
      { topic: "obsidian-vault", deviceIpns: encEngine.getDeviceIpns(), deviceName: "EncPC", chainSaltHex: salt1 },
      { password: "mesma-senha" }
    );
    const v3InviteStr = await encManager.getInviteCode();
    assert.equal(v3InviteStr.includes(salt1), false);
    assert.equal(v3InviteStr.includes(fpSalted1), false);
    const v3Parsed = SyncChainManager.parseInviteCode(v3InviteStr);
    assert.equal(v3Parsed.version, 3);
    await assert.rejects(
      () => SyncChainManager.decryptInvite(v3Parsed, "senha-errada"),
      /Senha incorreta/
    );
    const decryptedV3 = await SyncChainManager.decryptInvite(v3Parsed, "mesma-senha");
    assert.equal(decryptedV3.chainSaltHex, salt1);
    assert.equal(decryptedV3.chainFingerprint, fpSalted1);
    await encManager.disconnect();
    await encEngine.dispose();

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
    await attackerEngine.dispose();
  });

  it("detects hostname on Desktop and device model on Mobile as default deviceName", async () => {
    const desktopName = await detectDefaultDeviceName({
      requireFn: () => ({ hostname: () => "DESKTOP-GABRIEL" }),
      navigatorObj: {},
    });
    assert.equal(desktopName, "DESKTOP-GABRIEL");

    const androidUaHints = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgentData: {
          getHighEntropyValues: async () => ({ model: "SM-S928B" }),
        },
        userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36",
      },
    });
    assert.equal(androidUaHints, "SM-S928B");

    const androidUaFallback = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 8 Pro Build/TP1A) AppleWebKit/537.36",
      },
    });
    assert.equal(androidUaFallback, "Pixel 8 Pro");

    const iphoneName = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      },
    });
    assert.equal(iphoneName, "iPhone");

    const fallback = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: { userAgent: "" },
    });
    assert.equal(fallback, "Obsidian");
  });

  it("preserves untracked pre-existing local notes on merge by committing local content as conflict", async () => {
    const ipnsLocal = generateLocalDeviceIpns();
    const ipnsRemote = generateLocalDeviceIpns();

    const engineRemote = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsRemote,
    });
    await engineRemote.init();
    await engineRemote.commitFile("Bem-vindo.md", "versão remota", "init: Bem-vindo.md\n\nnote_created");
    await engineRemote.commitFile("NovaRemota.md", "só no remoto", "init: NovaRemota.md\n\nnote_created");
    const remoteCar = await engineRemote.exportCar();

    const engineLocal = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsLocal,
    });
    await engineLocal.init();
    await engineLocal.importCar(remoteCar);

    // Simula vault local que já tinha Bem-vindo.md antes de entrar na cadeia
    const vaultFiles = new Map([["Bem-vindo.md", "local pré-existente"]]);
    const mockApp = {
      vault: {
        adapter: {
          exists: async (p) => vaultFiles.has(p),
        },
        getAbstractFileByPath: (p) => (vaultFiles.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultFiles.get(file.path),
        modify: async (file, content) => {
          vaultFiles.set(file.path, content);
        },
        create: async (p, content) => {
          vaultFiles.set(p, content);
          return new MockTFile(p);
        },
        createFolder: async () => {},
      },
    };

    const controller = new AuditController(engineLocal, { cursors: {} }, async () => {}, 0);
    const materializer = new VaultNoteMaterializer(mockApp, engineLocal, controller);
    const res = await materializer.materializeActiveFiles(ipnsLocal);

    assert.equal(vaultFiles.get("NovaRemota.md"), "só no remoto");
    assert.equal(vaultFiles.get("Bem-vindo.md"), "local pré-existente");
    assert.deepEqual(res.conflicts, ["Bem-vindo.md"]);
    assert.equal(res.createdCount, 1);
    assert.equal(res.updatedCount, 0);

    const branches = await engineLocal.listBranches("Bem-vindo.md");
    assert.equal(branches.length, 2);
    assert.equal(branches[0].deviceIpns, ipnsLocal);
    assert.equal(branches[1].deviceIpns, ipnsRemote);
    assert.equal(await engineLocal.readFileAtCommit("Bem-vindo.md", branches[0].tipSha), "local pré-existente");
    assert.equal(await engineLocal.readFileAtCommit("Bem-vindo.md", branches[1].tipSha), "versão remota");

    await engineRemote.dispose();
    await engineLocal.dispose();
  });

  it("starts and stops HeliaP2pTransport cleanly and publishes gossipsub announcements without Not started", async () => {
    const engine = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: generateLocalDeviceIpns(),
    });
    await engine.init();
    const transport = new HeliaP2pTransport(engine.getIpldBridge().getBlockstore());

    try {
      const nodeKey = await generateNodePrivateKeyBase64();
      const wireCipher = (await HybridChainAuth.fromPassword("start-pwd", "obsidian-vault", generateChainSaltHex())).createWireCipher();
      await assert.rejects(
        transport.start({ topic: "obsidian-vault", nodePrivateKeyBase64: nodeKey, disableDiscovery: true }),
        /wireCipher/
      );
      await transport.start({
        topic: "obsidian-vault",
        nodePrivateKeyBase64: nodeKey,
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getStatus(), "connected");
      const firstPeerId = transport.getPeerId();
      assert.ok(firstPeerId);

      await transport.stop();
      await transport.start({
        topic: "obsidian-vault",
        nodePrivateKeyBase64: nodeKey,
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getPeerId(), firstPeerId);

      await transport.publishEnvelope({
        v: 1,
        chainFingerprint: "0".repeat(64),
        timestamp: Date.now(),
        nonce: "test-nonce",
        ivB64: "AAAAAAAAAAAAAAAA",
        ciphertextB64: "AAAA",
        signature: {
          alg: "ed25519+ml-dsa-65",
          ed25519PubKeyB64: "",
          mlDsaPubKeyB64: "",
          ed25519SigB64: "",
          mlDsaSigB64: "",
        },
      });
    } finally {
      await transport.stop();
      assert.equal(transport.getStatus(), "disconnected");
      await engine.dispose();
    }
  });
});

describe("Encrypted PubSub Protocol (root_request, zero-loop convergence, file_request)", () => {
  const createSharedMockNetwork = () => {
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

  it("seals and opens envelopes while rejecting wrong key, tampered ciphertext, expired timestamp and replay nonce", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const rejectionsB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWA"));
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWB"), {
      onSecurityRejection: (reason) => rejectionsB.push(reason),
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "sec-test", deviceIpns: ipnsA, deviceName: "A", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "sec-test", deviceIpns: ipnsB, deviceName: "B", chainSaltHex: salt }, { password: "pw" });

    const validEnv = await managerA.sealEnvelope({
      type: "root_announce",
      rootCid: await engineA.getRootCidString(),
      senderIpns: ipnsA,
      deviceName: "A",
    });

    // 1. Abertura válida
    const opened = await managerB.openEnvelope(validEnv);
    assert.equal(opened?.type, "root_announce");
    assert.equal(opened?.senderIpns, ipnsA);

    // 2. Replay do mesmo nonce é rejeitado
    const replay = await managerB.openEnvelope(validEnv);
    assert.equal(replay, null);
    assert.ok(rejectionsB.some((r) => r.includes("replay")));

    // 3. Timestamp adulterado sem re-assinar é rejeitado pela assinatura híbrida (mas sem janela rígida de 5 min)
    const tamperedTsEnv = await managerA.sealEnvelope({
      type: "root_announce",
      rootCid: await engineA.getRootCidString(),
      senderIpns: ipnsA,
      deviceName: "A",
    });
    tamperedTsEnv.timestamp = Date.now() - 10 * 60 * 1000;
    assert.equal(await managerB.openEnvelope(tamperedTsEnv), null);

    // 4. Ciphertext adulterado falha na assinatura/decifragem
    const tampered = await managerA.sealEnvelope({
      type: "root_announce",
      rootCid: await engineA.getRootCidString(),
      senderIpns: ipnsA,
      deviceName: "A",
    });
    tampered.ciphertextB64 = "AAAA" + tampered.ciphertextB64.slice(4);
    assert.equal(await managerB.openEnvelope(tampered), null);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("handles root_request empty/ok responses, converges bidirectionally without loop, and syncs per-file with branchCid & renameHistory", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const rootResponsesA = [];
    const fileSyncsA = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWA2"), {
      onRootResponse: (evt) => rootResponsesA.push(evt),
      onFileSyncApplied: (evt) => fileSyncsA.push(evt),
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWB2"));

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "proto-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "proto-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. Nó B vazio responde root_request com status: "empty"
    await managerA.requestRootSync();
    for (let i = 0; i < 30 && rootResponsesA.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(rootResponsesA.some((r) => r.status === "empty" && r.rootCid === null), true);

    // 2. Convergência bidirecional sem loop: A e B têm notas distintas offline
    await engineA.commitFile("DoPC.md", "texto pc", "init\n\nnote_created\nDoPC.md");
    await engineB.commitFile("DoCelular.md", "texto celular", "init\n\nnote_created\nDoCelular.md");
    const countBefore = net.publishedEnvelopes.length;
    await managerA.publishCurrentRoot();

    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      const filesB = await engineB.collectActiveVaultFiles(ipnsB);
      if (filesA.length === 2 && filesB.length === 2) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal((await engineA.collectActiveVaultFiles(ipnsA)).length, 2);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 2);

    // Aguardar estabilização das publicações em voo e confirmar que não há ping-pong infinito
    // e que ambos os dispositivos convergiram exatamente para o mesmo ROOT_CID
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());
    const settledCount = net.publishedEnvelopes.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(net.publishedEnvelopes.length, settledCount);
    assert.ok(settledCount - countBefore <= 6);

    // 3. file_request com branchCid igual -> receptor ignora e NÃO responde nada
    const ctxEqual = await engineA.getFileSyncContext("DoCelular.md");
    assert.ok(ctxEqual.branchCid);
    const beforeEqualReq = net.publishedEnvelopes.length;
    await managerA.requestFileSync("DoCelular.md");
    await new Promise((r) => setTimeout(r, 40));
    // Apenas o próprio envelope do file_request foi publicado (zero file_response)
    assert.equal(net.publishedEnvelopes.length, beforeEqualReq + 1);

    // 4. B edita e renomeia/move a nota; A pede pelo caminho antigo -> B encontra via renameHistory e A sincroniza
    await engineB.commitFile("DoCelular.md", "v2 celular", "edit\n\ngroup_closed");
    await engineB.renameFile("DoCelular.md", "Pasta/Movida.md", "v2 celular movida");
    await managerA.requestFileSync("DoCelular.md");

    for (let i = 0; i < 50 && fileSyncsA.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(fileSyncsA.length, 1);
    assert.equal(fileSyncsA[0].filePath, "Pasta/Movida.md");
    const filesAAfterMove = await engineA.collectActiveVaultFiles(ipnsA);
    assert.equal(
      filesAAfterMove.some((f) => f.vaultPath === "Pasta/Movida.md" && f.content === "v2 celular movida"),
      true
    );

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("tracks peer lastActiveAt, propagates ghost peer removal to all devices, and allows rejoining when reactivated", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const ipnsGhost = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    let peersChangedCountB = 0;
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWPA"));
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWPB"), {
      onPeersChanged: () => {
        peersChangedCountB++;
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "ghost-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "ghost-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // Registra atividade do dispositivo B e de um IPNS fantasma na cadeia
    const ghostTs = Date.now() - 120_000;
    engineA.getIpldBridge().registerPeer({
      ipnsKey: ipnsGhost,
      deviceName: "Celular Antigo",
      addedAt: ghostTs,
      lastActiveAt: ghostTs,
    });
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !managerB.getPeers().some((p) => p.ipnsKey === ipnsGhost); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const ghostOnB = managerB.getPeers().find((p) => p.ipnsKey === ipnsGhost);
    assert.ok(ghostOnB);
    assert.equal(ghostOnB.lastActiveAt, ghostTs);

    // Remover o IPNS fantasma em A propaga para B via peer_removed / RepoRoot
    await managerA.removePeer(ipnsGhost);
    for (let i = 0; i < 40 && managerB.getPeers().some((p) => p.ipnsKey === ipnsGhost); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(managerA.getPeers().some((p) => p.ipnsKey === ipnsGhost), false);
    assert.equal(managerB.getPeers().some((p) => p.ipnsKey === ipnsGhost), false);
    assert.ok(peersChangedCountB > 0);

    // Se o dispositivo antigo for reativado com timestamp mais recente que removedAt, volta para a lista
    const rejoinTs = Date.now() + 1_000;
    engineB.getIpldBridge().touchPeerActivity(ipnsGhost, "Celular Antigo", rejoinTs);
    assert.equal(managerB.getPeers().some((p) => p.ipnsKey === ipnsGhost), true);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("auto-rebases conflict-free remote edits onto local branch and preserves real offline conflicts", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkApp = (store) => ({
      vault: {
        adapter: { exists: async (p) => store.has(p) },
        getAbstractFileByPath: (p) => (store.has(p) ? new MockTFile(p) : null),
        read: async (file) => store.get(file.path),
        modify: async (file, content) => {
          store.set(file.path, content);
        },
        create: async (p, content) => {
          store.set(p, content);
          return new MockTFile(p);
        },
        createFolder: async () => {},
      },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkApp(vaultB), engineB, controllerB);

    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWRA"));
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWRB"));

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria Nota.md (v1) e sincroniza para B
    vaultA.set("Nota.md", "v1");
    await controllerA.ensureFileTracked("Nota.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && (await engineB.collectActiveVaultFiles(ipnsB)).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await matB.materializeActiveFiles(ipnsB);
    assert.equal(vaultB.get("Nota.md"), "v1");

    // 2. B edita Nota.md (v2) sobre v1 (sem conflito) e publica -> A faz rebase automático da sua branch local e atualiza cursor + arquivo
    await controllerB.commitSnapshot("Nota.md", "v2", "edit\n\ngroup_closed");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 50; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      if (filesA.some((f) => f.content === "v2")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const resMatA = await matA.materializeActiveFiles(ipnsA);
    assert.equal(resMatA.conflicts.length, 0);
    assert.equal(resMatA.updatedCount, 1);
    assert.equal(vaultA.get("Nota.md"), "v2");
    assert.deepEqual(resMatA.updatedFiles, [{ vaultPath: "Nota.md", content: "v2" }]);

    const stateA = await controllerA.getFileAuditState("Nota.md");
    const stateB = await controllerB.getFileAuditState("Nota.md");
    assert.equal(stateA.activeCommitSha, stateB.activeCommitSha);

    // 3. Edição concorrente divergente: cria commit de merge de 2 pais mantendo a edição mais recente (v3-celular)
    await managerA.disconnect();
    await managerB.disconnect();
    await controllerA.commitSnapshot("Nota.md", "v3-pc", "edit\n\ngroup_closed");
    await new Promise((r) => setTimeout(r, 1100));
    await controllerB.commitSnapshot("Nota.md", "v3-celular", "edit\n\ngroup_closed");
    vaultA.set("Nota.md", "v3-pc");
    vaultB.set("Nota.md", "v3-celular");

    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      const filesB = await engineB.collectActiveVaultFiles(ipnsB);
      if (filesA[0]?.content === "v3-celular" && filesA[0]?.commitSha === filesB[0]?.commitSha) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await matA.materializeActiveFiles(ipnsA);
    await matB.materializeActiveFiles(ipnsB);
    assert.equal(vaultA.get("Nota.md"), "v3-celular");
    assert.equal(vaultB.get("Nota.md"), "v3-celular");

    const mergedStateA = await controllerA.getFileAuditState("Nota.md");
    const mergedStateB = await controllerB.getFileAuditState("Nota.md");
    assert.equal(mergedStateA.activeCommitSha, mergedStateB.activeCommitSha);
    const mergeParents = await engineA.getObjectStore().getCommitParents(mergedStateA.activeCommitSha);
    assert.equal(mergeParents.length, 2);

    // Grafo de commits deve ligar ambos os pais ao commit de merge
    const branchesAfterMerge = await engineA.listBranches("Nota.md");
    const logsMap = new Map();
    for (const br of branchesAfterMerge) {
      logsMap.set(br.name, await engineA.getLog(br.name));
    }
    const graph = buildCommitGraph(branchesAfterMerge, logsMap, ipnsA);
    const mergeEdges = graph.edges.filter((e) => {
      const targetNode = graph.nodes.find((n) => n.row === e.toRow && n.lane === e.toLane);
      return targetNode?.commit.sha === mergedStateA.activeCommitSha;
    });
    assert.equal(mergeEdges.length, 2);

    // 4. Mesmo quando o conteúdo editado offline é idêntico, cria commit de merge unindo as duas bifurcações
    await managerA.disconnect();
    await managerB.disconnect();
    await controllerA.commitSnapshot("Nota.md", "v4-igual", "edit\n\ngroup_closed");
    await new Promise((r) => setTimeout(r, 1100));
    await controllerB.commitSnapshot("Nota.md", "v4-igual", "edit\n\ngroup_closed");
    const preIdenticalShaA = (await controllerA.getFileAuditState("Nota.md")).activeCommitSha;
    const preIdenticalShaB = (await controllerB.getFileAuditState("Nota.md")).activeCommitSha;
    assert.notEqual(preIdenticalShaA, preIdenticalShaB);

    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      const filesB = await engineB.collectActiveVaultFiles(ipnsB);
      const parentsA = filesA[0] ? await engineA.getObjectStore().getCommitParents(filesA[0].commitSha) : [];
      if (parentsA.length === 2 && filesA[0]?.commitSha === filesB[0]?.commitSha && filesA[0]?.commitSha !== preIdenticalShaA && filesA[0]?.commitSha !== preIdenticalShaB) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const identicalFinalA = (await engineA.collectActiveVaultFiles(ipnsA))[0];
    const identicalFinalB = (await engineB.collectActiveVaultFiles(ipnsB))[0];
    assert.equal(identicalFinalA.commitSha, identicalFinalB.commitSha);
    assert.equal((await engineA.getObjectStore().getCommitParents(identicalFinalA.commitSha)).length, 2);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("supports custom IBranchReconcileStrategy injection and parseRenameTransition helper", async () => {
    assert.deepEqual(
      parseCommitMessage(formatCommitMessage("rename", "note_renamed", "A.md -> Pasta/B.md")).context,
      "A.md -> Pasta/B.md"
    );

    let customCalled = 0;
    const customReconciler = {
      async reconcile() {
        customCalled++;
        return [];
      },
    };

    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsA,
      reconciler: customReconciler,
    });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    await engineB.commitFile("Ext.md", "v1", "init\n\nnote_created\nExt.md");
    const carBytes = await engineB.exportCar();
    await engineA.importCar(carBytes);
    assert.equal(customCalled, 1);

    await engineA.dispose();
    await engineB.dispose();
  });

  it("propagates file deletion across the chain and triggers onSelfRemoved when own IPNS is removed", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultB = new Map();
    const mkAppB = () => ({
      vault: {
        adapter: { exists: async (p) => vaultB.has(p) },
        getAbstractFileByPath: (p) => (vaultB.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultB.get(file.path),
        modify: async (file, content) => vaultB.set(file.path, content),
        create: async (p, content) => {
          vaultB.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultB.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultB.delete(file.path) },
    });

    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matB = new VaultNoteMaterializer(mkAppB(), engineB, controllerB);

    let selfRemovedEvent = null;
    let peerRemovedAckOnA = null;
    let deletedPathsSeenOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWDA"), {
      onPeerRemovedAck: (evt) => {
        peerRemovedAckOnA = evt;
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWDB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsSeenOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
      onSelfRemoved: (evt) => {
        selfRemovedEvent = evt;
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "del-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "del-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria Apagar.md e sincroniza para B
    await engineA.commitFile("Apagar.md", "conteudo temporario", "init\n\nnote_created\nApagar.md");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Apagar.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Apagar.md"), "conteudo temporario");

    // 2. A apaga Apagar.md e publica -> B arquiva a branch ativa e apaga o .md do vault
    await new Promise((r) => setTimeout(r, 1100));
    await engineA.deleteFile("Apagar.md");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && vaultB.has("Apagar.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsSeenOnB, ["Apagar.md"]);
    assert.equal(vaultB.has("Apagar.md"), false);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    // 3. A remove o IPNS de B -> B recebe peer_removed, envia peer_removed_ack e dispara onSelfRemoved
    await managerA.removePeer(ipnsB);
    for (let i = 0; i < 40 && (!selfRemovedEvent || !peerRemovedAckOnA); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(selfRemovedEvent);
    assert.equal(selfRemovedEvent.removedByIpns, ipnsA);
    assert.equal(selfRemovedEvent.removedByDeviceName, "PC");
    assert.ok(peerRemovedAckOnA);
    assert.equal(peerRemovedAckOnA.targetIpns, ipnsB);
    assert.equal(peerRemovedAckOnA.senderIpns, ipnsB);

    // 3b. Se B reentrar depois e receber um peer_removed antigo (removedAt < connectedAt), ignora
    selfRemovedEvent = null;
    const staleRemoval = await managerA.sealEnvelope({
      type: "peer_removed",
      targetIpns: ipnsB,
      removedAt: Date.now() - 60_000,
      senderIpns: ipnsA,
      deviceName: "PC",
    });
    await net.createTransport(engineA, "12D3KooWDA").publishEnvelope(staleRemoval);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(selfRemovedEvent, null);

    // 4. Mesmo após múltiplos commits, blocos RepoRoot recentes permanecem no blockstore para peers em trânsito
    const prevCid = await engineA.getRootCidString();
    await engineA.commitFile("Extra.md", "conteudo", "init\n\nnote_created\nExtra.md");
    const nextCid = await engineA.getRootCidString();
    assert.notEqual(prevCid, nextCid);
    const { CID } = await import("multiformats/cid");
    assert.equal(await engineA.getIpldBridge().getBlockstore().has(CID.parse(prevCid)), true);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("propaga exclusao pelo peer recebedor (sem edicao local) e quando ambos editaram", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0deletebidir0000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0deletebidir0000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedPathsOnA = [];
    let deletedPathsOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWDA2"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsOnA = evt.importResult.deletedPaths;
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWDB2"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "del-bidir", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "del-bidir", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // Cenário 1: A cria Recebida.md, sincroniza para B; B NÃO edita e apaga Recebida.md no mesmo segundo Unix
    await engineA.commitFile("Recebida.md", "criada em A", "init\n\nnote_created\nRecebida.md");
    vaultA.set("Recebida.md", "criada em A");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && !vaultB.has("Recebida.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Recebida.md"), "criada em A");

    const delResB = await engineB.deleteFile("Recebida.md");
    assert.ok(delResB, "Peer recebedor sem branch local deve conseguir criar commit de exclusão");
    vaultB.delete("Recebida.md");
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    await managerB.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultA.has("Recebida.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsOnA, ["Recebida.md"]);
    assert.equal(vaultA.has("Recebida.md"), false);
    assert.equal((await engineA.collectActiveVaultFiles(ipnsA)).length, 0);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    // Cenário 2: Ambos A e B editam Conjunta.md -> A apaga -> não ressuscita em A e apaga em B
    await engineA.commitFile("Conjunta.md", "versao A", "init\n\nnote_created\nConjunta.md");
    vaultA.set("Conjunta.md", "versao A");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && !vaultB.has("Conjunta.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await engineB.commitFile("Conjunta.md", "versao B", "edit\n\nuser_edit\nConjunta.md");
    vaultB.set("Conjunta.md", "versao B");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultA.get("Conjunta.md") !== "versao B"; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const delResA = await engineA.deleteFile("Conjunta.md");
    assert.ok(delResA);
    vaultA.delete("Conjunta.md");
    assert.equal(
      (await engineA.collectActiveVaultFiles(ipnsA)).length,
      0,
      "Excluir nota editada por ambos deve limpar refs de outros peers para não ressuscitar localmente"
    );

    await managerA.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultB.has("Conjunta.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsOnB, ["Conjunta.md"]);
    assert.equal(vaultB.has("Conjunta.md"), false);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("armazena logs locais da cadeia de sincronização em chunks paginados e registra operações", async () => {
    const baseStorage = createInMemoryStorage();
    const readFiles = [];
    const spyStorage = {
      exists: (p) => baseStorage.exists(p),
      mkdir: (p) => baseStorage.mkdir(p),
      readBinary: async (p) => {
        readFiles.push(p);
        return baseStorage.readBinary(p);
      },
      writeBinary: (p, data) => baseStorage.writeBinary(p, data),
      remove: (p) => baseStorage.remove(p),
      list: (d) => baseStorage.list(d),
    };

    const logStore = new SyncLogStore({
      storage: spyStorage,
      retentionDays: 7,
      chunkSize: 2,
    });

    const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
    // Log antigo (9 dias atrás) deve ser expurgado
    logStore.log({
      timestampMs: nowMs - 9 * 86_400_000,
      level: "info",
      direction: "local",
      operation: "old_op",
      summary: "Antigo",
    });
    // 5 logs recentes em dias diferentes (chunkSize=2 cria múltiplos chunks)
    for (let i = 1; i <= 5; i++) {
      logStore.log({
        timestampMs: nowMs - (6 - i) * 3_600_000,
        level: i === 4 ? "warn" : "info",
        direction: i % 2 === 0 ? "in" : "out",
        operation: `op_${i}`,
        summary: `Operação ${i}`,
      });
    }
    await logStore.flush();
    await logStore.pruneExpired(nowMs);

    const listedAfterPrune = await baseStorage.list("");
    assert.equal(
      listedAfterPrune.files.some((f) => f.includes("2026-12-05")),
      false,
      "Chunk com mais de 7 dias deve ser removido"
    );

    // Página 1 (pageSize=2) deve ler apenas o chunk mais recente (sem carregar chunks anteriores)
    readFiles.length = 0;
    const p1 = await logStore.loadPage(1, 2, nowMs);
    assert.equal(p1.page, 1);
    assert.equal(p1.hasPrevPage, false);
    assert.equal(p1.hasNextPage, true);
    assert.deepEqual(
      p1.items.map((x) => x.operation),
      ["op_5", "op_4"]
    );
    assert.equal(readFiles.length, 2, "Deve ler apenas os 2 chunks finais para montar p1 e saber hasNextPage");

    const p2 = await logStore.loadPage(2, 2, nowMs);
    assert.equal(p2.hasPrevPage, true);
    assert.equal(p2.hasNextPage, true);
    assert.deepEqual(
      p2.items.map((x) => x.operation),
      ["op_3", "op_2"]
    );

    const p3 = await logStore.loadPage(3, 2, nowMs);
    assert.equal(p3.hasPrevPage, true);
    assert.equal(p3.hasNextPage, false);
    assert.deepEqual(
      p3.items.map((x) => x.operation),
      ["op_1"]
    );

    // Integração real com SyncChainManager: connect, root_announce, sync_applied, peer_removed, disconnect
    const ipnsA = "k51qzi5uqu5dh6b0synclog00000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0synclog00000000000000000000000000000000000002";
    const net = createSharedMockNetwork();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const chainLogA = new SyncLogStore({ storage: createInMemoryStorage(), chunkSize: 10 });
    const managerA = createGitSyncChainManager(
      engineA,
      net.createTransport(engineA, "12D3KooWDALog"),
      {},
      { logger: chainLogA }
    );
    const managerB = createGitSyncChainManager(
      engineB,
      net.createTransport(engineB, "12D3KooWDBLog")
    );

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "log-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "log-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    await engineB.commitFile("LogNote.md", "ola", "init\n\nnote_created\nLogNote.md");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 40 && (await engineA.collectActiveVaultFiles(ipnsA)).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await managerA.removePeer(ipnsB);
    await managerA.disconnect();
    await managerB.disconnect();
    await chainLogA.flush();

    const pageA = await chainLogA.loadPage(1, 50);
    const ops = pageA.items.map((e) => e.operation);
    assert.ok(ops.includes("connect"));
    assert.ok(ops.includes("root_announce"));
    assert.ok(ops.includes("sync_applied"));
    assert.ok(ops.includes("peer_removed"));
    assert.ok(ops.includes("disconnect"));

    await engineA.dispose();
    await engineB.dispose();
  });

  it("evita loop infinito de bifurcação após amend divergente e aplica cooldown em CIDs mortos de DHT/IPNS", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0noloop000000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0noloop000000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    // Simula refs divergentes no mesmo <IPNS_A>/Loop.md/1 (ex: após --amend local depois de um sync)
    const objA = engineA.getObjectStore();
    const objB = engineB.getObjectStore();
    const rootCommit = await engineA.commitFile("Loop.md", "base", "init\n\nnote_created\nLoop.md");
    const carInit = await engineA.exportCar();
    await engineB.importCar(carInit);

    const blobA2 = await objA.writeBlob("edicao A");
    const treeA2 = await objA.writeTreeForSingleFile("Loop.md", blobA2);
    const shaA2 = await objA.writeCommit({
      treeSha: treeA2,
      parentShas: [],
      authorName: "A",
      authorEmail: "a@local",
      message: "edit\n\ngroup_closed",
      timestampSec: 1_760_000_010,
    });
    await engineA.getRefStore().createBranchAt(rootCommit.branchName, shaA2);

    const blobB2 = await objB.writeBlob("edicao B");
    const treeB2 = await objB.writeTreeForSingleFile("Loop.md", blobB2);
    const shaB2 = await objB.writeCommit({
      treeSha: treeB2,
      parentShas: [],
      authorName: "B",
      authorEmail: "b@local",
      message: "edit\n\ngroup_closed",
      timestampSec: 1_760_000_005,
    });
    await engineB.getRefStore().createBranchAt(rootCommit.branchName, shaB2);

    let rootDiscoveredCb = null;
    const transportA = net.createTransport(engineA, "12D3KooWNoLoopA");
    transportA.onRemoteRootDiscovered = (cb) => {
      rootDiscoveredCb = cb;
      return () => {
        rootDiscoveredCb = null;
      };
    };

    const logA = new SyncLogStore({ storage: createInMemoryStorage(), chunkSize: 50 });
    let syncCountA = 0;
    const managerA = createGitSyncChainManager(
      engineA,
      transportA,
      {
        onSyncApplied: () => {
          syncCountA++;
        },
      },
      { logger: logA }
    );
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWNoLoopB"));

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "noloop", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "noloop", deviceIpns: ipnsB, deviceName: "Peer", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 60; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());
    const refsA = Object.keys(await engineA.getRefStore().listAllHeadRefs()).filter(
      (r) => r.includes(ipnsA) && !r.includes("edit_")
    );
    assert.ok(refsA.length <= 2, `Não pode criar loop de bifurcações, obteve ${refsA.length}`);
    assert.ok(syncCountA <= 3, `Syncs em A devem estabilizar rápido, obteve ${syncCountA}`);

    // CID morto via DHT/IPNS entra em cooldown e não bloqueia sincronizações seguintes
    const deadCid = "bafyreihxpronw5v5afezc74dehl5a6zf7no3d674npvpi4bbqke4g3tfzq";
    rootDiscoveredCb?.(deadCid);
    await new Promise((r) => setTimeout(r, 40));
    rootDiscoveredCb?.(deadCid);
    await new Promise((r) => setTimeout(r, 20));
    await logA.flush();
    const logPage = await logA.loadPage(1, 50);
    const discoveryWarns = logPage.items.filter(
      (e) => e.operation === "sync_retry" && e.details?.includes(deadCid)
    );
    assert.equal(discoveryWarns.length, 1, "CID morto de discovery deve falhar apenas 1 vez e entrar em cooldown");

    // Novas edições continuam fluindo nos dois sentidos (A -> B e B -> A)
    await engineA.commitFile("Bidirecional.md", "de A", "init\n\nnote_created\nBidirecional.md");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && (await engineB.collectActiveVaultFiles(ipnsB)).every((f) => f.vaultPath !== "Bidirecional.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(
      (await engineB.collectActiveVaultFiles(ipnsB)).find((f) => f.vaultPath === "Bidirecional.md")?.content,
      "de A"
    );

    await new Promise((r) => setTimeout(r, 1100));
    await engineB.commitFile("Bidirecional.md", "de B", "edit\n\ngroup_closed");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 40 && (await engineA.collectActiveVaultFiles(ipnsA)).find((f) => f.vaultPath === "Bidirecional.md")?.content !== "de B"; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(
      (await engineA.collectActiveVaultFiles(ipnsA)).find((f) => f.vaultPath === "Bidirecional.md")?.content,
      "de B"
    );

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("executa SyncChainManager de packages/extramobs-sync-chain de forma 100% isolada sem Git nem Obsidian", async () => {
    const { sha256 } = await import("multiformats/hashes/sha2");
    const rawCodec = await import("multiformats/codecs/raw");

    const blocks = new Map();
    const mkGenericAdapter = () => {
      let stateValue = null;
      let currentCid = null;
      const peers = new Map();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      return {
        setValue: (val) => {
          stateValue = val;
        },
        getValue: () => stateValue,
        async getRootCidString() {
          return currentCid;
        },
        async syncRoot() {
          const payload = encoder.encode(JSON.stringify({ value: stateValue }));
          const digest = await sha256.digest(payload);
          const cid = CID.createV1(rawCodec.code, digest);
          currentCid = cid.toString();
          blocks.set(currentCid, payload);
          return currentCid;
        },
        async hasLocalData() {
          return stateValue !== null;
        },
        setAuth() {},
        async verifyCurrentSignedRoot() {
          return { hasSignedRoot: false, valid: true };
        },
        getPeers() {
          return Array.from(peers.values());
        },
        registerPeer(peer) {
          peers.set(peer.ipnsKey, peer);
        },
        touchPeerActivity(ipnsKey, deviceName, timestampMs) {
          const prev = peers.get(ipnsKey);
          peers.set(ipnsKey, {
            ipnsKey,
            deviceName,
            addedAt: prev?.addedAt ?? timestampMs,
            lastActiveAt: timestampMs,
          });
        },
        removePeer(ipnsKey, removedAt) {
          const prev = peers.get(ipnsKey);
          if (!prev) return false;
          prev.removedAt = removedAt;
          return true;
        },
        async inspectRemoteRoot(_cid, rootBytes) {
          const parsed = JSON.parse(decoder.decode(rootBytes));
          return {
            valid: true,
            remoteHasUpdates: parsed.value !== null && parsed.value !== stateValue,
            localHasUpdatesForRemote: false,
          };
        },
        async collectKnownCids() {
          return new Set();
        },
        async applyImportedRoot(remoteCidStr) {
          const bytes = blocks.get(remoteCidStr);
          const parsed = JSON.parse(decoder.decode(bytes));
          stateValue = parsed.value;
          currentCid = remoteCidStr;
          return { appliedValue: stateValue };
        },
      };
    };

    const listeners = new Set();
    const mkGenericTransport = (peerId) => {
      let status = "disconnected";
      let onEnv = () => {};
      return {
        getStatus: () => status,
        getPeerId: () => peerId,
        getMultiaddrs: () => [],
        getNetworkStats: () => ({ connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: [] }),
        dialPeer: async () => true,
        start: async () => {
          status = "connected";
          listeners.add(onEnv);
        },
        stop: async () => {
          status = "disconnected";
          listeners.delete(onEnv);
        },
        publishEnvelope: async (env) => {
          for (const fn of listeners) {
            if (fn !== onEnv) setTimeout(() => fn(env), 5);
          }
        },
        onEnvelope: (cb) => {
          onEnv = cb;
          listeners.add(onEnv);
          return () => listeners.delete(onEnv);
        },
        onPeerSubscribed: () => () => {},
        fetchBlock: async (cid) => blocks.get(cid.toString()),
        fetchDag: async () => 1,
      };
    };

    const stateA = mkGenericAdapter();
    const stateB = mkGenericAdapter();
    const managerA = new SyncChainManager(stateA, mkGenericTransport("12D3KooWGenA"));
    const managerB = new SyncChainManager(stateB, mkGenericTransport("12D3KooWGenB"));

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "generic-pkg", deviceIpns: "dev-a", deviceName: "App A", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "generic-pkg", deviceIpns: "dev-b", deviceName: "App B", chainSaltHex: salt }, { password: "pw" });

    stateA.setValue({ counter: 42, status: "ok" });
    await managerA.publishCurrentRoot();

    for (let i = 0; i < 40 && stateB.getValue()?.counter !== 42; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(stateB.getValue(), { counter: 42, status: "ok" });

    await managerA.disconnect();
    await managerB.disconnect();
  });

  it("propaga renomeação sem ressuscitar caminho antigo e concilia edição offline concorrente por ordem temporal", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0renameprop000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0renameprop000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedOnA = [];
    let deletedOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWRenA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnA = evt.importResult.deletedPaths;
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWRenB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "ren-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "ren-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // Cenário 1: A cria Antiga.md -> sincroniza -> A renomeia para Nova.md -> B apaga Antiga.md e cria Nova.md sem ressuscitar
    await engineA.commitFile("Antiga.md", "conteudo inicial", "init\n\nnote_created\nAntiga.md");
    vaultA.set("Antiga.md", "conteudo inicial");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Antiga.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Antiga.md"), "conteudo inicial");

    await engineA.renameFile("Antiga.md", "Nova.md", "conteudo inicial");
    vaultA.delete("Antiga.md");
    vaultA.set("Nova.md", "conteudo inicial");
    await managerA.publishCurrentRoot();

    for (let i = 0; i < 60 && (vaultB.has("Antiga.md") || !vaultB.has("Nova.md")); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedOnB, ["Antiga.md"]);
    assert.equal(vaultB.has("Antiga.md"), false);
    assert.equal(vaultB.get("Nova.md"), "conteudo inicial");
    assert.equal(vaultA.has("Antiga.md"), false);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    // Cenário 2: Edição offline concorrente + renomeação (Doc.md v1 -> A renomeia para DocRenomeado.md em t1, B edita Doc.md em t2 > t1)
    await engineA.commitFile("Doc.md", "v1", "init\n\nnote_created\nDoc.md");
    vaultA.set("Doc.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Doc.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await managerA.disconnect();
    await managerB.disconnect();

    await engineA.renameFile("Doc.md", "DocRenomeado.md", "v1");
    vaultA.delete("Doc.md");
    vaultA.set("DocRenomeado.md", "v1");

    const docOnB = (await engineB.collectActiveVaultFiles(ipnsB)).find((f) => f.vaultPath === "Doc.md");
    assert.ok(docOnB);
    await new Promise((r) => setTimeout(r, 1100));
    await engineB.commitFile("Doc.md", "v2 editado em B", "edit\n\ngroup_closed", docOnB.commitSha);
    vaultB.set("Doc.md", "v2 editado em B");

    await managerA.connect({ topic: "ren-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "ren-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 80; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB && vaultA.get("DocRenomeado.md") === "v2 editado em B" && vaultB.get("DocRenomeado.md") === "v2 editado em B") {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(vaultA.has("Doc.md"), false);
    assert.equal(vaultB.has("Doc.md"), false);
    assert.equal(vaultA.get("DocRenomeado.md"), "v2 editado em B");
    assert.equal(vaultB.get("DocRenomeado.md"), "v2 editado em B");
    assert.ok(deletedOnA.includes("Doc.md") || deletedOnB.includes("Doc.md"));
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("executa replay cronológico por hash resolvendo colisão cruzada A->B e C->A", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0crossswap0000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0crossswap0000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWSwapA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWSwapB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "swap-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "swap-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria A.md e C.md e sincroniza para B
    await engineA.commitFile("A.md", "conteudo A", "init\n\nnote_created\nA.md");
    vaultA.set("A.md", "conteudo A");
    await engineA.commitFile("C.md", "conteudo C", "init\n\nnote_created\nC.md");
    vaultA.set("C.md", "conteudo C");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && (!vaultB.has("A.md") || !vaultB.has("C.md")); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("A.md"), "conteudo A");
    assert.equal(vaultB.get("C.md"), "conteudo C");

    // 2. Em ordem cronológica: A.md -> B.md, depois C.md -> A.md
    await new Promise((r) => setTimeout(r, 1100));
    await engineA.renameFile("A.md", "B.md", "conteudo A");
    vaultA.delete("A.md");
    vaultA.set("B.md", "conteudo A");

    await new Promise((r) => setTimeout(r, 1100));
    await engineA.renameFile("C.md", "A.md", "conteudo C");
    vaultA.delete("C.md");
    vaultA.set("A.md", "conteudo C");

    await managerA.publishCurrentRoot();
    for (let i = 0; i < 120 && (vaultB.has("C.md") || vaultB.get("B.md") !== "conteudo A" || vaultB.get("A.md") !== "conteudo C"); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.deepEqual(deletedOnB, ["C.md"]);
    assert.equal(vaultB.has("C.md"), false);
    assert.equal(vaultB.get("B.md"), "conteudo A");
    assert.equal(vaultB.get("A.md"), "conteudo C");

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("preserva edição offline concorrente em nota com renomeação encadeada A->B->C", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0chainren00000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0chainren00000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWChainA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWChainB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "chain-ren", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "chain-ren", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria ChainA.md e sincroniza para B
    await engineA.commitFile("ChainA.md", "v1", "init\n\nnote_created\nChainA.md");
    vaultA.set("ChainA.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("ChainA.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const baseOnB = (await engineB.collectActiveVaultFiles(ipnsB)).find((f) => f.vaultPath === "ChainA.md");
    assert.ok(baseOnB);

    // 2. Offline: A renomeia ChainA -> ChainB -> ChainC; B edita ChainA com timestamp posterior
    await managerA.disconnect();
    await managerB.disconnect();

    await engineA.renameFile("ChainA.md", "ChainB.md", "v1");
    vaultA.delete("ChainA.md");
    vaultA.set("ChainB.md", "v1");
    await engineA.renameFile("ChainB.md", "ChainC.md", "v1");
    vaultA.delete("ChainB.md");
    vaultA.set("ChainC.md", "v1");

    await new Promise((r) => setTimeout(r, 1100));
    await engineB.commitFile("ChainA.md", "v2 offline", "edit\n\ngroup_closed", baseOnB.commitSha);
    vaultB.set("ChainA.md", "v2 offline");

    // 3. Ao reconectar, ChainC.md recebe "v2 offline" em ambos e nenhum arquivo antigo sobra
    await managerA.connect({ topic: "chain-ren", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "chain-ren", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 80; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (
        cidA &&
        cidA === cidB &&
        vaultA.get("ChainC.md") === "v2 offline" &&
        vaultB.get("ChainC.md") === "v2 offline"
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(vaultA.has("ChainA.md"), false);
    assert.equal(vaultA.has("ChainB.md"), false);
    assert.equal(vaultB.has("ChainA.md"), false);
    assert.equal(vaultB.has("ChainB.md"), false);
    assert.equal(vaultA.get("ChainC.md"), "v2 offline");
    assert.equal(vaultB.get("ChainC.md"), "v2 offline");
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("não sobrescreve nota em edição ativa durante materialização e dispara onCursorActivity ao mover cursor", async () => {
    const ipns = "k51qzi5uqu5dh6b0nooverwrite0000000000000000000000000000000001";
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipns });
    await engine.init();

    const vault = new Map([["Editando.md", "texto mais novo no disco"]]);
    let modifyCalls = 0;
    const mockApp = {
      vault: {
        adapter: { exists: async (p) => vault.has(p) },
        getAbstractFileByPath: (p) => (vault.has(p) ? new MockTFile(p) : null),
        read: async (file) => vault.get(file.path),
        modify: async (file, content) => {
          modifyCalls++;
          vault.set(file.path, content);
        },
        create: async (p, content) => {
          vault.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vault.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vault.delete(file.path) },
    };

    const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
    const mat = new VaultNoteMaterializer(mockApp, engine, controller);

    const c1 = await engine.commitFile("Editando.md", "v1 commit", "init\n\nnote_created\nEditando.md");
    await controller.syncExternalCursor("Editando.md", c1.branchName, c1.commitSha, "v1 commit");

    // 1. Mesmo commitSha no cursor -> não sobrescreve edição local em andamento
    const res1 = await mat.materializeActiveFiles(ipns);
    assert.equal(res1.updatedCount, 0);
    assert.equal(modifyCalls, 0);
    assert.equal(vault.get("Editando.md"), "texto mais novo no disco");

    // 2. Commit diferente (simulando atualização remota), mas com grupo de edição aberto -> também não sobrescreve
    const c2 = await engine.commitFile("Editando.md", "v2 remoto", "edit\n\ngroup_closed", c1.commitSha);
    assert.notEqual(c2.commitSha, c1.commitSha);
    controller.recordLiveEdit("Editando.md", "digitando agora");
    await controller.waitForIdle();
    assert.equal(controller.isEditingActive("Editando.md"), true);

    const res2 = await mat.materializeActiveFiles(ipns);
    assert.equal(res2.updatedCount, 0);
    assert.equal(modifyCalls, 0);

    // 3. Movimento de cursor sem alteração de documento dispara onCursorActivity
    const cursorEvents = [];
    const ext = createAuditEditorExtension({
      getActiveMarkdownPath: () => "Editando.md",
      isSuppressed: () => false,
      onLiveEdit: () => {},
      onGroupBoundary: () => {},
      onNativeUndo: () => {},
      onNativeRedo: () => {},
      onCursorActivity: (p) => cursorEvents.push(p),
    });
    const st0 = EditorState.create({ doc: "abc def", extensions: [ext] });
    const trMove = st0.update({ selection: { anchor: 3 } });
    const listener = ext[0];
    const fakeUpdate = {
      docChanged: false,
      selectionSet: trMove.selection !== st0.selection,
      startState: st0,
      state: trMove.state,
      transactions: [trMove],
    };
    if (typeof listener === "function") {
      listener(fakeUpdate);
    } else if (listener && typeof listener.value === "function") {
      listener.value(fakeUpdate);
    } else if (listener && typeof listener.extension?.value === "function") {
      listener.extension.value(fakeUpdate);
    }
    assert.deepEqual(cursorEvents, ["Editando.md"]);

    await engine.dispose();
  });

  it("resets audit repository locally and optionally clears vault markdown files while preserving peers", async () => {
    const ipns = generateLocalDeviceIpns();
    const storage = createInMemoryStorage();
    const engine = new DiskGitEngine({ storage, deviceIpns: ipns });
    await engine.init();

    engine.getIpldBridge().registerPeer({
      ipnsKey: ipns,
      deviceName: "LocalPC",
      addedAt: Date.now(),
    });

    const vault = new Map([
      ["NotaA.md", "conteudo A"],
      ["Sub/NotaB.md", "conteudo B"],
    ]);
    let persistedState = { cursors: {} };
    const controller = new AuditController(
      engine,
      persistedState,
      async (next) => {
        persistedState = next;
      },
      0
    );
    const mockApp = {
      vault: {
        adapter: { exists: async (p) => vault.has(p) },
        getAbstractFileByPath: (p) => (vault.has(p) ? new MockTFile(p) : null),
        getMarkdownFiles: () => Array.from(vault.keys()).map((p) => new MockTFile(p)),
        read: async (file) => vault.get(file.path),
        modify: async (file, content) => {
          vault.set(file.path, content);
        },
        create: async (p, content) => {
          vault.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vault.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vault.delete(file.path) },
    };
    const mat = new VaultNoteMaterializer(mockApp, engine, controller);

    const c1 = await engine.commitFile("NotaA.md", "conteudo A", "init\n\nnote_created\nNotaA.md");
    await controller.syncExternalCursor("NotaA.md", c1.branchName, c1.commitSha, "conteudo A");
    assert.equal(controller.hasCursor("NotaA.md"), true);
    assert.equal((await engine.listBranches("NotaA.md")).length, 1);

    // Reset apenas da auditoria preserva notas do vault e peers
    await controller.clearAllState();
    await engine.resetRepository();

    assert.equal(controller.hasCursor("NotaA.md"), false);
    assert.deepEqual(persistedState, { cursors: {} });
    assert.equal((await engine.listBranches("NotaA.md")).length, 0);
    assert.equal(vault.size, 2);
    assert.equal(
      engine.getIpldBridge().getPeers().some((p) => p.ipnsKey === ipns),
      true
    );

    // Opcionalmente limpa notas .md do vault
    const deletedCount = await mat.clearAllMarkdownFiles();
    assert.equal(deletedCount, 2);
    assert.equal(vault.size, 0);

    await engine.dispose();
  });

  it("replicates repo_reset idempotently across peers with repo_reset_ack and ignores stale timestamps", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const bus = [];
    const wireTransport = (peerId) => {
      let status = "disconnected";
      return {
        getStatus: () => status,
        getPeerId: () => peerId,
        getNetworkStats: () => ({ connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: [] }),
        async start() {
          status = "connected";
        },
        async stop() {
          status = "disconnected";
        },
        async dialPeer() {
          return true;
        },
        async fetchBlock() {
          throw new Error("not used");
        },
        async fetchDag() {
          return 0;
        },
        async publishEnvelope(env) {
          for (const listener of bus) {
            await listener(env);
          }
        },
        onEnvelope(cb) {
          bus.push(cb);
          return () => {
            const idx = bus.indexOf(cb);
            if (idx >= 0) bus.splice(idx, 1);
          };
        },
        onPeerSubscribed() {
          return () => {};
        },
      };
    };

    const acksReceivedByA = [];
    const resetsAppliedOnB = [];

    const managerA = createGitSyncChainManager(
      engineA,
      wireTransport("12D3KooWResetA"),
      {
        onRepoResetAck: (evt) => acksReceivedByA.push(evt),
      }
    );
    const managerB = createGitSyncChainManager(
      engineB,
      wireTransport("12D3KooWResetB"),
      {
        onRepoReset: async (evt) => {
          resetsAppliedOnB.push(evt);
        },
      }
    );

    await managerA.connect(
      { topic: "reset-test", deviceIpns: ipnsA, deviceName: "PeerA" },
      { password: "reset-password-123" }
    );
    await managerB.connect(
      { topic: "reset-test", deviceIpns: ipnsB, deviceName: "PeerB" },
      { password: "reset-password-123" }
    );

    // 1. Broadcast com clearVault = false
    const resetId1 = await managerA.broadcastRepoReset(false);
    for (let i = 0; i < 40 && (resetsAppliedOnB.length < 1 || acksReceivedByA.length < 1); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(resetsAppliedOnB.length, 1);
    assert.equal(resetsAppliedOnB[0].resetId, resetId1);
    assert.equal(resetsAppliedOnB[0].clearVault, false);
    assert.equal(acksReceivedByA.length, 1);
    assert.equal(acksReceivedByA[0].resetId, resetId1);
    assert.equal(acksReceivedByA[0].alreadyApplied, false);

    // 2. Broadcast com clearVault = true
    const resetId2 = await managerA.broadcastRepoReset(true);
    for (let i = 0; i < 40 && (resetsAppliedOnB.length < 2 || acksReceivedByA.length < 2); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(resetsAppliedOnB.length, 2);
    assert.equal(resetsAppliedOnB[1].resetId, resetId2);
    assert.equal(resetsAppliedOnB[1].clearVault, true);
    assert.equal(acksReceivedByA.length, 2);
    assert.equal(acksReceivedByA[1].alreadyApplied, false);

    // 3. Reenvio do mesmo resetId2 -> idempotente (não reexecuta onRepoReset, ACK alreadyApplied = true)
    const dupEnv = await managerA.sealEnvelope({
      type: "repo_reset",
      resetId: resetId2,
      resetAt: Date.now() + 10,
      clearVault: true,
      senderIpns: ipnsA,
      deviceName: "PeerA",
    });
    for (const listener of bus) {
      await listener(dupEnv);
    }
    for (let i = 0; i < 40 && acksReceivedByA.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(resetsAppliedOnB.length, 2);
    assert.equal(acksReceivedByA.length, 3);
    assert.equal(acksReceivedByA[2].resetId, resetId2);
    assert.equal(acksReceivedByA[2].alreadyApplied, true);

    // 4. Timestamp anterior a connectedAt -> ignorado
    const staleEnv = await managerA.sealEnvelope({
      type: "repo_reset",
      resetId: "stale-reset-id",
      resetAt: 1000,
      clearVault: true,
      senderIpns: ipnsA,
      deviceName: "PeerA",
    });
    for (const listener of bus) {
      await listener(staleEnv);
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(resetsAppliedOnB.length, 2);
    assert.equal(acksReceivedByA.length, 3);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("enforces CRDT reset epoch via RepoRoot so stale peers cannot resurrect pre-reset notes and converge on reconnect", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const sharedBlocks = new Map();
    const bus = [];
    const makeTransport = (engine, peerId) => {
      let status = "disconnected";
      const bs = engine.getIpldBridge().getBlockstore();
      const origPut = bs.put.bind(bs);
      bs.put = async (cid, bytes) => {
        sharedBlocks.set(cid.toString(), new Uint8Array(bytes));
        return origPut(cid, bytes);
      };
      return {
        getStatus: () => status,
        getPeerId: () => peerId,
        getNetworkStats: () => ({ connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: [] }),
        async start() {
          status = "connected";
        },
        async stop() {
          status = "disconnected";
        },
        async dialPeer() {
          return true;
        },
        async fetchBlock(cid) {
          const bytes = sharedBlocks.get(cid.toString());
          if (!bytes) throw new Error(`Missing block ${cid.toString()}`);
          return bytes;
        },
        async fetchDag(rootCid) {
          const stack = [rootCid];
          const seen = new Set();
          let count = 0;
          while (stack.length > 0) {
            const c = stack.pop();
            const key = c.toString();
            if (seen.has(key)) continue;
            seen.add(key);
            const bytes = sharedBlocks.get(key);
            if (!bytes) continue;
            if (!(await bs.has(c))) {
              await bs.put(c, bytes);
              count++;
            }
          }
          return count;
        },
        async publishEnvelope(env) {
          for (const cb of bus) await cb(env);
        },
        onEnvelope(cb) {
          bus.push(cb);
          return () => {
            const idx = bus.indexOf(cb);
            if (idx >= 0) bus.splice(idx, 1);
          };
        },
        onPeerSubscribed() {
          return () => {};
        },
      };
    };

    const appliedResetsB = [];
    const managerA = createGitSyncChainManager(engineA, makeTransport(engineA, "12D3KooWEpochA"));
    const managerB = createGitSyncChainManager(engineB, makeTransport(engineB, "12D3KooWEpochB"), {
      onRepoReset: async (evt) => {
        appliedResetsB.push(evt);
        await engineB.resetRepository({
          resetId: evt.resetId,
          resetAt: evt.resetAt,
          clearVault: evt.clearVault,
          resetByIpns: evt.senderIpns,
          resetByDeviceName: evt.deviceName,
        });
      },
    });

    await managerA.connect({ topic: "epoch-test", deviceIpns: ipnsA, deviceName: "PeerA" }, { password: "secret-epoch" });
    await managerB.connect({ topic: "epoch-test", deviceIpns: ipnsB, deviceName: "PeerB" }, { password: "secret-epoch" });

    // Ambos têm NotaAntiga.md e já trocaram peers antes da desconexão
    await engineA.commitFile("NotaAntiga.md", "conteudo antigo", "init\n\nnote_created\nNotaAntiga.md");
    await managerA.syncNow();
    for (let i = 0; i < 40 && (await engineB.listBranches("NotaAntiga.md")).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((await engineB.listBranches("NotaAntiga.md")).length, 1);
    await managerB.syncNow();
    for (let i = 0; i < 40; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // Peer B desconecta; Peer A reseta com clearVault=true gravando lastReset no RepoRoot
    await managerB.disconnect();
    const resetAt = Date.now() + 50;
    const resetState = {
      resetId: "reset-epoch-1",
      resetAt,
      clearVault: true,
      resetByIpns: ipnsA,
      resetByDeviceName: "PeerA",
    };
    await engineA.resetRepository(resetState);
    const resetRootCidA = await engineA.getRootCidString();
    assert.equal((await engineA.listBranches("NotaAntiga.md")).length, 0);

    // Peer B reconecta com estado antigo e envia seu RepoRoot pré-reset primeiro
    await managerB.connect({ topic: "epoch-test", deviceIpns: ipnsB, deviceName: "PeerB" }, { password: "secret-epoch" });
    await managerB.syncNow();
    for (let i = 0; i < 60; i++) {
      if (appliedResetsB.length >= 1 && (await engineB.listBranches("NotaAntiga.md")).length === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // Peer A NÃO ressuscitou NotaAntiga.md e reanunciou seu RepoRoot pós-reset para Peer B
    assert.equal((await engineA.listBranches("NotaAntiga.md")).length, 0);
    assert.equal(appliedResetsB.length, 1);
    assert.equal(appliedResetsB[0].resetId, "reset-epoch-1");
    assert.equal(appliedResetsB[0].clearVault, true);
    assert.equal((await engineB.listBranches("NotaAntiga.md")).length, 0);
    assert.equal(await engineA.getRootCidString(), resetRootCidA);
    assert.deepEqual(engineB.getIpldBridge().getLastReset(), resetState);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("does not replay an old chain reset on a device that joined after it (keeps its own notes)", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsC = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineC = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsC });
    await engineA.init();
    await engineC.init();

    const sharedBlocks = new Map();
    const bus = [];
    const makeTransport = (engine, peerId) => {
      let status = "disconnected";
      const bs = engine.getIpldBridge().getBlockstore();
      const origPut = bs.put.bind(bs);
      bs.put = async (cid, bytes) => {
        sharedBlocks.set(cid.toString(), new Uint8Array(bytes));
        return origPut(cid, bytes);
      };
      return {
        getStatus: () => status,
        getPeerId: () => peerId,
        getNetworkStats: () => ({ connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: [] }),
        async start() {
          status = "connected";
        },
        async stop() {
          status = "disconnected";
        },
        async dialPeer() {
          return true;
        },
        async fetchBlock(cid) {
          const bytes = sharedBlocks.get(cid.toString());
          if (!bytes) throw new Error(`Missing block ${cid.toString()}`);
          return bytes;
        },
        async fetchDag(rootCid) {
          const stack = [rootCid];
          const seen = new Set();
          let count = 0;
          while (stack.length > 0) {
            const c = stack.pop();
            const key = c.toString();
            if (seen.has(key)) continue;
            seen.add(key);
            const bytes = sharedBlocks.get(key);
            if (!bytes) continue;
            if (!(await bs.has(c))) {
              await bs.put(c, bytes);
              count++;
            }
          }
          return count;
        },
        async publishEnvelope(env) {
          for (const cb of bus) await cb(env);
        },
        onEnvelope(cb) {
          bus.push(cb);
          return () => {
            const idx = bus.indexOf(cb);
            if (idx >= 0) bus.splice(idx, 1);
          };
        },
        onPeerSubscribed() {
          return () => {};
        },
      };
    };

    // A reseta a cadeia (com limpeza do vault) antes de C existir
    const resetState = {
      resetId: "reset-before-join",
      resetAt: Date.now() - 60_000,
      clearVault: true,
      resetByIpns: ipnsA,
      resetByDeviceName: "PeerA",
    };
    const managerA = createGitSyncChainManager(engineA, makeTransport(engineA, "12D3KooWJoinA"));
    await managerA.connect({ topic: "join-test", deviceIpns: ipnsA, deviceName: "PeerA" }, { password: "join-pwd" });
    await engineA.resetRepository(resetState);
    await engineA.commitFile("NotaNova.md", "depois do reset", "init\n\nnote_created\nNotaNova.md");

    // C tem notas próprias e entra na cadeia agora
    await engineC.commitFile("Minha.md", "nota do celular novo", "init\n\nnote_created\nMinha.md");
    const resetsOnC = [];
    const joinedAt = Date.now();
    const managerC = createGitSyncChainManager(engineC, makeTransport(engineC, "12D3KooWJoinC"), {
      onRepoReset: (evt) => {
        resetsOnC.push(evt);
      },
    }, { getJoinedAt: () => joinedAt });
    await managerC.connect({ topic: "join-test", deviceIpns: ipnsC, deviceName: "PeerC" }, { password: "join-pwd" });
    await managerA.syncNow();
    for (let i = 0; i < 60 && (await engineC.listBranches("NotaNova.md")).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(resetsOnC.length, 0);
    assert.equal((await engineC.listBranches("Minha.md")).length, 1);
    assert.equal((await engineC.listBranches("NotaNova.md")).length, 1);
    assert.deepEqual(engineC.getIpldBridge().getLastReset(), resetState);

    await managerA.disconnect();
    await managerC.disconnect();
    await engineA.dispose();
    await engineC.dispose();
  });

  it("never resurrects deleted notes or edit pointers when an older RepoRoot arrives from DHT/IPNS", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const auth = await HybridChainAuth.fromPassword("no-resurrect-pwd", "no-resurrect");
    engineA.getIpldBridge().setAuth(auth);
    engineB.getIpldBridge().setAuth(auth);

    // Peer A cria e edita NotaApagada.md (gerando branch ativa + ponteiro edit_)
    const c1 = await engineA.commitFile("NotaApagada.md", "v1", "init\n\nnote_created\nNotaApagada.md");
    await engineA.setEditPointer("NotaApagada.md", c1.branchName, c1.commitSha);
    const oldCar = await engineA.exportCar();
    await engineB.importCar(oldCar);

    const oldRootCid = await engineA.getIpldBridge().getRootCid();
    assert.ok(oldRootCid);
    const oldRootBytes = await engineA.getIpldBridge().getBlockstore().get(oldRootCid);

    // Peer A apaga NotaApagada.md e Peer B sincroniza a exclusão
    await engineA.deleteFile("NotaApagada.md");
    const delCar = await engineA.exportCar();
    await engineB.importCar(delCar);
    assert.equal((await engineB.listBranches("NotaApagada.md")).length, 0);

    // Injeta o RepoRoot antigo (pré-exclusão, com ref ativa + edit_) em Peer B -> deve ser ignorado!
    const adapterB = new GitSyncStateAdapter(engineB);
    const inspection = await adapterB.inspectRemoteRoot(oldRootCid, oldRootBytes, auth, ipnsB);
    assert.equal(inspection.valid, true);
    assert.equal(inspection.remoteHasUpdates, false);

    // Mesmo chamando mergeRemoteRefs diretamente com as refs antigas, nada é recriado
    const oldRoot = await engineA.getIpldBridge().getBlockstore().get(oldRootCid);
    assert.ok(oldRoot);
    await engineB.getIpldBridge().applyImportedRoot(oldRootCid, 0);
    assert.equal((await engineB.listBranches("NotaApagada.md")).length, 0);
    assert.equal(await engineB.getEditPointer("NotaApagada.md"), null);

    await engineA.dispose();
    await engineB.dispose();
  });
});

describe("v0.0.4 End-to-End Encryption & Audit Fixes", () => {
  it("encrypts and decrypts blocks/strings with AesGcmBlockTransform, enforces AAD and rejects wrong key or plaintext", async () => {
    const authA = await HybridChainAuth.fromPassword("senha-v4", "canal-v4", generateChainSaltHex());
    const authB = await HybridChainAuth.fromPassword("outra-senha", "canal-v4", generateChainSaltHex());

    const blockA = authA.createBlockTransform({ allowLegacyPlaintext: false });
    const blockB = authB.createBlockTransform({ allowLegacyPlaintext: false });
    const wireA = authA.createWireCipher();

    const plain = new TextEncoder().encode("segredo-ipld-v4");
    const cipher = await blockA.encode(plain);
    assert.equal(new TextDecoder().decode(cipher.slice(0, 6)), "EMENC1");
    assert.notDeepEqual(cipher, plain);
    assert.deepEqual(await blockA.decode(cipher), plain);

    // Chave errada e payload adulterado falham
    await assert.rejects(() => blockB.decode(cipher));
    const tampered = new Uint8Array(cipher);
    tampered[tampered.length - 1] ^= 0xff;
    await assert.rejects(() => blockA.decode(tampered));

    // Texto claro rejeitado quando allowLegacyPlaintext=false, aceito quando true
    await assert.rejects(() => blockA.decode(plain), /não cifrado/i);
    const compat = authA.createBlockTransform({ allowLegacyPlaintext: true });
    assert.deepEqual(await compat.decode(plain), plain);

    // IWireCipher com string e AAD
    const encStr = await wireA.encryptString("/ipfs/bafytest", "fp1|ipns-root");
    assert.ok(encStr.startsWith("enc1:"));
    assert.equal(await wireA.decryptString(encStr, "fp1|ipns-root"), "/ipfs/bafytest");
    await assert.rejects(() => wireA.decryptString(encStr, "fp2|ipns-root"));
    await assert.rejects(() => wireA.decryptString("/ipfs/em-claro", "fp1|ipns-root"));
  });

  it("persists dag-cbor RepoRoot blocks encrypted (EMENC1) on disk when GitSyncStateAdapter activates auth", async () => {
    const storage = createInMemoryStorage();
    const ipns = generateLocalDeviceIpns();
    const engine = new DiskGitEngine({ storage, deviceIpns: ipns });
    await engine.init();

    const auth = await HybridChainAuth.fromPassword("disk-enc-pwd", "disk-enc", generateChainSaltHex());
    const adapter = new GitSyncStateAdapter(engine);
    adapter.setAuth(auth);

    await engine.commitFile("Segredo.md", "conteudo ultra secreto", "init\n\nnote_created\nSegredo.md");
    const rootCidStr = await adapter.syncRoot();
    assert.ok(rootCidStr);

    const listed = await storage.list(".git/ipld/blocks");
    assert.ok(listed.files.length >= 1);
    const rawStored = await storage.readBinary(listed.files[0]);
    assert.equal(new TextDecoder().decode(rawStored.slice(0, 6)), "EMENC1");

    // Limpa cache em RAM e confirma leitura decifrada do disco
    engine.getIpldBridge().getBlockstore().clearRecentCborCache();
    const check = await adapter.verifyCurrentSignedRoot(auth);
    assert.equal(check.hasSignedRoot, true);
    assert.equal(check.valid, true);

    // Com chave errada, leitura/verificação do bloco cifrado falha
    const wrongAuth = await HybridChainAuth.fromPassword("errada", "disk-enc", generateChainSaltHex());
    adapter.setAuth(wrongAuth);
    engine.getIpldBridge().getBlockstore().clearRecentCborCache();
    const wrongCheck = await adapter.verifyCurrentSignedRoot(wrongAuth);
    assert.equal(wrongCheck.valid, false);

    adapter.setAuth(auth);
    await engine.dispose();
  });

  it("isolates public Bitswap blockstore when HeliaP2pTransport starts with wireCipher", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engine.init();
    const c1 = await engine.commitFile("Privada.md", "privado", "init\n\nnote_created\nPrivada.md");
    const blockCid = engine.getIpldBridge().getCommitCid(c1.commitSha);

    const auth = await HybridChainAuth.fromPassword("bitswap-pwd", "bitswap-chan", generateChainSaltHex());
    const wireCipher = auth.createWireCipher();
    const transport = new HeliaP2pTransport(engine.getIpldBridge().getBlockstore());

    try {
      await transport.start({
        topic: "bitswap-chan",
        chainFingerprint: await auth.getPublicKeyFingerprint(),
        chainEd25519Seed: auth.getEd25519Seed(),
        nodePrivateKeyBase64: await generateNodePrivateKeyBase64(),
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getStatus(), "connected");

      // Blockstore interno do Helia (exposto no Bitswap) deve permanecer fechado/vazio
      assert.equal(await transport.helia.blockstore.has(blockCid), false);
      await assert.rejects(
        () => transport.fetchBlock(blockCid),
        /bloco cifrado/i
      );
    } finally {
      await transport.stop();
      await engine.dispose();
    }
  });

  it("sanitizes '..' and '@{' in ref names so git fsck --full --strict passes cleanly", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "obsidian-audit-dots-"));
    try {
      const storage = createNodeFsStorage(repoDir);
      const engine = new DiskGitEngine({ storage, deviceIpns: generateLocalDeviceIpns() });
      await engine.init();

      await engine.commitFile("Nota de teste..md", "conteudo 1", "init\n\nnote_created\nNota de teste..md");
      await engine.commitFile("Pasta/foo@{bar}.md", "conteudo 2", "init\n\nnote_created\nPasta/foo@{bar}.md");

      const san1 = branchNaming.sanitizePathForRef("Nota de teste..md");
      const san2 = branchNaming.sanitizePathForRef("Pasta/foo@{bar}.md");
      assert.equal(san1.includes(".."), false);
      assert.equal(san2.includes("@{"), false);

      const fsckOut = execFileSync("git", ["fsck", "--full", "--strict"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.equal(fsckOut.trim(), "");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("bounds HybridEnvelopeCodec seenNonces cache and still rejects active replays", async () => {
    const auth = await HybridChainAuth.fromPassword("nonce-pwd", "nonce-chan", generateChainSaltHex());
    const fp = await auth.getPublicKeyFingerprint();
    const codec = new HybridEnvelopeCodec(auth, fp);

    const env = await codec.seal({
      type: "root_request",
      requestId: "req-1",
      senderIpns: "k51test",
      deviceName: "PC",
      knownRootCid: null,
    });
    const first = await codec.open(env);
    assert.equal(first.ok, true);

    const replay = await codec.open(env);
    assert.equal(replay.ok, false);
    assert.match(replay.reason, /replay/i);
  });
});

describe("External file sync coexistence (iCloud, Syncthing, Obsidian Sync)", () => {
  it("records unknown external arrivals as 'external' and known content as a cursor move", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engine.init();
    const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);

    await controller.ensureFileTracked("N.md", "v1");
    assert.equal(await controller.recordExternalArrival("N.md", "v1"), "unchanged");
    assert.equal(await controller.recordExternalArrival("N.md", "v2"), "external");

    const [branch] = await engine.listBranches("N.md");
    const log = await engine.getLog(branch.name, 10);
    assert.equal(log.length, 2);
    assert.match(log[0].message, /^external\n\nexternal_sync/);

    // Conteúdo que o histórico já conhece não gera commit novo
    assert.equal(await controller.recordExternalArrival("N.md", "v1"), "known");
    assert.equal((await engine.getLog(branch.name, 10)).length, 2);
    assert.equal(controller.getCursorCommitSha("N.md"), log[1].sha);

    await engine.dispose();
  });

  it("relays an external arrival to P2P-only devices and absorbs it when the original history arrives", async () => {
    const ipnsI = generateLocalDeviceIpns();
    const ipnsM = generateLocalDeviceIpns();
    const ipnsC = generateLocalDeviceIpns();
    const engineI = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsI }); // iPhone (autor)
    const engineM = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsM }); // Mac (ponte)
    const engineC = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsC }); // Android (só P2P)
    await engineI.init();
    await engineM.init();
    await engineC.init();

    const base = await engineI.commitFile("Nota.md", "v1", "init\n\nnote_created\nNota.md");
    await engineM.importCar(await engineI.exportCar());
    await engineC.importCar(await engineI.exportCar());

    const controllerM = new AuditController(engineM, { cursors: {} }, async () => {}, 0);
    await controllerM.ensureFileTracked("Nota.md", "v1");

    // O iPhone edita; o iCloud entrega o arquivo ao Mac antes do histórico P2P
    const original = await engineI.commitFile("Nota.md", "v2", "edit\n\ngroup_closed", base.commitSha);
    assert.equal(await controllerM.recordExternalArrival("Nota.md", "v2"), "external");
    const externalSha = controllerM.getCursorCommitSha("Nota.md");

    // O Mac repassa ao Android, que grava a versão nova
    await engineC.importCar(await engineM.exportCar());
    const filesC = await engineC.collectActiveVaultFiles();
    assert.equal(filesC.find((f) => f.vaultPath === "Nota.md")?.content, "v2");

    // O histórico original chega ao Mac: a chegada externa é absorvida pelo commit do autor
    await engineM.importCar(await engineI.exportCar());
    const macBranch = (await engineM.listBranches("Nota.md")).find((b) => b.deviceIpns === ipnsM);
    const macLog = await engineM.getLog(macBranch.name, 10);
    assert.match(macLog[0].message, /^merge\n\nexternal_absorbed/);
    assert.equal(macLog[0].parentShas[0], original.commitSha);
    assert.equal(macLog[0].parentShas[1], externalSha);
    assert.equal(macLog[1].sha, original.commitSha);

    // Linha do tempo: uma única edição, do autor original, e ela é a ativa
    const branchesM = await engineM.listBranches("Nota.md");
    const logsM = new Map();
    for (const b of branchesM) logsM.set(b.name, await engineM.getLog(b.name, 20));
    const layout = buildLinearTimeline(branchesM, logsM, macLog[0].sha, ipnsM);
    const shown = layout.steps.map((s) => s.commit.sha);
    assert.ok(!shown.includes(macLog[0].sha));
    assert.ok(!shown.includes(externalSha));
    assert.deepEqual(
      layout.steps.filter((s) => !s.isUndoRepeat).map((s) => s.commit.sha).sort(),
      [base.commitSha, original.commitSha].sort()
    );
    assert.equal(layout.steps.find((s) => s.isActive)?.commit.sha, original.commitSha);

    // O autor recebe o ponteiro de absorção como fast-forward e mantém v2
    await engineI.importCar(await engineM.exportCar());
    const filesI = await engineI.collectActiveVaultFiles();
    assert.equal(filesI.find((f) => f.vaultPath === "Nota.md")?.content, "v2");

    await engineI.dispose();
    await engineM.dispose();
    await engineC.dispose();
  });

  it("keeps each device's RepoRoot and ignores conflict copies when a file syncer shares the repo folder", async () => {
    const shared = createInMemoryStorage();
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: shared, deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: shared, deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    await engineA.commitFile("A.md", "a", "init\n\nnote_created\nA.md");
    const rootA = await engineA.getRootCidString();
    await engineB.commitFile("B.md", "b", "init\n\nnote_created\nB.md");
    const rootB = await engineB.getRootCidString();

    assert.notEqual(rootA, rootB);
    assert.equal(await engineA.getRootCidString(), rootA);
    const blockstoreA = engineA.getIpldBridge().getBlockstore();
    blockstoreA.clearRecentCborCache();
    assert.equal(await blockstoreA.has(CID.parse(rootA)), true);

    // Cópia de conflito criada por iCloud/Syncthing dentro de refs não vira branch
    await shared.writeBinary(
      `.git/refs/heads/${ipnsA}/A.md/1 2`,
      new TextEncoder().encode(`${"a".repeat(40)}\n`)
    );
    const refs = await engineA.getRefStore().listAllHeadRefs();
    assert.equal(Object.keys(refs).some((name) => name.endsWith("1 2")), false);

    await engineA.dispose();
    await engineB.dispose();
  });
});

describe("Concurrency and scale fixes (merge while typing, replay skip, reopen with stale disk)", () => {
  it("does not amend over a merge created by sync while the user is typing", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();
    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);

    await controllerA.ensureFileTracked("N.md", "base");
    await engineB.importCar(await engineA.exportCar());
    const [baseBranch] = await engineB.listBranches("N.md");
    await engineB.commitFile("N.md", "remoto", "edit\n\ngroup_closed", baseBranch.tipSha);

    // A digita (grupo aberto) e, no meio, chega a edição de B: o reconciliador cria um merge
    controllerA.recordLiveEdit("N.md", "local 1");
    await controllerA.waitForIdle();
    await engineA.importCar(await engineB.exportCar());
    const localBranch = (await engineA.listBranches("N.md")).find((b) => b.deviceIpns === ipnsA);
    const mergeSha = localBranch.tipSha;
    assert.equal((await engineA.getLog(localBranch.name, 1))[0].parentShas.length, 2);

    // A próxima tecla vira filha do merge, sem apagá-lo e sem bifurcar
    controllerA.recordLiveEdit("N.md", "local 12");
    await controllerA.waitForIdle();
    const branchesA = (await engineA.listBranches("N.md")).filter((b) => b.deviceIpns === ipnsA);
    assert.equal(branchesA.length, 1);
    const logA = await engineA.getLog(branchesA[0].name, 5);
    assert.equal(logA[0].parentShas[0], mergeSha);
    assert.equal(await engineA.readFileAtCommit("N.md", logA[0].sha), "local 12");

    await engineA.dispose();
    await engineB.dispose();
  });

  it("skips the full history replay for plain remote edits but runs it for renames", async () => {
    const reconcilerA = new TimestampMergeReconciler();
    const engineA = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: generateLocalDeviceIpns(),
      reconciler: reconcilerA,
    });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engineA.init();
    await engineB.init();

    const first = await engineB.commitFile("N.md", "v1", "init\n\nnote_created\nN.md");
    await engineA.importCar(await engineB.exportCar());
    const afterFirst = reconcilerA.fullReplayCount;
    assert.ok(afterFirst >= 1);

    // Edição comum recebida: nenhuma passada completa pelo histórico
    const second = await engineB.commitFile("N.md", "v2", "edit\n\ngroup_closed", first.commitSha);
    await engineA.importCar(await engineB.exportCar());
    await engineB.commitFile("N.md", "v3", "edit\n\ngroup_closed", second.commitSha);
    await engineA.importCar(await engineB.exportCar());
    assert.equal(reconcilerA.fullReplayCount, afterFirst);

    // Renomeação recebida: replay completo e o caminho antigo deixa de existir
    await engineB.renameFile("N.md", "Renomeada.md", "v3");
    const res = await engineA.importCar(await engineB.exportCar());
    assert.ok(reconcilerA.fullReplayCount > afterFirst);
    assert.equal((await engineA.listBranches("N.md")).length, 0);
    assert.ok((await engineA.listBranches("Renomeada.md")).length > 0);
    assert.ok(res);

    await engineA.dispose();
    await engineB.dispose();
  });

  it("does not treat a reopened note as an external arrival while the disk still lags the editor", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engine.init();
    const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
    await controller.ensureFileTracked("N.md", "v1");
    await controller.commitSnapshot("N.md", "v2 digitado", "edit\n\nswitch_note");
    const cursorBefore = controller.getCursorCommitSha("N.md");

    // Disco ainda com v1 (Obsidian não salvou), editor com v2: nada a registrar
    assert.equal(await controller.recordExternalArrivalOnOpen("N.md", "v2 digitado", "v1"), "unchanged");
    assert.equal(controller.getCursorCommitSha("N.md"), cursorBefore);

    // Editor igual ao disco e diferente do histórico: chegada externa de verdade
    assert.equal(await controller.recordExternalArrivalOnOpen("N.md", "v3 de fora", "v3 de fora"), "external");

    await engine.dispose();
  });

  it("rejects a malformed invite channel with a readable error", () => {
    assert.throws(
      () => SyncChainManager.parseInviteCode(`extramobs-sync://${"a".repeat(64)}@%E0%A4%A`),
      /Canal do convite inválido/
    );
  });
});

describe("Hybrid logical clock (HLC) and UTC", () => {
  it("never goes backwards, persists and restores monotonically", () => {
    let physical = 1_000_000;
    const saved = [];
    const clock = new HybridClock({ physicalNow: () => physical, persist: (ms) => saved.push(ms) });
    assert.equal(clock.now(), 1_000_000);
    physical = 900_000; // sistema corrigiu a hora para trás
    assert.equal(clock.now(), 1_000_000);
    assert.equal(clock.nextCommitSec(), 1000);
    assert.equal(saved.at(-1), 1_000_000);

    const restored = new HybridClock({ initial: saved.at(-1), physicalNow: () => 500_000 });
    assert.equal(restored.now(), 1_000_000);
  });

  it("commits after observing a remote time win, within the 24h cap", () => {
    let physical = 1_000_000_000;
    const clock = new HybridClock({ physicalNow: () => physical });
    clock.observe(1_000_600_400); // remoto 10 min adiantado
    assert.ok(clock.nextCommitSec() >= Math.floor(1_000_600_400 / 1000));
    physical += 1000; // continua andando no ritmo físico, sem travar
    assert.ok(clock.nextCommitSec() > Math.floor(1_000_600_400 / 1000));

    const capped = new HybridClock({ physicalNow: () => physical });
    capped.observe(physical + 30 * 24 * 60 * 60 * 1000); // data absurda
    assert.ok(capped.now() <= physical + 24 * 60 * 60 * 1000);
    capped.observe(Number.NaN);
  });

  it("device with a late clock wins after seeing the other device's envelope", async () => {
    const clockA = new HybridClock();
    const clockB = new HybridClock({ physicalNow: () => Date.now() - 10 * 60 * 1000 });
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA, clock: clockA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB, clock: clockB });
    await engineA.init();
    await engineB.init();

    const base = await engineA.commitFile("N.md", "base", "init\n\nnote_created\nN.md");
    await engineB.importCar(await engineA.exportCar());
    const [baseBranch] = await engineB.listBranches("N.md");
    await engineA.commitFile("N.md", "de A", "edit\n\ngroup_closed", base.commitSha);

    // B recebe um envelope de A (assinado) antes de editar: o relógio de B pula para depois de A
    const auth = await HybridChainAuth.fromPassword("hlc-pwd", "hlc-chan", generateChainSaltHex());
    const fp = await auth.getPublicKeyFingerprint();
    const env = await new HybridEnvelopeCodec(auth, fp, clockA).seal({ type: "root_request", requestId: "r", senderIpns: ipnsA, deviceName: "A" });
    assert.equal((await new HybridEnvelopeCodec(auth, fp, clockB).open(env)).ok, true);
    await new Promise((r) => setTimeout(r, 1100)); // B edita depois (sem cair no mesmo segundo)
    await engineB.commitFile("N.md", "de B", "edit\n\ngroup_closed", baseBranch.tipSha);

    // Sem HLC, A (10 min à frente) venceria; com HLC, a edição posterior de B vence
    await engineA.importCar(await engineB.exportCar());
    const files = await engineA.collectActiveVaultFiles();
    const note = files.find((f) => f.vaultPath === "N.md");
    assert.equal(note.content, "de B");

    await engineA.dispose();
    await engineB.dispose();
  });

  it("stores commit times as UTC+0 and converts to local time only for display", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engine.init();
    const objects = engine.getObjectStore();
    const tree = await objects.writeTreeForSingleFile("N.md", await objects.writeBlob("x"));
    const sha = await objects.writeCommit({ treeSha: tree, parentShas: [], authorName: "A", authorEmail: "a@l", message: "m", timestampSec: 1_760_000_000 });
    const raw = new TextDecoder().decode((await objects.readRawObject(sha)).body);
    assert.match(raw, /^author A <a@l> 1760000000 \+0000$/m);
    const [commit] = await objects.getLogFromTip(sha, 1);
    assert.equal(commit.timestampMs, 1_760_000_000_000);

    const local = new Date(2026, 0, 2, 3, 4, 5); // componentes no fuso local
    assert.equal(formatLocalDateTime(local.getTime()), "02/01/2026 03:04");
    assert.equal(formatLocalDateTime(local.getTime(), true), "02/01/2026 03:04:05");
    await engine.dispose();
  });

  it("archives deleted branches with a UTC timestamp", () => {
    const d = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.equal(branchNaming.formatDeleteTimestamp(d), "20260102-030405");
  });
});

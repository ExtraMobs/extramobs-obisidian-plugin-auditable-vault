import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";

const require = createRequire(import.meta.url);
const projectRoot = resolve(".");

let testBundleDir;
let branchNaming;
let WasmGitEngine;
let AuditController;
let buildCommitGraph;
let computeLineDiff;
let computeDiffStats;

before(async () => {
  testBundleDir = mkdtempSync(join(tmpdir(), "obsidian-audit-test-"));
  const entryFile = join(testBundleDir, "entry.ts");
  const outFile = join(testBundleDir, "bundle.cjs");

  writeFileSync(
    entryFile,
    `
export * as branchNaming from ${JSON.stringify(join(projectRoot, "src/git/branch-naming.ts"))};
export { WasmGitEngine } from ${JSON.stringify(join(projectRoot, "src/git/wasm-git-engine.ts"))};
export { AuditController } from ${JSON.stringify(join(projectRoot, "src/audit/audit-controller.ts"))};
export { buildCommitGraph } from ${JSON.stringify(join(projectRoot, "src/ui/commit-graph.ts"))};
export { computeLineDiff, computeDiffStats } from ${JSON.stringify(join(projectRoot, "src/ui/text-diff.ts"))};
`
  );

  await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    platform: "node",
    format: "cjs",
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
  WasmGitEngine = loaded.WasmGitEngine;
  AuditController = loaded.AuditController;
  buildCommitGraph = loaded.buildCommitGraph;
  computeLineDiff = loaded.computeLineDiff;
  computeDiffStats = loaded.computeDiffStats;
});

after(() => {
  if (testBundleDir) {
    rmSync(testBundleDir, { recursive: true, force: true });
  }
});

describe("branch-naming", () => {
  it("sanitizes vault paths and parses sequence numbers", () => {
    assert.equal(branchNaming.sanitizePathForRef("Pasta Com Espaços/Nota 1.md"), "Pasta_Com_Espaços/Nota_1.md");
    assert.equal(branchNaming.sanitizePathForRef("a\\b\\nota.lock"), "a/b/nota_lock");
    const full = branchNaming.formatBranchName("Pasta/Nota A.md", 3);
    assert.equal(full, "Pasta/Nota_A.md/3");
    assert.deepEqual(branchNaming.parseBranchName(full), {
      pathKey: "Pasta/Nota_A.md",
      seq: 3,
    });
    assert.equal(branchNaming.parseBranchName("invalido"), null);

    const editName = branchNaming.formatEditBranchName(full);
    assert.equal(editName, "edit_Pasta/Nota_A.md/3");
    assert.equal(branchNaming.isEditBranchName(editName), true);
    assert.equal(branchNaming.isEditBranchName(full), false);
    assert.equal(branchNaming.parseEditBranchName(editName), full);
    assert.equal(branchNaming.parseEditBranchName(full), null);
  });
});

for (const forceMemfs of [false, true]) {
  describe(`WasmGitEngine (${forceMemfs ? "MEMFS<->disk" : "NODEFS"})`, () => {
    it("isolates orphan branches, supports bifurcation, rename, delete, and persistence", async () => {
      const repoDir = mkdtempSync(join(tmpdir(), "audit-repo-"));
      try {
        const engine = new WasmGitEngine({
          repoDir,
          pluginDir: join(projectRoot, "node_modules", "wasm-git"),
          forceMemfs,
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
        assert.match(logB[0].message, /^delete: NotaB\.md/);
        assert.deepEqual(await engine.listBranches("NotaB.md"), []);

        const recreatedB = await engine.commitFile("NotaB.md", "nova nota B", "new b1");
        assert.equal(recreatedB.branchName, "NotaB.md/1");
        assert.equal(await engine.getParentCommit(recreatedB.commitSha), null);
        const logNewB = await engine.getLog("NotaB.md/1");
        assert.equal(logNewB.length, 1);

        // 5. Persistência após dispose + re-init
        await engine.dispose();
        const engine2 = new WasmGitEngine({
          repoDir,
          pluginDir: join(projectRoot, "node_modules", "wasm-git"),
          forceMemfs,
        });
        await engine2.init();
        const branchesAfterReload = await engine2.listBranches("Pasta/NotaA.md");
        assert.equal(branchesAfterReload.length, 2);
        assert.equal(await engine2.readFileAtCommit("Pasta/NotaA.md", a2.commitSha), "conteudo A v2");
        assert.equal((await engine2.getLog("NotaB.md/1")).length, 1);
        assert.equal(await engine2.readFileAtCommit("NotaB.md", recreatedB.commitSha), "nova nota B");
        await engine2.dispose();
      } finally {
        rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it("handles 100 consecutive amends without WASM memory out-of-bounds", async () => {
      const repoDir = mkdtempSync(join(tmpdir(), "audit-stress-"));
      try {
        const engine = new WasmGitEngine({
          repoDir,
          pluginDir: join(projectRoot, "node_modules", "wasm-git"),
          forceMemfs,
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
        rmSync(repoDir, { recursive: true, force: true });
      }
    });
  });
}

describe("AuditController", () => {
  it("handles flush-before-undo, redo, and bifurcation on edit after undo", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-ctrl-"));
    try {
      const engine = new WasmGitEngine({
        repoDir,
        pluginDir: join(projectRoot, "node_modules", "wasm-git"),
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
      const engine = new WasmGitEngine({
        repoDir,
        pluginDir: join(projectRoot, "node_modules", "wasm-git"),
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
      const engine = new WasmGitEngine({
        repoDir,
        pluginDir: join(projectRoot, "node_modules", "wasm-git"),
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
      const engine = new WasmGitEngine({
        repoDir,
        pluginDir: join(projectRoot, "node_modules", "wasm-git"),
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
    assert.ok(modRow.oldSegments.some((s) => s.kind === "del" && s.text.includes("antigo")));
    assert.ok(modRow.newSegments.some((s) => s.kind === "add" && s.text.includes("novo")));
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
});

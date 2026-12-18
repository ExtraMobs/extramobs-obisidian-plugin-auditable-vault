import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createNodeFsStorage,
  createInMemoryStorage,
  branchNaming,
  CID,
  DiskGitEngine,
  GitSyncStateAdapter,
  HybridChainAuth,
  formatCommitMessage,
  generateLocalDeviceIpns,
  isTrackedNotePath,
} from "./helpers/harness.mjs";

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

describe("DiskGitEngine modular ref store & updateAuthor", () => {
  it("treats empty object files (interrupted write) as missing and recovers holes and tips on the next sync", async () => {
    const auth = await HybridChainAuth.fromPassword("hole-pwd", "hole");
    const healthy = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await healthy.init();
    healthy.getIpldBridge().setAuth(auth);
    const c1 = await healthy.commitFile("Nota.md", "um", "init\n\nnote_created\nNota.md");
    const c2 = await healthy.commitFile("Nota.md", "um dois", "edit");
    const t1 = await healthy.commitFile("Tip.md", "ponta", "init\n\nnote_created\nTip.md");

    const brokenStorage = createInMemoryStorage();
    const brokenIpns = generateLocalDeviceIpns();
    const broken = new DiskGitEngine({ storage: brokenStorage, deviceIpns: brokenIpns });
    await broken.init();
    broken.getIpldBridge().setAuth(auth);
    await broken.importCar(await healthy.exportCar());
    const objects = broken.getObjectStore();
    // Buraco no meio do histórico (c1, abaixo de c2) e ponta vazia (t1)
    await brokenStorage.writeBinary(objects.objectRelPath(c1.commitSha), new Uint8Array(0));
    await brokenStorage.writeBinary(objects.objectRelPath(t1.commitSha), new Uint8Array(0));
    assert.equal(await objects.hasObject(c1.commitSha), false, "arquivo vazio não conta como objeto presente");

    const adapter = new GitSyncStateAdapter(broken);
    // A raiz remota tem as mesmas pontas; mesmo assim há o que buscar
    const remoteRootCid = await healthy.getIpldBridge().getRootCid();
    const remoteRootBytes = await healthy.getIpldBridge().getBlockstore().get(remoteRootCid);
    const inspection = await adapter.inspectRemoteRoot(remoteRootCid, remoteRootBytes, auth, brokenIpns);
    assert.equal(inspection.remoteHasUpdates, true, "ponta igual com objeto faltando pede nova busca");
    const known = await adapter.collectKnownCids(CID.parse(await broken.getRootCidString()));
    await broken.importCar(await healthy.getIpldBridge().exportCar(known));

    assert.equal(await objects.hasObject(c1.commitSha), true, "buraco no histórico reenviado");
    assert.equal(await objects.hasObject(t1.commitSha), true, "ponta vazia reenviada");
    for (const [path, shas] of [["Nota.md", [c2.commitSha, c1.commitSha]], ["Tip.md", [t1.commitSha]]]) {
      const [branch] = await broken.listBranches(path);
      assert.deepEqual((await broken.getLog(branch.name ?? branch, 10)).map((c) => c.sha), shas);
    }
    await healthy.dispose();
    await broken.dispose();
  });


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

describe("tracked-files", () => {
  it("tracks only note extensions in the file name, not in folder names", () => {
    assert.equal(isTrackedNotePath("Nota.md"), true);
    assert.equal(isTrackedNotePath("pasta/Nota.MD"), true);
    assert.equal(isTrackedNotePath(".md"), true);
    assert.equal(isTrackedNotePath("imagem.png"), false);
    assert.equal(isTrackedNotePath("pasta.md/arquivo"), false);
    assert.equal(isTrackedNotePath("sem-extensao"), false);
  });
});

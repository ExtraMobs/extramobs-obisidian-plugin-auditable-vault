import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createNodeFsStorage,
  DiskGitEngine,
  gitCid,
  CID,
} from "./helpers/harness.mjs";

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

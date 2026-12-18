import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  DiskGitEngine,
  generateLocalDeviceIpns,
  SyncChainManager,
  AuditController,
  TimestampMergeReconciler,
  history,
} from "./helpers/harness.mjs";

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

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
  CID,
  generateLocalDeviceIpns,
  AuditController,
  buildLinearTimeline,
  history,
} from "./helpers/harness.mjs";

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

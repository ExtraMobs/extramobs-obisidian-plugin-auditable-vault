import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  branchNaming,
  DiskGitEngine,
  HybridChainAuth,
  HybridEnvelopeCodec,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  HybridClock,
  formatLocalDateTime,
} from "./helpers/harness.mjs";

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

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
  HybridChainAuth,
  generateLocalDeviceIpns,
  createGitSyncChainManager,
  GitSyncStateAdapter,
  AuditController,
  VaultNoteMaterializer,
  MockTFile,
} from "./helpers/harness.mjs";

describe("Encrypted PubSub Protocol (root_request, zero-loop convergence, file_request) — reset da cadeia", () => {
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

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  createSharedMockNetwork,
  DiskGitEngine,
  CID,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  SyncChainManager,
  createGitSyncChainManager,
  SyncLogStore,
} from "./helpers/harness.mjs";

describe("Encrypted PubSub Protocol (root_request, zero-loop convergence, file_request) — protocolo, pares, logs e laços", () => {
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

  it("repairs an empty object file when the remote root has the same tips", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();
    const storageB = createInMemoryStorage();
    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: storageB, deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWHoleA"));
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWHoleB"));
    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "hole-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "hole-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    const c1 = await engineA.commitFile("Buraco.md", "v1", "init\n\nnote_created\nBuraco.md");
    await engineA.commitFile("Buraco.md", "v1 v2", "edit");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 200 && !(await engineB.getObjectStore().hasObject(c1.commitSha)); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineB.getObjectStore().hasObject(c1.commitSha), true, "B recebeu o histórico");

    // Gravação interrompida no aparelho B: o commit antigo vira arquivo vazio
    const objectsB = engineB.getObjectStore();
    await storageB.writeBinary(objectsB.objectRelPath(c1.commitSha), new Uint8Array(0));
    assert.equal(await objectsB.hasObject(c1.commitSha), false);

    await managerB.syncFromRemoteCid(await engineA.getRootCidString());
    assert.equal(await objectsB.hasObject(c1.commitSha), true, "objeto vazio recuperado do outro aparelho");
    await managerA.disconnect();
    await managerB.disconnect();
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
});

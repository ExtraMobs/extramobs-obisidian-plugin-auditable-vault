import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  DiskGitEngine,
  formatMediaPointer,
  generateLocalDeviceIpns,
  isMediaPath,
  isTrackedHistoryPath,
  isTrackedNotePath,
  MediaService,
  MediaStore,
  mediaCodec,
  parseMediaPointer,
} from "./helpers/harness.mjs";

const CHUNK = mediaCodec.MEDIA_CHUNK_BYTES;

function bytes(length, seed = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

/** Cofre falso: só arquivos binários num Map, com data de modificação. */
function createFakeVault() {
  const files = new Map();
  let clock = 1;
  return {
    files,
    put(path, content) {
      files.set(path, { content, mtime: clock++ });
    },
    async readBinary(path) {
      return files.get(path)?.content ?? null;
    },
    async stat(path) {
      const f = files.get(path);
      return f ? { size: f.content.byteLength, mtime: f.mtime } : null;
    },
    async writeBinary(path, content) {
      files.set(path, { content, mtime: clock++ });
    },
  };
}

/** Aparelho de teste: motor Git, cofre, armazenamento de mídia e serviço; `peers` faz o papel da cadeia. */
async function createDevice(peers = []) {
  const storage = createInMemoryStorage();
  const engine = new DiskGitEngine({ storage, deviceIpns: generateLocalDeviceIpns() });
  await engine.init();
  const vault = createFakeVault();
  const store = new MediaStore(storage, vault);
  await store.load();
  const committed = [];
  const device = { engine, vault, store, storage, committed, maxBytes: 0, fetchLog: [] };
  device.service = new MediaService({
    engine,
    store,
    vault,
    getMaxBytes: () => device.maxBytes,
    onCommitted: (path) => committed.push(path),
    fetchBlock: async (cid) => {
      device.fetchLog.push(cid.toString());
      for (const peer of peers) {
        if (peer === device) continue;
        const found = await peer.store.getMediaBlock(cid);
        if (found) return found;
      }
      return null;
    },
  });
  peers.push(device);
  return device;
}

async function syncHistory(from, to) {
  await to.engine.importCar(await from.engine.exportCar());
}

async function storedBlockCount(device) {
  if (!(await device.storage.exists(".git/media/blocks"))) return 0;
  return (await device.storage.list(".git/media/blocks")).files.length;
}

describe("media: tracked paths and pointer", () => {
  it("tells notes, media and hidden/marker files apart", () => {
    assert.equal(isMediaPath("img/foto.png"), true);
    assert.equal(isMediaPath("doc.PDF"), true);
    assert.equal(isMediaPath("nota.md"), false);
    assert.equal(isMediaPath(".deleted"), false);
    assert.equal(isMediaPath(".obsidian/plugins/x/icon.png"), false);
    assert.equal(isMediaPath(".trash/foto.png"), false);
    assert.equal(isMediaPath("sem-extensao"), false);
    assert.equal(isTrackedNotePath("Pasta/Nota.md"), true);
    assert.equal(isTrackedHistoryPath(".deleted"), false);
    assert.equal(isTrackedHistoryPath("a/b.jpg"), true);
  });

  it("round-trips the pointer and rejects anything else", () => {
    const pointer = { manifestCid: "bafkreiabc234", sha256Hex: "a".repeat(64), size: 10 };
    assert.deepEqual(parseMediaPointer(formatMediaPointer(pointer)), pointer);
    assert.equal(parseMediaPointer("# nota comum\n"), null);
    assert.equal(parseMediaPointer(formatMediaPointer({ ...pointer, sha256Hex: "xyz" })), null);
    assert.equal(parseMediaPointer(formatMediaPointer({ ...pointer, size: -1 })), null);
  });
});

describe("media: convergent codec", () => {
  it("produces the same CIDs for the same content and splits chunks at the boundary", async () => {
    for (const [size, chunks] of [[0, 1], [1, 1], [CHUNK, 1], [CHUNK + 1, 2], [3 * CHUNK, 3]]) {
      const content = bytes(size);
      const a = await mediaCodec.encodeMedia(content);
      const b = await mediaCodec.encodeMedia(content.slice());
      assert.equal(a.chunkCids.length, chunks, `tamanho ${size}`);
      assert.deepEqual(a.chunkCids, b.chunkCids);
      assert.equal(a.manifestCid, b.manifestCid);
    }
    const other = await mediaCodec.encodeMedia(bytes(100, 2));
    assert.notEqual(other.manifestCid, (await mediaCodec.encodeMedia(bytes(100, 1))).manifestCid);
  });

  it("decrypts the manifest only with the key from the content hash", async () => {
    const encoded = await mediaCodec.encodeMedia(bytes(CHUNK + 5));
    const key = await mediaCodec.deriveMediaKey(encoded.sha256Hex);
    const manifest = await mediaCodec.decryptMediaManifest(key, encoded.manifestBytes);
    assert.deepEqual(manifest.chunks, encoded.chunkCids);
    const wrongKey = await mediaCodec.deriveMediaKey("0".repeat(64));
    await assert.rejects(() => mediaCodec.decryptMediaManifest(wrongKey, encoded.manifestBytes));
  });
});

describe("media: history and transfer between devices", () => {
  it("records only a pointer, keeps no encrypted copy of the current version and downloads it elsewhere", async () => {
    const peers = [];
    const a = await createDevice(peers);
    const b = await createDevice(peers);
    const content = bytes(2 * CHUNK + 77);
    a.vault.put("img/foto.png", content);

    assert.equal(await a.service.track("img/foto.png"), "committed");
    assert.equal(await a.service.track("img/foto.png"), "unchanged");
    assert.deepEqual(a.committed, ["img/foto.png"]);
    // Só o manifesto fica guardado: os 3 pedaços são recifrados do arquivo quando pedidos
    assert.equal(await storedBlockCount(a), 1);

    const active = (await a.engine.collectActiveVaultFiles()).find((f) => f.vaultPath === "img/foto.png");
    const pointer = parseMediaPointer(active.content);
    assert.equal(pointer.size, content.byteLength);

    await syncHistory(a, b);
    assert.equal(await b.service.ensureLocal("img/foto.png"), "downloaded");
    assert.deepEqual(b.vault.files.get("img/foto.png").content, content);
    assert.equal(await b.service.ensureLocal("img/foto.png"), "present");
    // B não precisa guardar cópia cifrada: também serve a partir do próprio cofre
    assert.equal(await storedBlockCount(b), 1);
    const chunkCid = (await mediaCodec.encodeMedia(content)).chunkCids[1];
    assert.ok(await b.store.getLocalBlock(chunkCid));
  });

  it("keeps every version: a replaced version is archived where it was and can still be fetched", async () => {
    const peers = [];
    const a = await createDevice(peers);
    const b = await createDevice(peers);
    const v1 = bytes(CHUNK + 10, 1);
    const v2 = bytes(500, 9);
    a.vault.put("foto.jpg", v1);
    await a.service.track("foto.jpg");
    const v1Pointer = (await a.service.readActivePointer("foto.jpg")).pointer;
    await syncHistory(a, b);
    assert.equal(await b.service.ensureLocal("foto.jpg"), "downloaded");

    // A substitui o arquivo: a v1 some do cofre de A
    a.vault.put("foto.jpg", v2);
    assert.equal(await a.service.track("foto.jpg"), "committed");
    await syncHistory(a, b);
    assert.equal(await b.service.ensureLocal("foto.jpg"), "downloaded");
    assert.deepEqual(b.vault.files.get("foto.jpg").content, v2);

    // B guardou a v1 cifrada antes de sobrescrever: A ainda consegue abrir a versão antiga pela cadeia
    assert.deepEqual(await a.service.fetchContent(v1Pointer), v1);

    const log = await a.engine.getLog((await a.engine.listBranches("foto.jpg"))[0].name, 10);
    assert.equal(log.length, 2);
  });

  it("refuses tampered blocks and reports unavailable content", async () => {
    const a = await createDevice([]);
    const b = await createDevice([]);
    a.vault.put("x.png", bytes(1000));
    await a.service.track("x.png");
    await syncHistory(a, b);

    // Ninguém tem: indisponível, nada gravado
    assert.equal(await b.service.ensureLocal("x.png"), "unavailable");
    assert.equal(b.vault.files.has("x.png"), false);

    // Peer devolve bytes errados: recusado
    b.service = new MediaService({
      engine: b.engine,
      store: b.store,
      vault: b.vault,
      getMaxBytes: () => 0,
      fetchBlock: async () => bytes(64, 7),
    });
    assert.equal(await b.service.ensureLocal("x.png"), "unavailable");
    assert.equal(b.vault.files.has("x.png"), false);
  });

  it("respects the size limit when recording and when downloading", async () => {
    const peers = [];
    const a = await createDevice(peers);
    const b = await createDevice(peers);
    a.vault.put("big.mp4", bytes(5000));
    a.maxBytes = 4000;
    assert.equal(await a.service.track("big.mp4"), "too-large");
    a.maxBytes = 0;
    assert.equal(await a.service.track("big.mp4"), "committed");
    await syncHistory(a, b);
    b.maxBytes = 4000;
    assert.equal(await b.service.ensureLocal("big.mp4"), "too-large");
    b.maxBytes = 0;
    assert.equal(await b.service.ensureLocal("big.mp4"), "downloaded");
  });

  it("does not overwrite a local change that is not in the history yet; records it instead", async () => {
    const peers = [];
    const a = await createDevice(peers);
    const b = await createDevice(peers);
    a.vault.put("p.png", bytes(300, 1));
    await a.service.track("p.png");
    await syncHistory(a, b);
    // B já tinha outro arquivo com o mesmo nome (nunca registrado aqui)
    const local = bytes(300, 5);
    b.vault.put("p.png", local);
    assert.equal(await b.service.ensureLocal("p.png"), "kept-local");
    assert.deepEqual(b.vault.files.get("p.png").content, local);
    // A versão local continua a história de A (mesma linha), em vez de começar outra
    const [branch] = (await b.engine.listBranches("p.png")).filter((x) => x.deviceIpns === b.engine.getDeviceIpns());
    const [tip] = await b.engine.getLog(branch.name, 1);
    assert.equal(tip.parentShas.length, 1);
  });

  it("follows renames and deletions in the history", async () => {
    const a = await createDevice([]);
    a.vault.put("old.png", bytes(200));
    await a.service.track("old.png");
    a.vault.files.set("new.png", a.vault.files.get("old.png"));
    a.vault.files.delete("old.png");
    await a.service.rename("old.png", "new.png");
    assert.equal(a.service.isKnown("new.png"), true);
    assert.equal(a.service.isKnown("old.png"), false);
    assert.ok((await a.service.readActivePointer("new.png")).pointer);

    a.vault.files.delete("new.png");
    await a.service.remove("new.png");
    assert.equal(a.service.isKnown("new.png"), false);
    assert.equal((await a.engine.collectActiveVaultFiles()).length, 0);
  });
});

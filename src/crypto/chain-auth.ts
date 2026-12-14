import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const HYBRID_SIG_ALG = "ed25519+ml-dsa-65" as const;

export interface RepoRootHybridSignature {
  alg: typeof HYBRID_SIG_ALG;
  ed25519PubKey: Uint8Array;
  mlDsaPubKey: Uint8Array;
  ed25519Sig: Uint8Array;
  mlDsaSig: Uint8Array;
}

export interface IRootSigner {
  signPayload(payload: Uint8Array): Promise<RepoRootHybridSignature> | RepoRootHybridSignature;
}

export interface IRootVerifier {
  verifyPayload(
    payload: Uint8Array,
    signature: RepoRootHybridSignature
  ): Promise<boolean> | boolean;
}

export interface SerializedChainCredentials {
  ed25519SeedHex: string;
  mlDsaSeedHex: string;
}

const UTF8_ENCODER = new TextEncoder();
const PBKDF2_ITERATIONS = 210_000;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error("Seed hexadecimal inválida.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Deriva deterministicamente os seeds de 32 bytes para Ed25519 e ML-DSA-65
 * a partir da senha da cadeia e do tópico usando Web Crypto `PBKDF2-SHA256`.
 */
export async function deriveHybridChainSeeds(
  password: string,
  topic: string
): Promise<{ ed25519Seed: Uint8Array; mlDsaSeed: Uint8Array }> {
  const normalizedTopic = topic.trim();
  if (!password) {
    throw new Error("A senha da Sync Chain não pode ser vazia.");
  }
  if (!normalizedTopic) {
    throw new Error("O tópico da Sync Chain não pode ser vazio.");
  }

  const keyMaterial = await globalThis.crypto.subtle.importKey(
    "raw",
    UTF8_ENCODER.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const salt = UTF8_ENCODER.encode(`extramobs-chain:${normalizedTopic}`);
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    512
  );

  const raw = new Uint8Array(bits);
  return {
    ed25519Seed: raw.slice(0, 32),
    mlDsaSeed: raw.slice(32, 64),
  };
}

/**
 * Gera um identificador IPNS curto, único e seguro para uso como prefixo de branch Git (`k51...`).
 */
export function generateLocalDeviceIpns(): string {
  const randomSeed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(randomSeed);
  const { publicKey } = ed25519.keygen(randomSeed);
  return `k51${bytesToHex(publicKey).slice(0, 36)}`;
}

/**
 * Autenticador híbrido pós-quântico (`Ed25519 + ML-DSA-65`) da Sync Chain.
 * Protege anúncios no GossipSub assinando e verificando todo o `RepoRoot` (`dag-cbor`).
 */
export class HybridChainAuth implements IRootSigner, IRootVerifier {
  private readonly ed25519Seed: Uint8Array;
  private readonly mlDsaSeed: Uint8Array;
  private readonly ed25519SecretKey: Uint8Array;
  private readonly ed25519PublicKey: Uint8Array;
  private readonly mlDsaSecretKey: Uint8Array;
  private readonly mlDsaPublicKey: Uint8Array;

  private constructor(ed25519Seed: Uint8Array, mlDsaSeed: Uint8Array) {
    this.ed25519Seed = new Uint8Array(ed25519Seed);
    this.mlDsaSeed = new Uint8Array(mlDsaSeed);

    const edKeys = ed25519.keygen(this.ed25519Seed);
    this.ed25519SecretKey = edKeys.secretKey;
    this.ed25519PublicKey = edKeys.publicKey;

    const pqKeys = ml_dsa65.keygen(this.mlDsaSeed);
    this.mlDsaSecretKey = pqKeys.secretKey;
    this.mlDsaPublicKey = pqKeys.publicKey;
  }

  static async fromPassword(password: string, topic: string): Promise<HybridChainAuth> {
    const { ed25519Seed, mlDsaSeed } = await deriveHybridChainSeeds(password, topic);
    return new HybridChainAuth(ed25519Seed, mlDsaSeed);
  }

  static fromSerializedCredentials(creds: SerializedChainCredentials): HybridChainAuth {
    const edSeed = hexToBytes(creds.ed25519SeedHex);
    const pqSeed = hexToBytes(creds.mlDsaSeedHex);
    if (edSeed.byteLength !== 32 || pqSeed.byteLength !== 32) {
      throw new Error("Credenciais serializadas inválidas.");
    }
    return new HybridChainAuth(edSeed, pqSeed);
  }

  exportCredentials(): SerializedChainCredentials {
    return {
      ed25519SeedHex: bytesToHex(this.ed25519Seed),
      mlDsaSeedHex: bytesToHex(this.mlDsaSeed),
    };
  }

  getPublicKeys(): { ed25519PubKey: Uint8Array; mlDsaPubKey: Uint8Array } {
    return {
      ed25519PubKey: new Uint8Array(this.ed25519PublicKey),
      mlDsaPubKey: new Uint8Array(this.mlDsaPublicKey),
    };
  }

  /**
   * Retorna o fingerprint SHA-256 (base64url, 43 chars) da chave pública híbrida (Ed25519 + ML-DSA-65).
   * Identifica a cadeia de forma única e compacta no convite e no protocolo SYNC_REQUEST.
   */
  async getPublicKeyFingerprint(): Promise<string> {
    const combined = new Uint8Array(
      this.ed25519PublicKey.byteLength + this.mlDsaPublicKey.byteLength
    );
    combined.set(this.ed25519PublicKey, 0);
    combined.set(this.mlDsaPublicKey, this.ed25519PublicKey.byteLength);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", combined);
    return toBase64Url(new Uint8Array(digest));
  }

  /**
   * Retorna cópia da seed Ed25519 (32 bytes) derivada da cadeia para roteamento IPNS determinístico.
   */
  getEd25519Seed(): Uint8Array {
    return new Uint8Array(this.ed25519Seed);
  }

  signPayload(payload: Uint8Array): RepoRootHybridSignature {
    return {
      alg: HYBRID_SIG_ALG,
      ed25519PubKey: new Uint8Array(this.ed25519PublicKey),
      mlDsaPubKey: new Uint8Array(this.mlDsaPublicKey),
      ed25519Sig: ed25519.sign(payload, this.ed25519SecretKey),
      mlDsaSig: ml_dsa65.sign(payload, this.mlDsaSecretKey),
    };
  }

  verifyPayload(payload: Uint8Array, signature: RepoRootHybridSignature): boolean {
    if (!signature || signature.alg !== HYBRID_SIG_ALG) {
      return false;
    }
    if (
      !constantTimeBytesEqual(signature.ed25519PubKey, this.ed25519PublicKey) ||
      !constantTimeBytesEqual(signature.mlDsaPubKey, this.mlDsaPublicKey)
    ) {
      return false;
    }

    try {
      const edOk = ed25519.verify(signature.ed25519Sig, payload, this.ed25519PublicKey);
      if (!edOk) return false;
      return ml_dsa65.verify(signature.mlDsaSig, payload, this.mlDsaPublicKey);
    } catch {
      return false;
    }
  }
}

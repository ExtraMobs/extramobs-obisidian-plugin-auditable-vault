import {
  fromBase64,
  randomHex,
  toBase64,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "../core/encoding";
import type { HybridClock } from "../core/hybrid-clock";
import type { HybridChainAuth, RepoRootHybridSignature } from "../crypto/chain-auth";
import type { SecurePubSubEnvelope, SerializedHybridSignature } from "./sync-transport";

export type PubSubMessageBody =
  | {
      type: "root_request";
      requestId: string;
      senderIpns: string;
      deviceName: string;
      knownRootCid: string | null;
    }
  | {
      type: "root_response";
      requestId: string;
      targetIpns: string;
      senderIpns: string;
      deviceName: string;
      status: "ok" | "empty" | "error";
      rootCid: string | null;
      errorMessage?: string;
    }
  | {
      type: "root_announce";
      rootCid: string;
      senderIpns: string;
      deviceName: string;
    }
  | {
      type: "file_request";
      requestId: string;
      senderIpns: string;
      deviceName: string;
      filePath: string;
      renameHistory: string[];
      branchCid: string | null;
    }
  | {
      type: "file_response";
      requestId: string;
      targetIpns: string;
      senderIpns: string;
      deviceName: string;
      filePath: string;
      branchName: string;
      branchCid: string;
      rootCid: string | null;
    }
  | {
      type: "peer_removed";
      targetIpns: string;
      removedAt: number;
      senderIpns: string;
      deviceName: string;
    }
  | {
      type: "peer_removed_ack";
      targetIpns: string;
      removedAt: number;
      senderIpns: string;
      deviceName: string;
      alreadyApplied: boolean;
    }
  | {
      type: "repo_reset";
      resetId: string;
      resetAt: number;
      clearVault: boolean;
      senderIpns: string;
      deviceName: string;
    }
  | {
      type: "repo_reset_ack";
      resetId: string;
      resetAt: number;
      clearVault: boolean;
      senderIpns: string;
      deviceName: string;
      alreadyApplied: boolean;
    };

export type OpenEnvelopeResult =
  | { ok: true; body: PubSubMessageBody }
  | { ok: false; reason: string };

/**
 * Contrato extensível de empacotamento seguro do PubSub (DIP):
 * permite trocar ou estender cifra, assinatura e janela anti-replay sem acoplar o `SyncChainManager`.
 */
export interface IEnvelopeCodec {
  seal(body: PubSubMessageBody): Promise<SecurePubSubEnvelope>;
  open(envelope: SecurePubSubEnvelope): Promise<OpenEnvelopeResult>;
  reset(): void;
}

const NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_NONCES = 2000;

function serializeSignature(sig: RepoRootHybridSignature): SerializedHybridSignature {
  return {
    alg: sig.alg,
    ed25519PubKeyB64: toBase64(sig.ed25519PubKey),
    mlDsaPubKeyB64: toBase64(sig.mlDsaPubKey),
    ed25519SigB64: toBase64(sig.ed25519Sig),
    mlDsaSigB64: toBase64(sig.mlDsaSig),
  };
}

function deserializeSignature(sig: SerializedHybridSignature): RepoRootHybridSignature {
  return {
    alg: sig.alg as RepoRootHybridSignature["alg"],
    ed25519PubKey: fromBase64(sig.ed25519PubKeyB64),
    mlDsaPubKey: fromBase64(sig.mlDsaPubKeyB64),
    ed25519Sig: fromBase64(sig.ed25519SigB64),
    mlDsaSig: fromBase64(sig.mlDsaSigB64),
  };
}

function buildEnvelopeSigPayload(
  chainFingerprint: string,
  timestamp: number,
  nonce: string,
  ivB64: string,
  ciphertextB64: string
): Uint8Array {
  return UTF8_ENCODER.encode(
    `envelope|v1|${chainFingerprint}|${timestamp}|${nonce}|${ivB64}|${ciphertextB64}`
  );
}

/**
 * Codec padrão da Sync Chain: `AES-256-GCM` + assinatura híbrida `Ed25519 + ML-DSA-65`
 * + proteção anti-replay por cache limitado de `nonce` (TTL `10 min`, máx `2000` entradas).
 */
export class HybridEnvelopeCodec implements IEnvelopeCodec {
  private readonly seenNonces = new Map<string, number>();

  constructor(
    private readonly auth: HybridChainAuth,
    private readonly chainFingerprint: string,
    private readonly clock?: HybridClock
  ) {}

  reset(): void {
    this.seenNonces.clear();
  }

  async seal(body: PubSubMessageBody): Promise<SecurePubSubEnvelope> {
    const timestamp = this.clock ? this.clock.now() : Date.now();
    const nonce = randomHex(16);
    const plaintext = UTF8_ENCODER.encode(JSON.stringify(body));
    const { iv, ciphertext } = await this.auth.encryptEnvelopePayload(plaintext);
    const ivB64 = toBase64(iv);
    const ciphertextB64 = toBase64(ciphertext);
    const sigPayload = buildEnvelopeSigPayload(
      this.chainFingerprint,
      timestamp,
      nonce,
      ivB64,
      ciphertextB64
    );
    const sig = await this.auth.signPayload(sigPayload);
    return {
      v: 1,
      chainFingerprint: this.chainFingerprint,
      timestamp,
      nonce,
      ivB64,
      ciphertextB64,
      signature: serializeSignature(sig),
    };
  }

  async open(envelope: SecurePubSubEnvelope): Promise<OpenEnvelopeResult> {
    if (envelope.v !== 1 || envelope.chainFingerprint !== this.chainFingerprint) {
      return {
        ok: false,
        reason: "Envelope PubSub com fingerprint ou versão incompatível.",
      };
    }

    const now = Date.now();
    for (const [seen, seenAt] of this.seenNonces.entries()) {
      if (now - seenAt > NONCE_TTL_MS) {
        this.seenNonces.delete(seen);
      }
    }
    if (this.seenNonces.has(envelope.nonce)) {
      return {
        ok: false,
        reason: "Envelope PubSub com nonce repetido (replay).",
      };
    }

    try {
      const sigPayload = buildEnvelopeSigPayload(
        envelope.chainFingerprint,
        envelope.timestamp,
        envelope.nonce,
        envelope.ivB64,
        envelope.ciphertextB64
      );
      const sig = deserializeSignature(envelope.signature);
      const valid = await this.auth.verifyPayload(sigPayload, sig);
      if (!valid) {
        return {
          ok: false,
          reason: "Envelope PubSub com assinatura híbrida inválida.",
        };
      }

      const plaintext = await this.auth.decryptEnvelopePayload(
        fromBase64(envelope.ivB64),
        fromBase64(envelope.ciphertextB64)
      );
      this.seenNonces.set(envelope.nonce, now);
      this.clock?.observe(envelope.timestamp);
      while (this.seenNonces.size > MAX_SEEN_NONCES) {
        const oldest = this.seenNonces.keys().next().value;
        if (!oldest) break;
        this.seenNonces.delete(oldest);
      }
      return {
        ok: true,
        body: JSON.parse(UTF8_DECODER.decode(plaintext)) as PubSubMessageBody,
      };
    } catch {
      return {
        ok: false,
        reason: "Falha ao decifrar ou validar envelope PubSub.",
      };
    }
  }
}

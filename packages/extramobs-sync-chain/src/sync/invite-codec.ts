import { HybridChainAuth } from "../crypto/chain-auth";

export const DEFAULT_SYNC_TOPIC = "obsidian-vault";

const INVITE_PREFIX = "extramobs-sync://";
const ALT_INVITE_PREFIX = "extramobs://";

export type SyncChainInvite =
  | {
      version: 3;
      encryptedPayloadHex: string;
      topic: string;
    }
  | {
      version: 2;
      chainFingerprint: string;
      topic: string;
    };

export async function formatInviteCode(
  auth: HybridChainAuth,
  chainFingerprint: string,
  topic: string
): Promise<string> {
  const payload = auth.getChainSaltHex()
    ? await auth.encryptInvitePayload(chainFingerprint)
    : chainFingerprint;
  if (topic === DEFAULT_SYNC_TOPIC) {
    return `${INVITE_PREFIX}${payload}`;
  }
  return `${INVITE_PREFIX}${payload}@${encodeURIComponent(topic)}`;
}

export function parseInviteCode(raw: string): SyncChainInvite {
  const trimmed = raw.trim();
  const body = trimmed.startsWith(INVITE_PREFIX)
    ? trimmed.slice(INVITE_PREFIX.length)
    : trimmed.startsWith(ALT_INVITE_PREFIX)
      ? trimmed.slice(ALT_INVITE_PREFIX.length)
      : trimmed;
  if (!body) {
    throw new Error("Código de convite da cadeia de sincronização inválido.");
  }

  const atIdx = body.indexOf("@");
  const hexPart = (atIdx >= 0 ? body.slice(0, atIdx) : body).trim().toLowerCase();
  const rawTopic = atIdx >= 0 ? body.slice(atIdx + 1).trim() : "";
  let topic = DEFAULT_SYNC_TOPIC;
  if (rawTopic) {
    try {
      topic = decodeURIComponent(rawTopic).trim();
    } catch {
      topic = "";
    }
  }
  if (!topic) {
    throw new Error("Canal do convite inválido.");
  }

  if (/^[0-9a-f]{152}$/.test(hexPart)) {
    return {
      version: 3,
      encryptedPayloadHex: hexPart,
      topic,
    };
  }

  if (/^[0-9a-f]{64}$/.test(hexPart)) {
    return {
      version: 2,
      chainFingerprint: hexPart,
      topic,
    };
  }

  throw new Error(
    "Código de convite inválido. Use o formato extramobs-sync://<dados> gerado por um dispositivo atualizado."
  );
}

export async function decryptInvite(
  invite: SyncChainInvite,
  password: string
): Promise<{ chainSaltHex?: string; chainFingerprint: string }> {
  if (invite.version === 3) {
    return HybridChainAuth.decryptInvitePayload(
      invite.encryptedPayloadHex,
      password,
      invite.topic
    );
  }
  return { chainFingerprint: invite.chainFingerprint };
}

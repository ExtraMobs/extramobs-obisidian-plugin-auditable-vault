import type { PubSubMessageBody } from "./envelope-codec";

/** Nome do aparelho que enviou a mensagem, ou o começo do IPNS quando não há nome. */
export function senderDisplayName(body: { deviceName?: string; senderIpns: string }): string {
  return body.deviceName || body.senderIpns.slice(0, 12);
}

/** Resumo legível de uma mensagem da cadeia para os logs. */
export function summarizeMessage(body: PubSubMessageBody): { summary: string; details?: string } {
  const sender = senderDisplayName(body);
  switch (body.type) {
    case "root_announce":
      return { summary: `Anúncio de raiz (${sender})`, details: `CID: ${body.rootCid}` };
    case "root_request":
      return {
        summary: `Pedido de raiz (${sender})`,
        details: body.knownRootCid ? `Conhecido: ${body.knownRootCid}` : undefined,
      };
    case "root_response":
      return {
        summary: `Resposta de raiz: ${body.status} (${sender})`,
        details: body.rootCid ? `CID: ${body.rootCid}` : body.errorMessage || undefined,
      };
    case "file_request":
      return {
        summary: `Pedido de nota: ${body.filePath}`,
        details: body.branchCid ? `Branch CID: ${body.branchCid}` : undefined,
      };
    case "file_response":
      return { summary: `Resposta de nota: ${body.filePath}`, details: `Branch CID: ${body.branchCid}` };
    case "peer_removed":
      return { summary: `Remoção de dispositivo: ${body.targetIpns.slice(0, 16)}...`, details: `Por: ${sender}` };
    case "peer_removed_ack":
      return {
        summary: `Confirmação de remoção (${sender})`,
        details: `Alvo: ${body.targetIpns.slice(0, 16)}... · já aplicado: ${body.alreadyApplied ? "sim" : "não"}`,
      };
    case "repo_reset":
      return {
        summary: `Reset de repositório (${sender})`,
        details: body.clearVault
          ? `Limpar auditoria e notas do vault · id: ${body.resetId}`
          : `Limpar apenas auditoria · id: ${body.resetId}`,
      };
    case "repo_reset_ack":
      return {
        summary: `Confirmação de reset (${sender})`,
        details: `id: ${body.resetId} · vault: ${body.clearVault ? "sim" : "não"} · já aplicado: ${body.alreadyApplied ? "sim" : "não"}`,
      };
  }
}

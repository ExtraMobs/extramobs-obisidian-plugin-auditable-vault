# Changelog

Todas as mudanças notáveis deste projeto serão documentadas neste arquivo.

## [0.0.8] - 2026-12-20

### Adicionado
- **Sincronização de mídias** (imagens, PDFs, áudio…) citadas nas notas com `![[...]]` ou link. Arquivos que nenhuma nota cita ficam de fora.
  - O histórico guarda só um ponteiro de cada versão, como o Git LFS; o conteúdo viaja cifrado entre os aparelhos da cadeia, em pedaços conferidos pelo hash.
  - Por padrão a mídia é baixada ao abrir a nota que a cita, na ordem em que aparece. Há um modo automático que baixa todas (útil num computador que guarda tudo).
  - Sem limite de tamanho por padrão; dá para configurar um limite em MB.
  - A versão atual não ocupa espaço extra: é cifrada na hora a partir do arquivo do cofre. Versões substituídas ou apagadas por outro aparelho ficam guardadas cifradas, e qualquer aparelho da cadeia pode pedi-las.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.7...0.0.8

## [0.0.7] - 2026-12-18

### Corrigido
- **Notas que já existiam antes do plugin não sincronizavam** até serem abertas. Ao abrir o cofre, o plugin agora dá histórico a toda nota que ainda não tem, antes de conectar a cadeia.
- **Mudanças feitas fora do Obsidian se perdiam.** Uma nota alterada com o app fechado ou por outro programa não entrava no histórico, e a próxima edição vinda de outro aparelho a sobrescrevia sem registro. Agora ela é registrada como chegada externa ao abrir o cofre e, com o app aberto, sempre que muda fora do editor.
- **Nota que nunca terminava de sincronizar.** Se a gravação de um objeto do histórico fosse interrompida (o Android suspende ou fecha o app com frequência), ficava um arquivo vazio que o plugin tratava como presente. O outro aparelho nunca reenviava esse objeto e a nota não aparecia. Agora um objeto vazio ou corrompido conta como ausente: ele é pedido de novo e regravado, mesmo quando os dois aparelhos já estão com o mesmo estado.
- **Plugin não iniciava ao reabrir o app depois de ativar a cadeia.** A raiz do repositório fica cifrada em disco, e o motor tentava lê-la antes de a cadeia ser desbloqueada. Agora ele inicia normalmente, mantém a raiz cifrada intacta até o desbloqueio e só então a atualiza, sem perder a lista de aparelhos nem o reset.
- **Obsidian Sync detectado sem estar em uso.** O plugin núcleo Sync vem ligado por padrão; agora só conta como outro sincronizador quando está vinculado a um cofre remoto. Antes, notas novas com texto eram marcadas como chegada externa.

### Alterado
- **Código reorganizado em módulos de responsabilidade única**, preparando a sincronização de mídias. Sem mudança de comportamento esperada.
  - `main.ts` passou a só montar e ligar o plugin; persistência, eventos, comandos e serviços ficam em `src/plugin/`.
  - Configurações: o modelo fica separado da tela, e cada seção tem o próprio arquivo.
  - A sincronização foi dividida em agendador de publicações, fluxo de entrada por convite e orquestrador.
  - As mensagens da cadeia passam por uma tabela de handlers, um por tipo de mensagem.
  - Uma regra única define quais arquivos têm histórico (`src/vault/tracked-files.ts`).
- Mensagens da cadeia enviadas pelo próprio aparelho são ignoradas de forma uniforme.
- Testes divididos por área.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.6...0.0.7

## [0.0.6] - 2026-12-18

### Adicionado
- **Relógio lógico híbrido (HLC)**: o horário de commits e mensagens de sincronização é o relógio do aparelho mais um deslocamento que só cresce, ajustado ao horário mais adiantado visto nas mensagens assinadas da grade (limite de +24h).
  - Um aparelho com o relógio atrasado passa a gravar suas edições depois do que já recebeu, e não perde mais o "vence o mais recente" por causa da hora errada.
  - O horário nunca volta para trás, mesmo se o sistema corrigir a hora, e é salvo por aparelho.

### Alterado
- **Horários gravados sempre em UTC+0**: commits são gravados com fuso `+0000`, e o nome de arquivamento de notas excluídas também usa UTC.
- As telas (histórico, última atividade dos aparelhos e logs) convertem os horários para o fuso local do aparelho, sempre no formato `DD/MM/AAAA HH:mm[:ss]`.
- Formato dos commits e das mensagens inalterado: compatível com aparelhos na 0.0.5 e com o histórico existente.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.5...0.0.6

## [0.0.5] - 2026-12-18

### Adicionado
- **Convivência com outros sincronizadores** (Obsidian Sync, Syncthing, iCloud, Dropbox, OneDrive, Google Drive, Git), sem desativar nenhum: com outro sincronizador ativo, a cadeia P2P leva só o histórico e as notas ficam com o sincronizador externo. Configuração por dispositivo **Outro sincronizador de notas** (`auto`/`on`/`off`), com detecção automática.
  - Alterações trazidas pelo sincronizador externo viram um commit **externo**. Quando o histórico original chega, esse commit é absorvido e a linha do tempo mostra uma única edição, do autor real.
  - Um aparelho com os dois sincronizadores repassa as alterações para os demais da grade.
  - **Recomendado: use apenas uma forma de sincronização.** Combinar várias pode gerar conflitos.

### Alterado
- Identidade e segredos do dispositivo saem do `data.json` e passam a ficar no armazenamento local do Obsidian, com migração automática. `minAppVersion` passa a ser **1.8.7**.
- Exclusões remotas e o reset com limpeza do vault agora usam a lixeira.
- Removido o modo de sincronização sem cifra.

### Corrigido
- Reset antigo da cadeia não é mais reaplicado em um dispositivo que entrou depois.
- Editar ao mesmo tempo que chega uma sincronização não desfaz mais o merge.
- Uma edição comum recebida não percorre mais o histórico do vault inteiro.
- Reabrir uma nota antes de ela ser salva não gera mais uma alteração externa falsa.
- Convite malformado mostra "Canal do convite inválido." em vez de um erro técnico.
- Logs de sincronização ficam numa pasta por dispositivo.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.4...0.0.5

## [0.0.4] - 2026-12-15

### Adicionado
- **Criptografia cifrada ponta a ponta (`AES-256-GCM`)**:
  - Blocos `dag-cbor` armazenados em disco cifrados via `AesGcmBlockTransform` (`EMENC1` + IV aleatório de 12 bytes + tag GCM de 16 bytes) com derivação dedicada por domínio (`extramobs-block-enc:`), mantendo leitura retrocompatível de blocos legados.
  - Protocolos RPC diretos cifrados (`/extramobs/block/2.0.0` e `/extramobs/car/2.0.0`) com `IWireCipher` (`extramobs-wire-enc:`), `AAD` vinculada ao `chainFingerprint`/protocolo/direção e envio em chunks de 64 KB para Circuit Relay v2.
  - Isolamento estrito do Bitswap público: quando a cadeia cifrada está ativa, o nó Helia usa blockstore fechado (`createClosedHeliaBlockstore`) e desabilita o fallback em claro.
  - Registros IPNS públicos (presença multiaddr e ponteiro `ROOT_CID`) cifrados com `AES-256-GCM` + `AAD` antes de serem publicados no `delegated-ipfs.dev`.

### Corrigido
- Sanitização de refs Git em `sanitizePathForRef` bloqueando `..` e `@{` (evitando refs quebradas como `Nota de teste..md`).
- Limite de tamanho no cache `seenNonces` do `HybridEnvelopeCodec` (`MAX_SEEN_NONCES = 2000`), nos mapas de peers/descoberta do `HeliaP2pTransport` e no cache de atividade do `SyncOrchestrator`.
- Trava contra sobreposição de rodadas de descoberta em `HeliaP2pTransport.runChannelDiscovery`, rejeição explícita de payloads acima de `maxBytes` em `readStreamBytes`, cache de `CryptoKey` em `HybridChainAuth` e tratamento de erro no listener `onEnvelope`.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.3...0.0.4

## [0.0.3] - 2026-12-14

### Adicionado
- **Sincronização P2P em cadeia (Helia / libp2p)**: sincronização descentralizada entre desktop e mobile usando GossipSub (`runOnLimitedConnection`), Bitswap, protocolos diretos (`/extramobs/car/1.0.0` e `/extramobs/block/1.0.0`), relay público WebSocket/WebRTC e resolução IPNS via `delegated-ipfs.dev`.
- **Criptografia pós-quântica híbrida e KDF forte**: assinatura híbrida determinística `Ed25519 + ML-DSA-65` no `RepoRoot` (gerando o mesmo `CID` byte-a-byte entre dispositivos sincronizados), derivação com salt aleatório de 128 bits (`PBKDF2-SHA256`, 600.000 iterações) e convites v3 cifrados com `AES-256-GCM` (`extramobs-sync://<payload>`).
- **Protocolo PubSub envelopado e sincronização reativa por arquivo**: todas as mensagens GossipSub (`root_request`/`root_response`, `root_announce`, `file_request`/`file_response`) trafegam cifradas com `AES-256-GCM` + assinatura híbrida e anti-replay, com convergência bidirecional sem loop e gatilhos reativos ao abrir notas, voltar ao app, editar ao vivo ou reconectar à rede (incluindo rastreamento de renomeação/movimentação via `renameHistory` e `branchCid`).
- **Fluxo completo na UI**: criação e ingresso em cadeias via modal dedicado, lista de dispositivos conectados com última atividade (`lastActiveAt`) e botão para remover IPNS fantasmas (propagado a todos os nós com saída automática do dispositivo removido e reingresso permitido se reativado), opção de lembrar credencial, barra de progresso ao sincronizar e opção de continuar em segundo plano.
- **Publicação em tempo real, exclusão propagada e merge automático de conflitos**: fechamento automático do grupo após 1,5s de pausa na digitação com publicação imediata no PubSub (sem `--amend` após envio), propagação bidirecional de exclusão de notas preservando histórico `deleted-*`, rebase automático sem conflito e commit de merge de 2 pais (`merge / conflict_merged`) para edições divergentes entre dispositivos mantendo a mais recente e exibindo a união das bifurcações no grafo.
- **Logs locais da cadeia de sincronização (paginados)**: novo botão **Ver logs** na seção **Avançado** abrindo modal paginado sob demanda com todas as operações da cadeia nos últimos 7 dias, armazenados localmente em chunks JSONL (`sync-logs/`).

### Corrigido
- Validação rigorosa da senha privada contra `chainFingerprint` e assinatura do `RepoRoot` local ao desbloquear a cadeia.
- Convergência bidirecional sem ping-pong ao receber blocos remotos e silenciamento de notificações quando não há alterações no vault.
- Compatibilidade com `interface-blockstore@5` (`AsyncGenerator`) no `GitIpldBlockstore`.
- Exclusão de notas pelo dispositivo recebedor (mesmo sem edições locais prévias), limpeza de refs de outros peers ao excluir, respeito a `isSuppressed` nos hooks `create`/`delete` e aplicação de exclusões na importação manual `.car`.
- Loop infinito de bifurcações entre dispositivos após edições divergentes na mesma ref (deduplicação automática de branches idênticas, ordenação determinística na bifurcação e cooldown para CIDs antigos descobertos via DHT/IPNS).
- Propagação completa de renomeações de notas e reconciliação em 2 fases com replay cronológico topológico por hash (`chronological-replay.ts`), evitando a ressurreição do caminho antigo e conciliando edições offline concorrentes e colisões cruzadas (`A -> B` seguido de `C -> A`).

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.2...0.0.3

## [0.0.2] - 2026-12-13

### Adicionado
- **Camada IPLD compatível com Git**: `GitIpldBlockstore`, `IpldRepoBridge` e suporte a exportação/importação de arquivos `.car` (Content Addressable aRchives) com seletor nativo de pasta/arquivo no sistema operacional.
- **Compatibilidade Mobile**: suporte a dispositivos móveis (`isDesktopOnly: false`) mantendo compatibilidade com BRAT.

**Full Changelog**: https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault/compare/0.0.1...0.0.2

## [0.0.1] - 2026-12-09

### Adicionado
- Versão inicial do plugin com histórico auditável via Git em disco (`isomorphic-git` + adapter para Obsidian), visualização de grafo/histórico e configurações básicas de autor e commits.

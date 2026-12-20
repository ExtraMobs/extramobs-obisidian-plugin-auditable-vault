# AGENTS.md

## Objetivo do plugin
Plugin de arquivamento e auditoria robusto para o Obsidian com versionamento inteligente baseado em Git.

### Arquitetura acordada
- **Motor Git**: `DiskGitEngine` em TypeScript puro (100% em disco, sem `wasm-git` e sem espelho em RAM/`MEMFS`), gravando `.git/objects/` e `.git/refs/heads/` diretamente via `IBinaryStorageAdapter` + `fflate` + Web Crypto (`SHA-1`).
- **Plataforma**: Multiplataforma — Desktop e Mobile (`isDesktopOnly: false`), usando `this.app.vault.adapter` (`ObsidianVaultStorageAdapter`), `fflate`, `multiformats` e `@ipld/dag-cbor` sem dependências de Node.js em `src/`.
- **Camada IPLD com Armazenamento Único (`src/ipld/`)**: compartilha exatamente os mesmos objetos em `.git/objects/` usando o codec oficial `git-raw` (`0x78`) + bloco raiz determinístico `RepoRoot` (`dag-cbor`, `0x71`) em `.git/ipld/ROOT_CID`, com `GitIpldBlockstore` (interface Helia), exportação/importação **CAR v1** (full e delta), merge seguro de refs divergentes e Git Remote Helper (`tools/git-remote-extramobs-ipld.mjs`).
- **Repositório único oculto**: `.obsidian/plugins/<id>/audit-repo/` (não interfere em um eventual `.git` do vault).
- **Isolamento por arquivo (branch órfã)**: cada nota `.md` possui sua própria árvore de histórico como branch órfã, contendo o caminho relativo real do arquivo dentro do commit.
- **Nomenclatura de branches**: `<ipns-do-dispositivo>/<caminho-relativo-sanitizado>/<numero-sequencial-de-bifurcacao>` (ex.: `k51.../Pasta/Nota.md/1`, mantendo leitura retrocompatível para branches legadas sem `<ipns>/`). O mapa `peers[]` no `RepoRoot` associa cada `ipnsKey` ao `deviceName` legível e o modal prioriza o dispositivo atual.
- **Ponteiro de edição como branch**: cada arquivo rastreado mantém uma branch `edit_<nome_da_branch>` (ex.: `edit_Pasta/Nota.md/1`) apontando para o commit ativo atual em commit, amend, `Ctrl+Z`, `Ctrl+Y`, checkout e bifurcação, permitindo recuperar o ponteiro diretamente do Git.
- **Gatilho de versionamento**: 100% reativo — fila sequencial com *coalescing* e `--amend` em tempo real a cada edição enquanto o grupo de undo do editor CodeMirror 6 estiver aberto; ao fechar o grupo (`undoDepth` aumenta, troca de nota, `blur`, `onunload` ou `Ctrl+Z`), o commit é selado sem uso de timers.
- **Gravação direta em disco**: objetos Git imutáveis já gravados não são reescritos e não ficam espelhados em RAM.
- **`Ctrl+Z` / `Ctrl+Y` e bifurcação**: o plugin **não substitui** os atalhos nativos do editor (preservando cursor e seleção originais do CodeMirror 6); ele observa reativamente as transações `undo`/`redo` nativas para sincronizar o ponteiro `activeCommitSha` e `edit_<nome_da_branch>`. As branches de ponta anteriores permanecem intactas (protegidas contra reflog/GC) e qualquer nova edição a partir de um commit anterior cria automaticamente uma nova branch de ponta `<caminho>/<N+1>`. O modal de histórico é acessível via atalho mapeável (`Ctrl+Shift+H`) ou menu de contexto na aba do arquivo (`file-menu`), oferecendo Checkout para qualquer ponto.
- **Renomeação, movimentação e exclusão (auditoria imutável)**:
  - Renomear/mover: as branches antigas permanecem congeladas; cria-se uma nova branch no novo caminho tendo o último commit do caminho antigo como pai.
  - Excluir: registra um commit final removendo o arquivo e arquiva todas as branches do caminho sob o prefixo `deleted-<timestamp>-<nome_da_branch>`, permitindo que um novo arquivo com o mesmo nome comece uma branch órfã limpa.
- **Convivência com sincronizadores externos (iCloud, Syncthing, Obsidian Sync…)**: nunca desativar nem alterar outro serviço. Por dispositivo (`externalFileSync`: `auto` por detecção | `on` | `off`, guardado no `localStorage`), quando há outro serviço a cadeia P2P aplica só o histórico (não grava nem apaga notas). Nota que muda fora do editor com conteúdo desconhecido vira commit selado `external / external_sync` (sem atribuir autoria), repassado pela cadeia (aparelho-ponte); conteúdo já conhecido só move o cursor. Quando o histórico original chega, o reconciliador cria `merge / external_absorbed` com o commit original como 1º pai e a linha do tempo mostra só o original. Ponteiro da raiz por dispositivo em `.git/ipld/roots/<ipns>` e refs com nome não numérico (cópias de conflito) ignoradas, para tolerar cópia da pasta do repositório. Recomendação documentada: usar uma única forma de sincronização.
- **Escopo da Fase 1**: monitoramento de arquivos `.md` + Modal simples para inspecionar branches/commits da nota ativa e alternar entre qualquer ponto da árvore.

## Estrutura do projeto
- `src/main.ts`: ponto de entrada; só carrega dados, monta os serviços e liga eventos, comandos e configurações.
- `src/plugin/`: integração com o Obsidian — persistência (`plugin-data-store.ts`: `data.json` + `localStorage` do aparelho + HLC), montagem dos serviços (`audit-services.ts`), eventos de editor/vault/janela (`vault-event-handlers.ts`), comandos (`commands.ts`) e utilitários de workspace (`workspace-notes.ts`).
- `src/vault/tracked-files.ts`: regra única de quais arquivos têm histórico (notas `.md` e mídias).
- `src/media/`: mídias citadas por notas, no estilo Git LFS — ponteiro na árvore Git (`media-pointer.ts`), cifra convergente em pedaços de 256 KB com CIDs raw/sha2-256 (`media-codec.ts`), índice e blocos guardados em `.git/media/` (`media-store.ts`, que também responde aos pedidos de pedaços), registro/download (`media-service.ts`), resolução de links (`media-links.ts`) e ligação com o Obsidian (`media-coordinator.ts`). Conteúdo trafega pelo protocolo `/extramobs/media/1.0.0` entre aparelhos da cadeia.
- `src/git/`: motor Git 100% em disco (`types.ts`, `storage-adapter.ts`, `branch-naming.ts`, `commit-message.ts`, `git-object-store.ts`, `git-ref-store.ts`, `disk-git-engine.ts`, `active-files.ts` para escolher a versão de cada nota no vault, `branch-reconciler.ts` e `chronological-replay.ts` para conciliar históricos).
- `src/ipld/`: camada IPLD com armazenamento único (`git-cid.ts`, `git-ipld-blockstore.ts`, `repo-root.ts` com `peers[]` e `signature`, `ipld-repo-bridge.ts`).
- `src/sync/`: sincronização no plugin — `sync-orchestrator.ts` (conexão, cadeia, reset e aplicação das mudanças remotas), `sync-scheduler.ts` (temporizadores de publicação), `join-flow.ts` (entrada por convite) e `git-sync-state-adapter.ts` (ponte entre o motor Git e o pacote).
- `src/audit/`: versionamento reativo e materialização segura (`draft-queue.ts`, `audit-controller.ts`, `vault-note-materializer.ts`).
- `src/editor/`: extensão reativa do CodeMirror 6 (`cm6-audit-extension.ts`).
- `src/ui/`: modais e renderizadores (`audit-modal.ts`, `linear-timeline.ts`, `commit-graph.ts`, `commit-presenter.ts`, `graph-svg-renderer.ts`, `diff-preview-renderer.ts`, `text-diff.ts`, `time-format.ts` para exibir horários UTC no fuso local).
- `src/settings/`: modelo e saneamento (`settings-model.ts`), aba (`settings-tab.ts`) com uma seção por arquivo em `sections/`, detecção de outros sincronizadores (`external-sync-detect.ts`) e nome do aparelho (`device-name.ts`).
- `packages/extramobs-sync-chain/`: pacote de sincronização independente do Obsidian — `core/` (fila, limites de coleção `bounded.ts`, codificação, relógio HLC), `crypto/` (cifra de blocos e autenticação híbrida `Ed25519 + ML-DSA-65`), `ipld/` (CAR) e `sync/` (`sync-chain-manager.ts` com uma tabela de handlers por tipo de mensagem, envelopes, convites, transporte Helia/GossipSub, RPC cifrado, logs).
- `tests/`: um arquivo `*.test.mjs` por área, com bundle e utilitários compartilhados em `tests/helpers/harness.mjs`.
- `ARCHITECTURE_AUDIT.md`: análise de pendências, correções e investigações futuras.
- `styles.css`: estilos customizados do plugin.
- `manifest.json`: metadados do plugin (`id`, `name`, `version`, `minAppVersion`, `isDesktopOnly`).
- `esbuild.config.mjs`: configuração de build (`main.js` autocontido em `platform: "browser"`) e sincronização automática com o `test-vault/`.
- `test-vault/`: vault local de testes para validar o plugin no Obsidian.
- `progress.md`: registro cronológico de cada passo concluído com timestamp progressivo.

## Comandos
- `npm run dev`: inicia o modo watch do esbuild e sincroniza automaticamente `main.js`, `manifest.json` e `styles.css` em `test-vault/.obsidian/plugins/<id>`.
- `npm run build`: executa verificação de tipos (`tsc -noEmit -skipLibCheck`), gera o bundle de produção e sincroniza os arquivos no `test-vault/`.

## Vault de teste
- Pasta local: `test-vault/` (ignorada no git via `.gitignore`).
- Os arquivos compilados são copiados automaticamente ao final de cada build para `test-vault/.obsidian/plugins/<id>`.

## Requisitos de publicação (`obsidian-releases`)
- **Dependências autocontidas e cadeia auditável**: o instalador oficial do Obsidian e o BRAT baixam apenas `main.js`, `manifest.json` e `styles.css` da Release. Ativos binários como `lg2.wasm` devem ser embutidos no bundle em tempo de build a partir de dependências auditáveis em `package.json`/`package-lock.json` (ou submódulo Git quando aplicável), nunca baixados em runtime.
- **Políticas de segurança e transparência**: código aberto sem ofuscação, sem telemetria client-side, sem anúncios e sem auto-update externo; chamadas de rede (se vierem a existir) devem ser declaradas no `README.md`.
- **Metadados (`manifest.json`)**: `id` em `kebab-case`, `name` e `description` sem `"Obsidian"` ou `"Plugin"`, `description` com menos de 250 caracteres começando com verbo e terminando com ponto, `isDesktopOnly: false` (compatível com Desktop e Mobile).
- **Higiene de código**: usar `this.app` (nunca `window.app`), helpers DOM seguros (`createEl`/`createDiv`/`setText`, nunca `innerHTML`), evitar `console.log` em produção e manter Sentence case na UI.
- **Releases e Changelog**: tags no GitHub **sem** prefixo `v` (ex.: `0.0.1`), anexando `main.js`, `manifest.json` e `styles.css`; manter `versions.json` sincronizado; as notas da GitHub Release alimentam o changelog exibido no Obsidian.
- **Arquivos obrigatórios na raiz**: `README.md`, `LICENSE` (MIT), `manifest.json` e `versions.json`.
- **Fluxo de branches**: `main` (branch principal / releases) e `dev` (desenvolvimento contínuo).

## Regras para agentes
1. Sempre atualizar `progress.md` ao concluir cada passo/marco, adicionando uma nova entrada ao final com timestamp progressivo no formato `[YYYY-MM-DD HH:mm:ss]` (horário local, obtido do relógio do sistema, sempre maior ou igual ao anterior, nunca reescrevendo entradas passadas).
2. Rodar `npm run build` para validar alterações antes de finalizar qualquer tarefa.
3. Se o `id` em `manifest.json` mudar, atualizar também `test-vault/.obsidian/community-plugins.json`.
4. Sempre fazer um commit no Git ao concluir cada marco (após atualizar `progress.md` e validar build/testes).

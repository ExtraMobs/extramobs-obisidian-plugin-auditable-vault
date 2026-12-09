# Auditoria Arquitetural, Pendências e Investigações

Este documento registra a análise técnica do plugin de auditoria para Obsidian, as correções aplicadas na refatoração SOLID/Clean Code e as investigações recomendadas antes de adicionar novos recursos.

---

## 1. Correções aplicadas na refatoração

1. **Propagação em tempo real de autor/e-mail (`updateAuthor`)**
   - Antes, alterar `Autor dos commits` ou `E-mail do autor` nas configurações salvava apenas em `data.json`, sem atualizar `/home/web_user/.gitconfig` na instância ativa do `WasmGitEngine`.
   - Agora `WasmGitRuntime.updateAuthor()` atualiza o `.gitconfig` ativo imediatamente via `onAuthorChanged` em `AuditSettingTab`.

2. **Deduplicação e preservação de buffer ao trocar de nota (`main.ts`)**
   - `active-leaf-change` e `file-open` disparavam ambos para a mesma troca de nota, executando leituras e flushes redundantes.
   - Agora `handleActiveLeafChange` ignora no-ops quando `currentFile?.path === this.lastActiveMdPath` já está rastreado, e tenta ler o buffer vivo do editor (`MarkdownView`) ao sair da nota antes de recorrer a `vault.read` (evitando perder edições recentes antes do autosave de 2s do Obsidian).

3. **Saneamento de configurações legadas (`audit-settings.ts`)**
   - Campos obsoletos persistidos anteriormente em `data.json` (como `idleFlushMs`) são removidos via `sanitizeSettings()` ao carregar/salvar.

4. **Leitura de refs O(branches da nota) (`GitRefStore`)**
   - `listBranches` e `findEditBranches` antes percorriam recursivamente toda a árvore `.git/refs/heads/` (O(total de refs do vault)).
   - Agora leem diretamente `${repoMount}/.git/refs/heads/${pathKey}` e `${repoMount}/.git/refs/heads/edit_${pathKey}`, mantendo custo proporcional apenas às branches da nota consultada.

5. **Decomposição SOLID e Segregação de Interfaces (ISP)**
   - `IGitAuditEngine` foi segregada em `IGitLifecycle`, `IGitHistoryReader`, `IGitAuditWriter` e `IEditPointerStore` (`AuditHistoryModal` e `diff-preview-renderer` dependem apenas de `IGitHistoryReader`).
   - Classes monolíticas foram decompostas em módulos de responsabilidade única (`AsyncSerialQueue`, `MemfsDiskSync`, `WasmGitRuntime`, `GitObjectReader`, `GitRefStore`, `DraftQueue`, `graph-svg-renderer`, `diff-preview-renderer`, `audit-settings`).

---

## 2. Pendências e investigações recomendadas antes de novos recursos

1. **Coleta de lixo / compactação de objetos soltos (`.git/objects`)**
   - **Contexto**: cada `--amend` durante a digitação cria novos objetos blob/tree/commit no `.git/objects` enquanto substitui a ponta da branch. Os objetos intermediários ficam órfãos (inalcançáveis).
   - **Risco**: em uso intenso por meses, o diretório `.git/objects` pode acumular milhares de arquivos pequenos, aumentando o tempo de hidratação `MEMFS` no startup.
   - **Investigação**: projetar uma rotina segura de `prune` em JS (sem `git gc` nativo do `wasm-git`) que faça reachability walk a partir de **todas** as refs em `refs/heads/*` (incluindo `deleted-*` e `edit_*`) e remova apenas loose objects inalcançáveis acima de uma idade mínima.

2. **Edições externas ao editor CM6 ativo**
   - **Contexto**: atualmente o versionamento observa transações do CodeMirror 6 ativo (`EditorView.updateListener`).
   - **Lacunas**: alterações feitas por sincronização externa (Syncthing, Obsidian Sync, Git externo), plugins que modificam arquivos em background (`vault.modify`) ou edições em modo Reading/Canvas não passam pelo `updateListener` do CM6.
   - **Investigação**: avaliar listener em `vault.on("modify")` com debounce curto e comparação contra `lastCommittedContent` (ignorando alterações durante `withSuppressed` ou enquanto a nota estiver aberta no editor ativo), além de tratamento explícito para renomeação de pastas inteiras.

3. **Paginação / virtualização do grafo para históricos longos**
   - **Contexto**: `AuditHistoryModal` carrega `limit = 100` commits por branch e renderiza todas as linhas DOM + SVG de uma só vez.
   - **Investigação**: implementar carregamento incremental ("Carregar mais commits") ou virtualização de linhas no `.audit-graph-pane` para notas com centenas/milhares de commits sem degradar a abertura do modal.

4. **Fonte única de verdade para ponteiros (`data.json` vs `edit_<branch>`)**
   - **Contexto**: hoje `AuditController` persiste cursors tanto em `refs/heads/edit_<branch>` quanto em `data.json` (`flushPersistedState()`), gerando escrita adicional no disco a cada commit/amend.
   - **Investigação**: avaliar eliminar `cursors` de `data.json`, mantendo `refs/heads/edit_<branch>` como fonte única de verdade (reduzindo I/O durante digitação rápida).

5. **Suporte Mobile / engines alternativos**
   - **Contexto**: `isDesktopOnly: true` porque `WasmGitRuntime` usa `node:fs`, `node:path` e `node:zlib`.
   - **Investigação**: com `IGitAuditEngine` segregada, investigar um adapter alternativo para Mobile baseado em `app.vault.adapter` + `isomorphic-git` ou IndexedDB.

6. **Observabilidade e diagnóstico**
   - **Contexto**: erros internos hoje vão para `console.error` sem nível configurável.
   - **Investigação**: introduzir um `AuditLogger` injetável (níveis `error` / `warn` / `debug`) para facilitar suporte e depuração em produção sem poluir o console do Obsidian.

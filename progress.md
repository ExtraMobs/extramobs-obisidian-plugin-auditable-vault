# Progress

- `[2026-12-09 01:03:00]` — Estrutura inicial do plugin criada (`package.json`, `tsconfig.json`, `esbuild.config.mjs`, `manifest.json`, `versions.json`, `version-bump.mjs`, `src/main.ts`, `styles.css`, `.gitignore`).
- `[2026-12-09 01:05:39]` — Dependências instaladas, compatibilidade com TypeScript 7 ajustada (`tsconfig.json` e `src/main.ts`) e primeiro build validado (`main.js`).
- `[2026-12-09 01:10:29]` — Criado vault de teste (`test-vault/`), configurada sincronização automática no `esbuild.config.mjs`, e criados `AGENTS.md` e `progress.md`.
- `[2026-12-09 01:12:06]` — Repositório Git inicializado e commit inicial realizado.
- `[2026-12-09 01:48:57]` — Arquitetura do núcleo definida via `/grill-me`; `AGENTS.md` e `manifest.json` (`isDesktopOnly: true`) atualizados.
- `[2026-12-09 01:51:05]` — `wasm-git` instalado, camada `src/git/` (`types.ts`, `branch-naming.ts`, `wasm-git-engine.ts`) criada, smoke test de branches órfãs + bifurcação via `NODEFS` validado e `npm run build` sincronizando `lg2.wasm` no `test-vault`.
- `[2026-12-09 01:53:30]` — Implementados `AuditController` (`src/audit/audit-controller.ts`), extensão CM6 com `undoDepth` e `Ctrl+Z`/`Ctrl+Y` (`src/editor/cm6-audit-extension.ts`), `AuditHistoryModal` (`src/ui/audit-modal.ts`), estilos (`styles.css`) e integração completa em `src/main.ts`.
- `[2026-12-09 01:54:49]` — `WasmGitEngine` endurecido (fallback `MEMFS<->disco` para Electron, leitura direta de blobs via `zlib.inflateSync` e mutex assíncrono), `esbuild.config.mjs` ajustado para `import.meta.url` e `node:` builtins, 4 suítes de testes em `tests/audit-core.test.mjs` aprovadas (`npm test`) e build de produção sincronizado no `test-vault` (`npm run build`).
- `[2026-12-09 02:00:03]` — Corrigido carregamento do `lg2.wasm` no Obsidian Desktop via `instantiateWasm` (eliminando `fetch()`), ajustado `getLogSync` para percorrer `parent` via `cat-file -p` em ordem topológica determinística e validado com `npm test` (4/4) e `npm run build`.
- `[2026-12-09 02:07:11]` — Regra de commit por marco adicionada ao `AGENTS.md` e commit do núcleo completo realizado.
- `[2026-12-09 02:08:52]` — Adicionado grafo de commits bottom-up no `AuditHistoryModal` (`src/ui/commit-graph.ts`, `src/ui/audit-modal.ts`, `styles.css`) com paleta de cores do Obsidian e testes validados (`npm test` 5/5, `npm run build` OK).
- `[2026-12-09 02:11:45]` — Simplificado `AuditHistoryModal` para exibir sempre o grafo unificado de todas as branches (removida a barra de filtros superior) e validado com `npm test` (5/5) e `npm run build`.
- `[2026-12-09 02:13:51]` — Ajustado tamanho responsivo do `AuditHistoryModal` (`fit-content`, até `92vw` / `88vh`, colunas adaptáveis sem cortes) e validado com `npm test` (5/5) e `npm run build`.
- `[2026-12-09 02:16:24]` — Adicionado visualizador de diff por linha e por palavra (`src/ui/text-diff.ts`, `src/ui/audit-modal.ts`, `styles.css`) com alternância `Diff` / `Conteúdo`, contadores de alterações e testes (`npm test` 6/6, `npm run build` OK).
- `[2026-12-09 02:19:11]` — Atualizado visualizador de diff para exibir linhas modificadas in-place em uma única linha (`~`) com palavras removidas e adicionadas no ponto exato da edição (`src/ui/text-diff.ts`, `src/ui/audit-modal.ts`, `styles.css`), validado com `npm test` (6/6) e `npm run build`.

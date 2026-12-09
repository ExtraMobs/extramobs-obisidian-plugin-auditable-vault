# AGENTS.md

## Objetivo do plugin
A definir — será preenchido conforme a descrição do usuário.

## Estrutura do projeto
- `src/main.ts`: ponto de entrada do plugin (ciclo de vida `onload`/`onunload`, comandos, configurações).
- `styles.css`: estilos customizados do plugin.
- `manifest.json`: metadados do plugin (`id`, `name`, `version`, `minAppVersion`).
- `esbuild.config.mjs`: configuração de build (`main.js`) e sincronização automática com o `test-vault/`.
- `test-vault/`: vault local de testes para validar o plugin no Obsidian.
- `progress.md`: registro cronológico de cada passo concluído com timestamp progressivo.

## Comandos
- `npm run dev`: inicia o modo watch do esbuild e sincroniza automaticamente `main.js`, `manifest.json` e `styles.css` em `test-vault/.obsidian/plugins/<id>`.
- `npm run build`: executa verificação de tipos (`tsc -noEmit -skipLibCheck`), gera o bundle de produção e sincroniza os arquivos no `test-vault/`.

## Vault de teste
- Pasta local: `test-vault/` (ignorada no git via `.gitignore`).
- Os arquivos compilados são copiados automaticamente ao final de cada build para `test-vault/.obsidian/plugins/<id>`.

## Regras para agentes
1. Sempre atualizar `progress.md` ao concluir cada passo/marco, adicionando uma nova entrada ao final com timestamp progressivo no formato `[YYYY-MM-DD HH:mm:ss]` (horário local, obtido do relógio do sistema, sempre maior ou igual ao anterior, nunca reescrevendo entradas passadas).
2. Rodar `npm run build` para validar alterações antes de finalizar qualquer tarefa.
3. Se o `id` em `manifest.json` mudar, atualizar também `test-vault/.obsidian/community-plugins.json`.

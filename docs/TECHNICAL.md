# Resumo Técnico — Enhance Prompt + Task Plan

> Referência técnica de como o plugin funciona por dentro: arquitetura, fluxos de dados, modelo de estado, APIs do Cordis/DSH utilizadas, decisões de projeto e armadilhas encontradas.
>
> Versão documentada: **1.6.2** · [README (EN)](../README.md) · [README (PT)](../README.pt.md)

---

## 1. Visão geral

O plugin tem duas metades, conforme a arquitetura de bundles do DeepSeek Harness (Cordis):

| Metade | Arquivo | Onde roda | Responsabilidade |
|---|---|---|---|
| **Host** | `index.js` | Processo Node do DSH | Comando `/enhance`, rotas web, chamada LLM em stream, listeners de eventos de sessão, estado e persistência |
| **Client** | `client.js` | Browser (Web GUI) | Card neon no composer, painel Task Plan, polling de estado, exportação |

A ativação acontece pelo manifesto `package.json` (`dsh.bundle.patch` + `dsh.client`) e o registro no profile via `cordis.patch.yml`.

```
┌────────────────────────── Browser (Client) ──────────────────────────┐
│  conversation.input.right  →  card [D/Q] [✨] [✓]                     │
│  conversation.composer.dock → painel Task Plan (row abaixo do input) │
│        │  fetch POST/GET/PATCH/DELETE  /plugin/enhance-prompt        │
└────────┼─────────────────────────────────────────────────────────────┘
         │ HTTP (mesma origem da Web GUI)
┌────────┼────────────────────────── Host ─────────────────────────────┐
│  webServer route ──> enhanceText() ──> ctx.llm.stream() ──> LLM      │
│  ctx.on('session/event') ──> tool/call · todo/write · user/message   │
│  ctx.on('agent/error')   ──> auto Debug task                         │
│  todoState / taskPlanPrefs (Maps) ──> enhance-prompt-state.json      │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. Fluxo: Enhance Prompt

1. **Client** lê o rascunho do editor Lexical via DOM (`MutationObserver` mantém o estado `hasDraft`; a leitura usa `textContent` do `[data-lexical-editor]`).
2. `POST /plugin/enhance-prompt` com `{ text, sessionId, detailLevel, taskPlan }`.
3. **Host** (`enhanceText()`):
   - Sanitiza (trim + corte em 10.000 chars) e aplica rate limit de 3 s (ignorado no auto-plan interno);
   - Resolve provider/modelo da seleção atual do agente (`agent.model.current()`), com override por config;
   - Em modo **Deep**, monta contexto: workspace (`workingDirectory.get(session)` + `session.header.cwd`) e conversa (últimas N mensagens `user/message`/`assistant/message` do log da sessão);
   - Envia `messages` (system prompt + sufixo `<task_list>` quando `taskPlan !== false` + contexto + user) para `ctx.llm.stream()`;
   - Consome chunks discriminando por `chunk.type` (`text-delta`, `finish`, com `chunk.failure` em erro) com timeout de 120 s;
   - `parseTaskList()` extrai/remove o bloco `<task_list>` (JSON) — **fallback gracioso**: sem bloco ou JSON inválido → só texto aprimorado, sem tasks;
   - Com tasks válidas, anexa a seção `## Task Management` ao prompt (instrui o modelo a manter a lista exata via `todo_write`, lista inteira a cada chamada, no máximo 1 `in_progress`).
4. Resposta `{ enhanced, tasks[], mode, taskPlan, rev }` → client substitui o rascunho via `inputActions.setDraft()`.

### System prompts

- `QUICK_SYSTEM_PROMPT` — expansão rápida, sem contexto, 7 regras.
- `DEEP_SYSTEM_PROMPT` — 15 regras: preservação de intenção, **ancoragem no contexto real** (caminhos/módulos/arquivos), estruturação, critérios de aceite, e **preservação verbatim de erros/warnings** em bloco `## Mensagem Original do Usuário`.
- `taskListSuffix(quick)` — contrato do bloco `<task_list>`: `id`, `content` (≤12 palavras, mesmo idioma), `weight` 1–5, `estimate` (minutos 1–480), `dependsOn`; Quick → 3–6 macro tasks; Deep → 5–12 granulares.

---

## 3. Fluxo: Task Plan

### 3.1 Estado por sessão

```js
todoState: Map<sessionId, {
  planId,        // criação do plano
  rev,           // última atualização (chave do dismiss no client)
  mode,          // 'quick' | 'deep'
  tasks,         // plano gerado: { id, content, weight, estimate, dependsOn, status }
  todos,         // status ao vivo vindos do modelo: { id, content, status, auto? }
  source,        // 'plan' | 'live'
  updatedAt
}>
taskPlanPrefs: Map<sessionId, boolean>   // toggle reportado pelo client (PATCH)
```

### 3.2 Merge (nunca substituir)

Ao gerar um novo plano com estado existente:

- `mergeTaskLists(existing, incoming)` — anexa só tasks novas (dedup por conteúdo normalizado); ids conflitantes são renomeados; teto de 40.
- `mergeLiveTodos(todos, incoming)` — se há todos ao vivo, anexa as novas como `pending` (dedup exato + por contenção); teto de 60.
- Remoção só acontece por: `todo_write` do próprio modelo (lista inteira autoritativa) ou `DELETE` (⌫ com confirmação).

### 3.3 Live tracking

Listener único em `ctx.on('session/event', (session, event) => …)` com três ramos:

| Evento | Ação |
|---|---|
| `tool/call` com `data.name === 'todo_write'` | Parseia `data.arguments.todos` e espelha status **na hora** (pré-commit → UI ágil) |
| `todo/write` | Snapshot commitado **autoritativo** (`{ todos: TodoItem[] }`) — substitui o estado ao vivo |
| `tool/call` com falha (`isError` / `status:'error'` / `result.error`) | **Auto-correção**: injeta task `Debug: fix failing <tool> call` |
| `user/message` | Se `taskPlanPrefs[sid] === true` → **auto-plano** em background (cooldown 5 s/sessão, fire-and-forget, nunca propaga erro) |

Listener separado `ctx.on('agent/error', payload)` → injeta `Debug: investigate agent error (turn N)`.

Regras da auto-correção: máx. **3** tasks `auto` por plano, dedup por conteúdo, só injeta se já existe plano com todos ao vivo.

### 3.4 Persistência

- Arquivo: `<DSH_PROFILE_DIR>/enhance-prompt-state.json` (fallback `~/.dsh/profiles/<DSH_PROFILE|desktop>/`).
- Escrita **atômica** (`.tmp` + `rename`) com **debounce de 500 ms**; `writeStateNow()` no unload do plugin.
- Carga no `apply()`: valida `version === 1`, descarta entradas com `updatedAt` > 7 dias, reidrata os Maps.
- Toda mutação chama `saveState()`: fold de todos, auto-debug, POST, auto-plan, DELETE, PATCH.

### 3.5 Client → painel

- `TaskPanel` faz `GET /plugin/enhance-prompt?session=<id>` a cada **1,5 s** (resiliente: `response.text()` → `JSON.parse` em try/catch).
- `sessionId` vem do hook **`inject: sessionId => props`** do registro no slot (padrão dos docks nativos do DSH), com fallback por URL.
- Merge de exibição: todos ao vivo enriquecidos com `weight`/`estimate`/`dependsOn` do plano por match de conteúdo normalizado (exato ou contenção).
- Progresso **ponderado**: `doneWeight / totalWeight`; estimativa total `Σ estimate`.
- `dismissedRev` esconde o painel até um novo `rev`; `⌫` confirma (`window.confirm`) → `DELETE` → host apaga estado e tenta `agent.stop()/interrupt()` (best-effort).

---

## 4. Rotas HTTP

Base: `/plugin/enhance-prompt` (handler Node `IncomingMessage`/`ServerResponse` — **não** Fetch API).

| Método | Entrada | Saída | Notas |
|---|---|---|---|
| `POST` | `{ text, sessionId?, detailLevel?, taskPlan? }` | `{ enhanced, tasks[], mode, taskPlan, rev }` | 415 (content-type), 413 (>100 KB), 400 (JSON/texto inválido), 409 (sem sessão), 429-equivalente (rate limit em texto) |
| `GET` | `?session=<id>` | `{ planId, rev, mode, tasks[], todos[], source, updatedAt }` | **Isolamento estrito**: sessão desconhecida/ausente → `{ planId: null }` (sem fallback global) |
| `PATCH` | `{ sessionId, taskPlan }` | `{ ok }` | Alimenta o auto-plan |
| `DELETE` | `?session=<id>` | `{ cleared }` | Apaga plano + best-effort stop do agente |
| `OPTIONS` | — | 204 | Preflight CORS |

**Ponto crítico**: handlers HTTP rodam **fora do contexto Cordis ativo** — todos os serviços (`llm`, `agents`, `commands`, `webServer`, `workingDirectory`) são **capturados como variáveis locais no `apply()`** e usados por referência.

---

## 5. UI Client

### Slots

| Slot | Entrada | Escopo |
|---|---|---|
| `conversation.input.right` | Card `[D/Q] [✨] [✓]` | session |
| `conversation.composer.dock` | Painel Task Plan (row própria abaixo das infos do composer) | session |

Registro padrão: `ctx.slots.inject(slot, () => ctx.slots.register({ name, id, order, label, inject }, Component))`.

### Largura do painel

Medida **ao vivo** do card do input: `document.querySelector('[data-composer-dock]').parentElement` → `getBoundingClientRect().width` × **0.9** (5% de recuo por lado), com `ResizeObserver` + `resize`. Layouts laterais (`fixed`, 310 px) usam `ReactDOM.createPortal(document.body)` quando disponível (overlays fixed dentro do composer docked podem ser contidos por ancestrais).

### Tema

Zero cores hardcoded. Mapeamento:

| Uso | Token |
|---|---|
| Acento (borda, glow, chips, barra) | `--dsw-alias-brand-primary` (Quick = `color-mix` 62%) |
| Fundo painel / card | `--dsw-alias-bg-layer-1` · flutuante: `--dsw-alias-bg-overlay` |
| Bordas | `--dsw-alias-border-l1` / `l2` |
| Texto | `--dsw-alias-label-primary` / `secondary` |
| Concluído / LIVE / toggle ON | `--dsw-alias-state-success-primary` |
| Em progresso / sparkle | `--dsw-alias-state-warn-primary` |
| Pendente / toggle OFF | `--dsw-alias-state-idle-primary` |
| Erro / ⌫ / auto-debug | `--dsw-alias-state-error-primary` |

Opacidades/glows via `color-mix(in srgb, <token> N%, transparent)`.

### Preferências do client (`localStorage`)

| Chave | Valor |
|---|---|
| `dsh-enhance-prompt-taskplan` | `'1'`/`'0'` (toggle) |
| `dsh-enhance-prompt-task-layout` | `bottom` \| `right-bottom` \| `right-top` \| `left-top` \| `left-bottom` |

---

## 6. APIs Cordis/DSH utilizadas

| API | Uso |
|---|---|
| `export function apply(ctx, config)` | Ponto de entrada do Host; config lida do parâmetro (não usar `export const Config` em plugin JS puro — causa erro de `validate`) |
| `ctx.llm.stream({ provider, model, messages, signal })` | Chamada LLM em stream; chunks por `chunk.type` |
| `ctx.commands.register(...)` | Comando `/enhance` |
| `ctx.webServer.register({ kind: 'exact', path, handler })` | Rotas do plugin; retorna disposer |
| `ctx.on('session/event', (session, event) => …)` | Feed pós-commit de eventos da sessão |
| `ctx.on('agent/error', (payload) => …)` | Erros de step/turn |
| `ctx.agents.get(sessionId)` / `.list()` | Resolução do agente/modelo |
| `ctx.workingDirectory.get(session)` | Diretório efetivo da sessão |
| `window.__ModuleLoader__.load({ id, factory })` | Registro do Client (id = nome do pacote npm) |
| `ctx.slots.inject / ctx.slots.register` | UI nos slots; `inject: sessionId => props` fornece o sessionId exato |
| `inputActions.setDraft / notify` | Props do slot do composer |

---

## 7. Decisões de projeto e armadilhas encontradas

| # | Armadilha | Solução |
|---|---|---|
| 1 | `export const Config` com JSON Schema puro quebra o Loader (`Cannot read properties of undefined (reading 'validate')`) | Config lida apenas do parâmetro `apply(ctx, config)` |
| 2 | React error #311 (re-render infinito) ao chamar hooks DSH (`props.useInput()`) durante render | Leitura do draft via `MutationObserver` no DOM, sem hooks do framework |
| 3 | `ctx.remote.commands.execute` indisponível no client dinâmico mesmo com `inject: ['remote']` | Comunicação via rota web (`fetch`), sem `remote` |
| 4 | `chunk.kind` não existe — stream do LLM discrimina por `chunk.type` | `chunk.type === 'text-delta'` / `'finish'` |
| 5 | `response.json()` quebra em body vazio/malformado | `response.text()` + `JSON.parse` em try/catch |
| 6 | Handlers web fora do contexto Cordis (`cannot get required service "agents" in inactive context`) | Serviços capturados no `apply()` |
| 7 | Factory id divergente do nome do pacote → `duplicate factory registration` | `id` do `__ModuleLoader__.load` = nome exato do npm |
| 8 | **Cache ESM do Host**: toggle/reinstall/HMR não recarregam `index.js` de pacote linkado | Mudanças de Host exigem **restart do app**; client só precisa de F5 |
| 9 | Plugin no OneDrive → link do profile quebrou após kill (`cannot resolve profile bundle`) | Fonte movida para disco local (`C:\Users\diego\dsh-plugins\enhance-prompt`) |
| 10 | Fallback "sessão mais recente" no GET vazava planos entre sessões | GET **estrito** por `sessionId` exato (hook `inject` do slot) |
| 11 | Enhance substituía o plano em andamento | `mergeTaskLists`/`mergeLiveTodos` — soma com dedup; remoção só pelo modelo ou ⌫ |
| 12 | Painel espremido ao lado das stats no dock | `flex-wrap` no `[data-composer-dock]` + wrapper `order: 99` com largura medida |
| 13 | `todo_write` exige lista inteira e conteúdo não-duplicado | Seção `## Task Management` explicita o contrato no prompt aprimorado |

---

## 8. Limites e segurança

| Proteção | Valor |
|---|---|
| Comprimento máx. do prompt | 10.000 chars (truncado com marcador) |
| Body HTTP máx. | 100 KB (413) |
| Timeout LLM | 120 s |
| Rate limit (aprimoramento manual) | 1 req / 3 s |
| Content-Type | `application/json` obrigatório (415) |
| CORS | `Allow-Origin: *`, métodos `GET, POST, PATCH, DELETE, OPTIONS` |
| Tasks por plano / todos ao vivo | 40 / 60 (corte) |
| Auto-debug tasks | máx. 3 por plano |
| Persistência | retenção 7 dias, máx. 50 sessões, escrita atômica |
| Estado em memória | prune para 50 sessões |

---

## 9. Referências

### Documentação oficial do DeepSeek Harness (usada para entender o sistema)

- **Todo subsystem** — evento `todo/write`, `TodoItem`, regras de ownership
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/todo.md>
- **`@deepseek-ai/dsh-tool-todo`** — contrato do `todo_write` (substituição de lista inteira, validação, projeção `todos`, reminders)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/todo/tool-todo/README.md>
- **Grupo `packages/todo`** — mapa do grupo e pacotes
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/todo/README.md>
- **System Prompt Assembly** — `ctx.systemPrompt`, seções, contextos, `AssembleContext`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/system-prompt.md>
- **Grupo `packages/context`** — plugins de contexto de request (workspace, tempo, referências)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/README.md>
- **`@deepseek-ai/dsh-hooks-claude-code`** — pipeline de interceptação (`tools/pre-execute`, `tools/post-execute`, `agent/error`), base da detecção de falhas para auto-correção
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/hooks-claude-code/README.md>

### Documentação externa (exemplos/inspiração)

- **Zoo Code — Task Todo List** (feature analisada e superada: status, gatilhos, painel expandido, limitações de lista plana)
  <https://docs.zoocode.dev/features/task-todo-list>
- **Zoo Code — Enhance Prompt** (feature de referência para o aprimoramento de prompt)
  <https://docs.zoocode.dev/features/enhance-prompt>

### Repositório

- Plugin: <https://github.com/diegosouzacdv/dsh-enhance-prompt>
- npm: <https://www.npmjs.com/package/@diegosouzacdv/dsh-enhance-prompt>
- DeepSeek Harness: <https://github.com/deepseek-ai/deepseek-harness>

# Resumo Técnico — Enhance Prompt + Task Plan

> Referência técnica de como o plugin funciona por dentro: arquitetura, fluxos de dados, modelo de estado, APIs do Cordis/DSH utilizadas, decisões de projeto e armadilhas encontradas.
>
> Versão documentada: **1.10.2** · auditoria original contra o código do **DeepSeek Harness 44.7.0**; runtime de teste **0.3.0-rc.3**; faixa declarada em `engines.dsh: >=0.3.0-rc.3` · [README (EN)](../README.md) · [README (PT)](../README.pt.md)

---

## 1. Visão geral

O plugin tem duas metades, conforme a arquitetura de bundles do DeepSeek Harness (Cordis):

| Metade | Arquivo | Onde roda | Responsabilidade |
|---|---|---|---|
| **Host** | `index.js` | Processo Node do DSH | Comando `/enhance`, rotas web, chamada LLM em stream, listeners de eventos de sessão, estado e persistência |
| **Client** | `client.js` | Browser (Web GUI) | Card no composer (cores do tema), painel Task Plan, polling de estado, exportação |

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
│  ctx.on('session/event') ──> todo/write · tool/result · user/message │
│  ctx.on('agent/error')   ──> auto Debug task                         │
│  ctx.on('subagent/start')──> árvore de sub-tasks                     │
│  ctx.systemPrompt.context ─> instruções do plano (auto-plano)        │
│  todoState / taskPlanPrefs / subagentLinks ──> enhance-prompt-state  │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. Fluxo: Enhance Prompt

1. **Client** lê o rascunho do editor Lexical via DOM (`MutationObserver` mantém o estado `hasDraft`; a leitura usa `textContent` do `[data-lexical-editor]`).
2. `POST /plugin/enhance-prompt` com `{ text, sessionId, detailLevel, taskPlan }`.
3. **Host** (`enhanceText()`):
   - Sanitiza (trim + corte em 10.000 chars) e aplica rate limit de 3 s contado a partir do **último sucesso** (ignorado no auto-plano) e permite **um aprimoramento manual por sessão por vez**;
   - Resolve provider/modelo da seleção atual do agente (`agent.model.current()`), com override por config;
   - Em modo **Deep**, monta contexto: workspace (`workingDirectory.get(session)` + `session.header.cwd`) e conversa (últimas N mensagens de `session.deriveMessages()`, cada uma truncada em 800 chars; fallback `session.snapshotEvents()`; mensagens de usuário com `source.kind` diferente de `'user'`, como contexto injetado e lembretes, são ignoradas). A resposta traz `context: { workspace, messages }` para mostrar o que foi realmente usado. Se nenhuma das duas APIs existir, loga um aviso (uma vez) em vez de falhar em silêncio;
   - Monta **um único `system`** (campo documentado para chamadas avulsas de `GenerateOptions`: prompt + sufixo `<task_list>` quando `taskPlan !== false` + bloco de contexto) e uma única mensagem `user`; abre o stream com `ctx.llm.prepareCall` (ver 2.1) ou, se falhar, `ctx.llm.stream()`;
   - Consome chunks discriminando por `chunk.type` (`text-delta`, `usage`, `finish`). No DSH 44 o `finish` é `{ reason: { kind: 'stop' | 'max-tokens' | 'aborted' | 'error', failure? } }`: a falha vem em `reason.failure` (o plugin também aceita `chunk.failure` de builds antigos) e `max-tokens` marca `truncated`. O `usage` (`TokenUsage`) é somado em contadores por sessão; sem ele a chamada conta como `unreported`, nunca estimada. Timeout de 120 s e cancelamento do chamador combinados com `AbortSignal.any`;
   - `parseTaskList()` extrai/remove o bloco `<task_list>` (JSON) — **fallback gracioso**: sem bloco ou JSON inválido → só texto aprimorado, sem tasks;
   - Com tasks válidas, anexa a seção `## Task Management` ao prompt (instrui o modelo a manter a lista exata via `todo_write`, lista inteira a cada chamada, no máximo 1 `in_progress`).
4. Resposta `{ enhanced, tasks[], mode, taskPlan, rev }` → client substitui o rascunho via `inputActions.setDraft()`.

**Escopo do modo**: o client sempre envia o próprio `detailLevel` (botão D/Q, começa em `deep`, sem persistência). O `config.detailLevel` só vale para o comando `/enhance` e para o auto-plano. `config.systemPrompt`, se definido, substitui o prompt dos dois modos (o sufixo `<task_list>` continua sendo anexado).

**Comando `/enhance`**: chama `enhanceText()` sem `taskPlanEnabled`, então o sufixo `<task_list>` e a seção `## Task Management` entram no texto, mas **nenhum estado de plano é gravado** e o painel não é atualizado. O resultado volta como linha no chat.

### 2.1 Controles de custo e cancelamento

- **`llm.prepareCall(config, signal, configure)`**: o `configure(controls, modelInfo)` recebe os metadados do modelo. O plugin escolhe o **menor** `reasoningEffort` de `modelInfo.reasoning.efforts` (ordenados do menor para o maior; `reasoningEffort: lowest`, `default` ou um id), limita `maxTokens` a `min(teto configurado, defaultMaxTokens do modelo)` e aplica `temperature` se configurada. Sem `configure`, o DSH usa `reasoning.defaultEffort` e `defaultMaxTokens` do modelo (no seu profile, até 128.000), por isso a chamada antiga não tinha teto. Modelo sem `reasoning` não recebe esforço (pedir um lançaria `UNSUPPORTED_REASONING_EFFORT`). Se `prepareCall` não existir ou rejeitar os controles, cai para `llm.stream()` simples. O `prepared.stream` exige `{ ...prepared.config, messages, system, signal }` (o DSH compara provider, model, effort, temperature, maxTokens e stop).
- **Cancelamento**: o POST liga `res.on('close')` a um `AbortController` (só aborta se a resposta ainda não terminou); o sinal final é `AbortSignal.any([chamador, AbortSignal.timeout(120 s)])`. Antes, `signal || timeoutController.signal` descartava o timeout quando o `/enhance` passava um signal, e o host seguia gastando tokens depois do cancelamento do browser.
- **Contexto Deep com orçamento**: `maxContextMessages` mensagens, mas dentro de `maxContextChars` (padrão 4.000): usuário até 600 chars, assistente 300 (600 na última), descartando as mais antigas.
- **Chamada só de plano** (auto-plano): `PLAN_ONLY_SYSTEM_PROMPT` + sufixo com "output EXACTLY this block"; nenhum prompt reescrito é gerado.
- `purpose` (`LlmRequestPurposeMap`) **não** é usado: o `dsh-llm` não o trata em runtime e a declaração é só de tipos.
- O adapter `llm-pi-ai` junta `options.system` com as mensagens `system` iniciais (`context.ts`), então duas mensagens `system` (como o plugin enviava antes) também funcionavam; o campo `system` é só o caminho documentado.

### System prompts

- `QUICK_SYSTEM_PROMPT` — expansão rápida, sem contexto, 7 regras.
- `DEEP_SYSTEM_PROMPT` — 15 regras: preservação de intenção, **ancoragem no contexto real** (caminhos/módulos/arquivos), estruturação, critérios de aceite, e **preservação verbatim de erros/warnings** em bloco `## Mensagem Original do Usuário`.
- `taskListSuffix(quick)` — contrato do bloco `<task_list>`: `id`, `content` (≤12 palavras, mesmo idioma), `weight` 1–5, `estimate` (minutos 1–480), `dependsOn`; Quick → 3–5 macro tasks; Deep → 5–8 granulares.

---

## 3. Fluxo: Task Plan

### 3.1 Estado por sessão

```js
todoState: Map<sessionId, {
  planId,        // criação do plano
  rev,           // renovado só no enhance manual (POST); chave do dismiss no client. Fold de todos e auto-plano preservam o rev anterior
  mode,          // 'quick' | 'deep'
  tasks,         // plano gerado: { id, content, weight, estimate, dependsOn, status }
  todos,         // lista commitada pelo modelo: { id, content, status, planTaskId?, auto? }
                 //   null = nunca escrita · [] = o modelo limpou a lista
  source,        // 'plan' | 'live'
  instructed,    // true quando as instruções já foram embutidas no prompt (enhance manual)
  updatedAt,
  staleAt,       // epoch ms do último turn/end completed com itens abertos (0 = lista atual)
  staleWriteAt,  // updatedAt do último todo/write (referência do staleAt)
  staleNudgedAt, // quando o lembrete único foi entregue (0 = ainda pendente)
  todoRev        // contador monotônico de todo/write (entra no treeStamp)
}>
taskPlanPrefs: Map<sessionId, boolean>   // toggle reportado pelo client (PATCH)
subagentLinks: Map<childSid, { parentSid, anchor, name, provider, createdAt }>
```

### 3.2 Merge (nunca substituir)

Ao gerar um novo plano com estado existente:

- `mergeTaskLists(existing, incoming)` — anexa só tasks novas (dedup por conteúdo normalizado). Ids conflitantes são renomeados **e o `dependsOn` das tasks novas é remapeado** para os ids finais; uma task duplicada de uma existente vira referência a ela. Teto de **10.000** (`MAX_TASKS`, mantém as mais recentes; dependências para tasks podadas são removidas).
- `mergeLiveTodos(todos, incoming, planTasks)` — se há todos ao vivo, anexa as novas como `pending` (dedup exato + contenção, esta só para textos com 8+ chars) já ligadas ao plano (`planTaskId`); teto de 10.000.
- `parseTaskList()` aceita no máximo 30 tasks por geração, `content` ≤ 300 chars, `weight` 1–5 (default 1), `estimate` 1–480 (ou `null`), até 5 `dependsOn`. **Deduplica por conteúdo** (o `todo_write` rejeita conteúdo duplicado) e só mantém dependências para tasks **anteriores** e existentes (sem ciclos nem ids soltos).
- Remoção só acontece por: `todo_write` do próprio modelo (lista inteira autoritativa) ou `DELETE` (⌫ com confirmação).
- **Exceção (v1.8.2) — ✨ manual repetido sem envio**: um enhance manual **substitui** as tasks adicionadas pelo enhance manual anterior da mesma sessão quando nenhum `user/message` direto foi gravado entre os dois. `countDirectUserMessages(session)` conta no log durável os eventos aceitos por `isDirectUserMessage` (mensagens injetadas têm outro `source.kind` e não contam). O estado guarda `lastManual: { ids, userSeq }` — os ids anexados pelo último enhance manual e a contagem de prompts diretos naquele momento; `userSeq` igual → essas tasks e as linhas `P*` ao vivo ligadas a elas saem antes do merge, e o plano mantém o `planId` (mesmo plano, refeito). Sem `session.snapshotEvents()` ou com o log ilegível (`null` + `console.warn` da causa) vale o merge. Depois que o prompt é enviado o plano está em jogo e o merge continua valendo — o modelo só recebeu a lista dele.

### 3.3 Live tracking

Listener único em `ctx.on('session/event', (session, event) => …)`. Formatos verificados no DSH 44.7.0 (`dsh-session/src/types.ts`):

| Evento | Payload (`event.data`) | Ação |
|---|---|---|
| `user/message` | `UserMessage` com `source: { kind }` obrigatório | Prompt direto = `source.kind === 'user'`. Se o toggle está ligado, o texto — **qualquer mensagem direta não vazia, sem piso fixo no listener** — passa no filtro do `autoPlan` (`smart`: ≥ `autoPlanMinChars`, default 40, clamp mínimo de 8 no valor configurado; `always`: sem filtro de tamanho) e o prompt é direto → **auto-plano** (cooldown 5 s/sessão, fire-and-forget). Contexto injetado, lembretes, continuações de goal e mensagens entre agentes também são `user/message`, mas com outro `kind`, e **não** disparam plano |
| `tool/call` | `{ turn, step, callId, name, arguments: string }` | **Log-only e gravado ANTES da execução.** Serve só para lembrar `callId → name`. Nunca espelha o `todo_write`: a validação ainda não rodou e uma lista rejeitada apareceria como se tivesse sido gravada |
| `tool/result` | `{ message: { toolCallId, isError? }, error?: { name, code } }` | **Auto-correção**: se `isError` (ou `error`), injeta `Debug: fix failing <tool> call`. Ignora cancelamentos e negações de política (`ABORT`, `DENIED`, `REJECTED`, `CANCEL`, `BLOCKED` no `code`/`name`) e falhas do próprio `todo_write` (o modelo já vê o erro) |
| `todo/write` | `{ todos: TodoItem[] }` | Snapshot commitado e **autoritativo** (last-write-wins). Único caminho que altera a lista ao vivo |
| `turn/start` | `{ turn, … }` | **v1.8.0**: o primeiro step do turno captura as tools logo depois deste evento → reavalia o shim `todo_write` por agente (troca de preset em sessão vazia) |
| `system/message` | `{ message: { source: { kind: 'system-prompt', complete?, reset?, … } } }` | **v1.8.0**: `source.complete === true` = persona completa (todo contexto dinâmico descartado) → marca a sessão e entrega o plano pendente por `agent.inject` |
| `turn/end` | `{ turn, reason: { kind } }` | **stale**: só `reason.kind === 'completed'` e algum todo `pending`/`in_progress` → `staleAt = now`, `staleWriteAt = updatedAt`, `staleNudgedAt = 0`; não altera status nem `updatedAt`. Erro/abort/timeout não marcam |

Listeners separados: `ctx.on('agent/error', { agent, turn, step, error })` → `Debug: investigate agent error (turn N)` (ignora `AbortError`) e `ctx.on('subagent/start', info)` (ver 3.6).

**Plano possivelmente stale**: um `todo/write` novo zera `staleAt`, `staleWriteAt` e `staleNudgedAt` (e incrementa `todoRev`). Enquanto `staleAt` existir, o GET expõe `stale: true`/`staleAt` e o painel mostra o chip "lista pode estar desatualizada". O modelo recebe **um** lembrete por estado stale: `systemPrompt.context` devolve `STALE_NUDGE_TEXT` e grava `staleNudgedAt` (só uma vez; outro `turn/end` completed com pendências rearma). Persona `complete: true` (onde o contexto é descartado) recebe o mesmo texto via `agent.inject` (função `deliverStaleReminderByInject`, o mesmo caminho de inbox do plano). Nada é marcado `completed` automaticamente.

**Lista vazia**: `todo_write({ todos: [] })` é o jeito documentado de o modelo encerrar o rastreio (o lembrete oficial sugere isso). O host guarda `todos: []`, descarta também as tasks planejadas e o painel se esconde. Antes, o painel voltava a mostrar o plano antigo todo pendente.

**Auto-plano** (`autoPlan: smart` por padrão): `autoPlanSkipReason` ignora prompt com menos de `autoPlanMinChars` (40), confirmação (até 8 palavras começando por sim/não/ok/continue/obrigado…; uma frase longa que só começa com "ok" é instrução), linha de comando `/…`, sessão com chamada em andamento, teto `autoPlanMaxPerHour` (30) e plano já ativo (algum todo não concluído; itens `Debug:` automáticos não contam) ou pendente (plano sem lista ao vivo; deixa de bloquear após 30 min). `always` só mantém o filtro de comando, de chamada em andamento e do teto; `off` desliga. A chamada é `enhanceText(text, agent, undefined, autoPlanDetailLevel, true, { kind: 'auto', planOnly: true, maxTokens: autoPlanMaxOutputTokens, provider, model })`: usa o prompt só de plano, contexto Quick por padrão (`autoPlanDetailLevel`), rota opcional mais barata (`autoPlanProvider`/`autoPlanModel`) e faz o mesmo merge do POST. **Geração sem tasks é grátis**: uma resposta planOnly vazia ou sem `<task_list>` é descartada sem erro — não registra usage (`usageStats`), não consome o cooldown de 5 s nem o teto por hora, que só são anotados quando a chamada resolve com tasks (erros, aborts e timeouts continuam contando usage, pois os tokens foram gastos). Como o prompt já foi enviado, as instruções chegam ao modelo por um **contexto dinâmico** registrado em `ctx.systemPrompt.context({ name: 'enhance-prompt:task-plan', order: 9000, interpolate: false, text })`. O DSH grava esse contexto como snapshot de usuário durável e só o repete quando o texto muda (cache-safe). O `text(assembleCtx)` devolve a seção `## Task Management` com as **`dueTasks`** da sessão, ou seja, as tasks que um auto-plano acrescentou e o modelo ainda não confirmou com um `todo_write` (o toggle precisa estar ligado); o próximo `todo/write` limpa `dueTasks` e o contexto volta a ser vazio. Um enhance manual não gera `dueTasks` (as instruções já vão no prompt). Isso cobre também planos acrescentados a uma lista ao vivo já concluída, que antes ficavam invisíveis ao modelo. O id da sessão vem de `assembleCtx.agent.session.id` (no DSH 44.7.0 o `AssembleContext` expõe `agent`, não `session`; o código aceita os dois).

**Preferência do toggle**: o client envia `PATCH` ao montar o painel e a cada clique; o default no client é ON (`localStorage` ausente = ligado), então na prática toda sessão com painel montado começa com auto-plano ativo.

Regras da auto-correção: máx. **3** tasks `auto` por plano, dedup por conteúdo, só injeta se já existe lista de todos ao vivo. O flag `auto` sobrevive enquanto o modelo mantiver a task com o mesmo texto; se ele reescrever a lista sem ela, a task some (o client também reconhece `Debug:` pelo prefixo).

### 3.3.1 Ligação plano ↔ todo (matching)

`TodoItem` não tem id (`{ content, status }`), então o vínculo com o plano (peso, estimativa, dependências) é por conteúdo. A cada `todo/write`, `linkTodosToPlan` resolve em duas passadas e **grava** o resultado em `todo.planTaskId`:

1. **Herdado ou exato**: mesmo conteúdo do snapshot anterior (mantém o vínculo) ou conteúdo normalizado igual a uma task do plano;
2. **Fuzzy, um-para-um**: similaridade (1 = igual; 0,75–1 = um contém o outro, com 8+ chars; senão Jaccard de palavras) ≥ 0,5, com pequeno bônus de posição. Cada task do plano é usada uma única vez. Acima de 250.000 comparações só vale a passada 1.

Como o vínculo é persistido, o modelo pode reescrever ou reordenar a task depois sem perder peso nem dependências. O texto de `## Task Management` pede ao modelo para copiar cada task exatamente como listada.

### 3.3.2 Rastreio em qualquer preset: shim `todo_write` e entrega por inbox (v1.8.0)

Duas lacunas descobertas ao vivo: um preset **sem** `@deepseek-ai/dsh-tool-todo` (ex.: `minimal`) não oferece `todo_write` ao modelo, e uma persona com `complete: true` (o prompt inteiro substituído) descarta **todo** contexto dinâmico — o painel congelava em `PLAN 0/N` com `source=plan` e `todos=null`. O plugin cobre os dois casos, e só onde eles existem:

**Shim `todo_write`** — na ativação o plugin registra sua própria `todo_write` num `AgentToolRegistry` (`@deepseek-ai/dsh-tools/pipeline`) incluído **uma única vez** em `ctx.tools.include(...)`: o registro entra na visão herdada de todos os agentes (as restrições do preset continuam valendo), mas cada agente só vê a tool **depois** de `registry.set(agent, ['todo_write'])`. A definição é construída com o `defineTool` do próprio DSH e reproduz o contrato de `dsh-tool-todo`: mesmo nome, schema (`todos[]` com `content`/`status` enum), descrição, lista canônica (trim, não vazio, sem duplicados) gravada como evento `todo/write`, e resultado com contagens + `render` + `presentCall` — o listener existente e o painel não mudam nada. Como a camada **própria** do preset sombreia a herdada, `syncTodoShim(agent)` decide por agente a partir de `ctx.tools.get('todo_write', agent)`: respondendo a própria shim → nada a fazer; respondendo uma tool do preset (sessão padrão) → `set(agent, [])`, sai da frente; respondendo `undefined` (preset sem a tool) → `set(agent, ['todo_write'])`. A decisão é (re)avaliada em `agent/created` — callback **serial e awaited**: um throw falharia a criação do agente, então é protegido — e a cada `turn/start`, antes da captura de tools do turno, o que cobre troca de preset em sessão vazia nos dois sentidos. Uma chamada sem agente próprio responde `ToolContextUnavailableError` (a lista é estado por sessão).

**Plano por inbox (persona completa)** — sessões cujo último `system/message` traz `source.complete === true` não veem o contexto dinâmico. Para elas, as `dueTasks` pendentes são entregues como mensagem de usuário injetada: `agent.inject({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: '## Task Management\n…' }], source: { kind: 'enhance-prompt:task-plan', form: 'notice', summary: 'Task plan: N task(s) to track with todo_write' } })`. A mensagem fica pendente no inbox e entra no próximo step admitido; por ter `kind` próprio, **não** dispara auto-plano. A entrega acontece uma **vez por revisão** do plano (assinatura = conteúdos das `dueTasks`) e é repetida quando o plano muda; o toggle precisa estar ligado. Após um restart do host nenhum `system/message` novo chega: o modo é lido **uma vez por sessão** do log (`session.snapshotEvents()`, último `system/message`). Sessões padrão continuam usando o contexto dinâmico; enhance manual continua embutindo as instruções no próprio prompt (nada é injetado).

**Resolução do peer (v1.8.1)** — as APIs vêm de `@deepseek-ai/dsh-tools` + `/pipeline`, declaradas como peer **opcional** no `package.json` (o resolver do DSH só roteia `@deepseek-ai/*` de pacote linkado se o nome estiver em `peerDependencies`). `loadDshTools()` tenta **primeiro** specifiers absolutos (`file:` URLs) para `<dir do executável>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/{lib/index.js,lib/pipeline.js}` — o layout que toda instalação desktop tem, e o próprio host carrega seus módulos do asar — e só então os specifiers bare do peer (testes unitários com hook, hosts que roteiam imports). Duas razões tornam o bare specifier insuficiente em produção: o pacote público no npm não expõe `./pipeline` (só a build 0.3.0 do bundle) e um plugin linkado por **junction** resolve imports por *realpath* — sobe a partir do diretório real, sem `node_modules` no caminho, então o peer nunca é encontrado sozinho. Onde as duas tentativas falham, `loadDshTools()` devolve `null` e o plugin carrega como antes — só o rastreio commitado, sem shim nem injeção. `dispose` remove o registro incluído, o listener de `agent/created` e os estados da persona.

**Por que a linha do preset é manual (decisão, v1.8.1→1.8.2)** — automatizar a linha `shimOnly` via `dsh.bundle.patch` foi avaliado e **descartado de propósito**. O dialeto de patch não tem "anexar a uma lista aninhada": uma entrada com `id` e sem `insert` substitui o `config` inteiro da linha (guia de upgrade do DSH: "copy that declaration's complete `config` from the installed `@deepseek-ai/dsh-web-app` bundle's `presets/<name>.patch.yml`"; `dsh-web-app/presets/minimal.patch.yml`: "Edits saved from the Web editor override this row's `config.plugins` by id from the profile patch"), e os únicos rows `group: true` dentro do `minimal` são grupos isolados (`compaction`, `persistent-shell`). Logo, o bundle teria que redeclarar a lista completa de plugins de cada preset — o que congelaria o `minimal` de todo usuário na lista copiada no release (um upgrade do DSH que renomeie ou acrescente um pacote seria desfeito ou falharia na ativação) e ainda perderia para o `cordis.patch.yml` do perfil, "applied after every bundle layer" (`user/develop/basic/publish.md`). A receita de uma linha no patch do perfil (README) é o mecanismo suportado.

**Escopo do preset e timing de boot (v1.8.1)** — `ctx.tools` só existe no **escopo do agent preset**: a instância raiz (plugin-manager) não o enxerga, por isso ela mantém só painel/✨/`/enhance` e o shim é montado por uma segunda instância na composição do próprio preset (`config: { shimOnly: true }` — sem comandos, rota nem listeners; ambas compartilham o mesmo arquivo de estado e o log da sessão como fonte da verdade, e a tool própria do preset continua sombreando a shim). E o Cordis só inicia um plugin quando **todos** os serviços do `inject` estático resolvem; a instância do preset não pode declarar `tools` nesse campo (a raiz esperaria para sempre), então ela espera pelo serviço com `ctx.inject(['tools'], cb)` — o mesmo contrato de runtime que o `dsh-tool-fs` declara estaticamente para `attachments`: `cb` roda sincronizado se o serviço já existe, senão quando chegar; o `dispose` cancela a espera pendente. Cada instância grava um snapshot de diagnóstico no perfil ao montar (`enhance-prompt-shim-diag.json` na raiz, `enhance-prompt-shim-diag-preset.json` no preset), com `peer`, `peerError`, `peerSource` (`bundle` | `bare` | `none`), `toolsService`, `registered`, `shown` e `knownAgents` — o caminho de suporte para "por que o painel não rastreia?".

### 3.4 Persistência

- Arquivo: `<DSH_PROFILE_DIR>/enhance-prompt-state.json` (fallback `~/.dsh/profiles/<DSH_PROFILE|desktop>/`).
- Escrita **atômica** (`<arquivo>.<pid>.tmp` + `rename`, nome único por processo). `writeStateNow()` cria o diretório do profile (`mkdirSync` recursivo) e é chamado **na hora** por `saveStateNow()` após `foldTodosInto` (`todo/write` confirmado) e `storePlan`, e no unload do plugin; as demais mutações usam `saveState()` com **debounce de 500 ms**.
- **Trava entre processos** (`acquireStateLock`/`releaseStateLock`): leitura + merge + gravação ficam sob `<arquivo>.lock`, criado com `openSync(..., 'wx')` (atômico). Até `LOCK_TRIES = 20` tentativas com `LOCK_WAIT_MS = 10` (`Atomics.wait`, síncrono); uma trava com mais de `LOCK_STALE_MS = 5000` é de um processo morto e é assumida; esgotadas as tentativas (ou erro de permissão) grava **sem trava**, pois um merge tardio é melhor que perder o save. A trava é sempre liberada num `finally`.
- **Várias instâncias no mesmo profile** (`mergeWithDisk`): cada gravação relê o arquivo e une as entradas — uma entrada só do disco é mantida, em conflito vence o carimbo mais novo (`updatedAt`/`createdAt`), entradas fora da retenção caem, e ids que esta instância apagou de propósito (`forget()`: DELETE, poda, expulsão de uso; máx. 5000) não voltam do disco. Preferências do toggle só do disco também são mantidas.
- **Multiprocesso / estado em memória:** o lock/merge é testado com duas instâncias `apply` sobrepostas (mesmo processo Node) e com um **segundo processo de SO real** (`test/helpers/state-child.mjs`, via `spawnSync`). Além do merge no save, a `GET` agora **relê o arquivo** (`syncStateFromDisk`): se outra instância gravou algo mais novo, `todoState`, `clearedLogs`, `subagentLinks`, `usageStats` e preferências ausentes são adotados pelos próprios carimbos (`updatedAt`/`at`/`createdAt`) antes de compor o painel — o teste de SO real mostra o processo pai ainda vivo vendo a escrita do filho no GET seguinte, sem restart. Um estado mais novo que um mark de Clear local o supersede (a outra instância levou a sessão além do Clear); ids esquecidos sem mark continuam esquecidos. Não há push entre processos: a novidade aparece no próximo GET (o client faz poll a cada 1,5 s). O `prepublishOnly` (coverage + release-guard) foi validado com `npm publish --dry-run` (coverage 647/647, `[release-guard] OK`, e o npm recusa por 1.9.0 já existir — nada foi publicado).
- **Clear durável (`clearedLogs`)**: o DELETE grava um watermark por sessão apagada (raiz + descendentes) = tamanho de `session.snapshotEvents()` no momento da limpeza (ou `null`, fail-closed, se o log não puder ser lido) **e um `digest` SHA-256 do prefixo exato coberto**. É persistido no mesmo JSON. Na reconciliação, `lastTodoWriteFromLog` devolve `{ todos, index, events }`; antes de qualquer comparação de índice o prefixo é re-hasheado: se não bater com o `digest` (log reescrito por fora, ou mark antigo sem digest), reconcilia **fail-closed** e avisa `clear watermark invalidated by a rewritten session log`; um `todo/write` com índice abaixo do watermark é ignorado, e um índice igual ou maior o consome (`forget` impede o disco de reimportá-lo). Um `todo/write` ao vivo também consome o watermark e, nesse caso, marca a sessão como reconciliada para um GET posterior não re-foldar o log antigo. Na carga, um `todoState` com `updatedAt <= mark.at` é descartado — uma instância que ainda tinha o estado antigo não o ressuscita ao salvar. Testes cobrem dois writers sobrepostos no mesmo profile, um segundo processo de SO real e um log reescrito. A compactação nativa do DSH **não reescreve o log**: ela anexa `compaction/start`, `compaction/summary`, um `user/message` com `surfaceOp: { op: 'replace' }` e `compaction/end` (o README do `dsh-compaction-basic` diz que os eventos brutos ficam no log); um teste com essa sequência mostra que o prefixo do digest e o watermark continuam válidos.
- Carga no `apply()`: valida `version === 1`, descarta entradas com `updatedAt`/`at` > 7 dias, reidrata os Maps (`todoState`, `taskPlanPrefs`, `subagentLinks` e `clearedLogs`; o cooldown do auto-plano não é persistido). Arquivos antigos sem `subagentLinks`/`clearedLogs` continuam válidos (mesma `version: 1`). A retenção só é aplicada na carga; em memória o limite é de 200 sessões-raiz (`pruneTodoState`; filhos de subagentes não contam e saem junto com a raiz).
- Mutações: fold de todos e `storePlan` (POST e auto-plan) gravam na hora; auto-debug, `subagent/start`, DELETE, PATCH e uso chamam `saveState()` (debounce).

### 3.5 Client → painel

- `TaskPanel` faz `GET /plugin/enhance-prompt?session=<id>` a cada **1,5 s** (resiliente: `response.text()` → `JSON.parse` em try/catch) **somente** com Task Plan ligado e sem `panel: 'off'`; pausa com `document.hidden` via `visibilitychange` e retoma com um poll imediato. O timer e o listener saem no cleanup.
- `sessionId` vem do hook **`inject: sessionId => props`** do registro no slot (padrão dos docks nativos do DSH), com fallback por URL.
- O **host** compõe as linhas (`rows`: todos ao vivo + metadados do plano via `planTaskId` + sub-tasks de subagentes com `depth`, `sessionId` e `agent`). O merge no client só roda contra um host antigo que não envia `rows`.
- O client envia `since=<stamp>` e o host responde `{ unchanged: true }` quando nada mudou na árvore (sem recompor nem reenviar milhares de linhas a cada 1,5 s); `treeStamp` inclui `staleAt`, `todoRev` e `agent.status === 'running'` além de `updatedAt`, `linksVersion`, `rev` e uso. O selo `LIVE` (pulsando) só aparece com `running:true`; `running:false` usa o selo estático `IDLE`/`INATIVA`.
- Renderiza uma **janela de 400 linhas** centrada na primeira task em andamento ("… N more tasks" no fim), indentação de 14 px por nível limitada a 12 e `↳N` além disso. Progresso e exportação usam todas as linhas.
- Progresso **ponderado**: `doneWeight / totalWeight`; estimativa total `Σ estimate`.
- Se a resposta não tem plano **ou o modelo limpou a lista** (`rows` vazio), o painel se esconde; antes, um plano apagado por outro meio ficava na tela até o `⌫` ou um reload.
- `dismissedRev` (estado do componente, não persistido) esconde o painel até um novo `rev`, ou seja, até o próximo enhance manual; auto-plano e `todo_write` não reexibem o painel. `⌫` confirma (`window.confirm`) → `DELETE` → host apaga a árvore de estados e cancela o agente e os subagentes (`agent.cancel({ kind: 'user' })` e `ctx.subagents.interrupt`).
- O `DELETE` do `⌫` é aguardado: o painel só chama `setState(null)` com `response.ok`; um HTTP de erro mantém o painel e mostra `panel.clearFailed` (localizada, com fallback embutido) num `role="alert"`, e um segundo clique enquanto o DELETE está em voo é ignorado (`clearing`). A mensagem some na próxima tentativa e na troca de sessão.
- Ao mudar `sessionId`, o efeito do poll zera o snapshot, `dismissedRev` e o erro **antes** do primeiro GET da nova sessão: o render não reutiliza as linhas da sessão anterior.
- O listener de Ctrl/Cmd+Z só age quando o foco não está num campo editável fora do composer (`input`, `textarea`, `contenteditable` ou `role=textbox`): campos de texto alheios mantêm o undo nativo. O snapshot continua one-shot e não é consumido por atalhos bloqueados; quando o undo é aplicado, o evento chama `preventDefault()`.
- O `finally` de um enhance só limpa `abortRef` se o controller ainda for o dele (`abortRef.current === controller`): a liquidação tardia de um request já abortado não derruba mais o cancelamento do request novo.
- **Troca de sessão no meio do enhance**: `conversation.input.right` é um slot `session` e o renderer do DSH o **remonta** por sessão (`StrictSessionEntry`, key pelo binding de sessão). O cleanup de unmount **não aborta mais** o POST; `enhanceRuns` / `enhanceInbox` / `enhanceWatchers` (por `sessionId`, no closure do `apply`) mantêm o pedido, reatam `loading`/cancel ao remontar e entregam o resultado ao watcher da sessão de origem — ou o guardam na inbox até o próximo mount **dessa** sessão. A inbox só é drenada depois que o bridge `useInput` reporta (ou no fallback DOM); as verificações de edição/fase e o snapshot de undo continuam em `consumeRef`. Não há persistência no estado: um reload no meio perde a inbox (o plano salvo pelo host continua). Só o clique em Cancelar aborta.

### 3.6 Hierarquia de subagentes

Cada subagente local tem **sessão própria**, e a lista do `todo_write` pertence a uma única sessão de agente (`tool-todo`: "single owner"). O plugin liga as listas numa árvore:

- `ctx.on('subagent/start', info)` com `info = { runId, provider, parentSessionId, id, local }` (DSH 44.7.0). Registra `subagentLinks[id] = { parentSid, anchor, name, provider, createdAt }`. O evento dispara **a cada residência** (também ao retomar), então um vínculo existente nunca é sobrescrito.
- `anchor` = conteúdo normalizado da task **em andamento** do pai nesse momento (senão a primeira pendente, senão a primeira). Na composição, as tasks do filho aparecem logo abaixo da task âncora do pai, como sub-tasks. Se a âncora sumiu (o pai reescreveu a lista), usa a task `in_progress` atual e, por último, a primeira.
- Recursivo: filho de filho vira sub-sub-task, sem limite prático de profundidade (`MAX_DEPTH = 10000`, no total `MAX_TASKS = 10000` linhas). `composeRows` é **iterativo** (pilha explícita, conjunto de visitados contra ciclos), testado com 1.500 níveis. O nome vem de `ctx.subagents.namesOf(agent).self` (opcional).
- Poda: só sessões-raiz contam para o limite de 200; os filhos vivem e morrem com a raiz, então uma cadeia nunca é cortada no meio.
- `DELETE` apaga a árvore inteira e para o trabalho: `ctx.subagents.interrupt(child, { kind: 'user' })` em cada descendente (ou `agent.cancel` como fallback) e `agent.cancel({ kind: 'user' })` na raiz.

### 3.7 Reconciliação com o log da sessão

O log da sessão é a fonte da verdade (event-sourced; o `todo/write` é reconstruído no replay). Na primeira `GET` de cada sessão por processo, se há agente vivo, o host varre `session.snapshotEvents()` de trás para frente, acha o último `todo/write` e, se a lista difere do estado em memória, faz o fold dele. Se a sessão tem watermark de Clear, um achado com índice abaixo dele é descartado (o Clear continua valendo depois do restart); um índice posterior é aceito e consome o watermark. Isso cobre sessões reabertas, JSON perdido ou desatualizado, e eventos ocorridos com o plugin desligado. Se a API não existir, nada muda; se a varredura **falhar** (sessão fria ou pela metade logo após um restart do host), nada muda **mas a causa vai para o console** (`[enhance-prompt] session log read failed:` / `log reconciliation failed`), nunca em silêncio.

O caminho do `GET` é **autocontido**: qualquer exceção inesperada (composição das rows, árvore de subagentes corrompida, query malformada) é logada **com stack** (`[enhance-prompt] Task Plan GET failed …`) e respondida com **200** e um plano vazio bem-formado — o painel nunca recebe um 500 da rota (um 500 ao vivo congelou o painel num snapshot antigo `0/6`). Pelo mesmo motivo o **cliente nunca falha em silêncio**: resposta não-2xx, `fetch` rejeitado ou corpo malformado são reportados no console do navegador (`[enhance-prompt] Task Plan poll …`), o último estado e o stamp `since` são mantidos, e o próximo poll bom recupera. Um corpo de erro **não** é tratado como "sem plano" (o painel não some).

---

## 4. Rotas HTTP

Base: `/plugin/enhance-prompt` (handler Node `IncomingMessage`/`ServerResponse` — **não** Fetch API).

| Método | Entrada | Saída | Notas |
|---|---|---|---|
| `POST` | `{ text, sessionId, detailLevel?, taskPlan? }` | `{ enhanced, tasks[], mode, taskPlan, rev, context, usage, usageTotals }` | 415 (content-type), 413 (>100 KB), 400 (JSON inválido/texto vazio/`sessionId` ausente, vazio ou não-string), 404 (`sessionId` desconhecido com sessões vivas), 409 (nenhuma sessão viva), **500** para qualquer falha de `enhanceText` (inclui rate limit, timeout e modelo ausente, com a mensagem em `error`; não existe 429). **Nunca há fallback para o último agente** |
| `GET` | `?session=<id>&since=<stamp>?&ui=1` | `{ planId, rev, mode, tasks[], todos[], source, updatedAt, stale, staleAt, running, stamp, rows[], usage, panel, hideNativeTodoCard, ui }` | **Isolamento estrito**: sessão desconhecida/ausente → `{ planId: null, tasks: [], todos: null, rows: [] }` (sem fallback global). `rows` já inclui os subagentes da sessão. Com `since` igual ao `stamp` atual → `{ planId, stamp, unchanged: true, ui }`. Na primeira chamada de cada sessão reconcilia com o log. As três respostas GET (sem-árvore, `unchanged` e completa) carregam `panel` e `hideNativeTodoCard` (opções da UI do client, BR-159) e `ui: { en, pt }` — os dicionários `ui.*` dos locales do pacote, lidos no `apply()`. `Cache-Control: no-store` |
| `PATCH` | `{ sessionId, taskPlan }` | `{ ok }` | Alimenta o auto-plano. 400 em JSON inválido; sem validação de content-type nem de tamanho |
| `DELETE` | `?session=<id>` | `{ cleared, descendants }` | Apaga plano e subárvore de subagentes, cancela agente + subagentes (best-effort) e grava o watermark durável do Clear (`clearedLogs`) para a raiz e os descendentes |
| `OPTIONS` | — | 204 | Preflight (mesma origem, sem headers CORS) |

**Segurança da rota**: o handler recebe o `peer` (`PeerScope`) como terceiro parâmetro. O `Principal` base só tem `{ kind: 'owner' }` e é extensível por outros plugins, então qualquer `principal.kind` diferente de `owner` recebe **403**; um `peer` ausente continua passando pela checagem de dono (comportamento intencional coberto pelo TC3) e segue para a validação de método/content-type. O `webServer.register` declara `auth: 'required'` **explicitamente** (não depende do padrão do `dsh-host-webserver`) e `engines.dsh` fica em `>=0.3.0-rc.3` (não `>=0.3.0`: o DSH 0.3.0 estável ainda não existe e o rc.3 instalado recusaria o plugin), excluindo hosts que ignoram `WebRoute.auth`; por ser de mesma origem, o plugin **não envia headers CORS** (o `*` anterior era desnecessário). Uma sessão roda um aprimoramento manual por vez (erro `An enhancement is already running for this session`).

**Ponto crítico**: handlers HTTP rodam **fora do contexto Cordis ativo** — todos os serviços (`llm`, `agents`, `commands`, `webServer`, `workingDirectory`) são **capturados como variáveis locais no `apply()`** e usados por referência.

---

## 5. UI Client

### Slots

| Slot | Entrada | Escopo |
|---|---|---|
| `conversation.input.right` | Card `[D/Q] [✨] [✓]` | session |
| `conversation.composer.dock` | Painel Task Plan (row própria abaixo das infos do composer) | session |
| `tool.call.toolview` (keyed, `key: 'todo_write'`, `priority: -1`) | Sombra do cartão nativo de `todo_write`: um componente que devolve `null`, registrado só enquanto o Task Plan está ligado (BR-159) | session |

Registro padrão: `ctx.slots.inject(slot, () => ctx.slots.register({ name, id, order, label, inject }, Component))`.

Sombra keyed (cartão nativo): `ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'todo_write', priority: -1 }, HiddenTodoRow))`. Em um slot `kind: 'keyed'` as entradas com a mesma chave convivem pela **`priority`** (ascendente; as visões nativas ficam em `0`) e **renderiza a entrada viva de menor prioridade**; descartar o registro devolve a visão nativa. Mesma chave **e mesma prioridade** que outro registro lança erro nomeando o ocupante — por isso `-1` e não `0` (ver abaixo, "Cartão nativo de `todo_write`").

### Rascunho do composer

O client lê o rascunho pelo hook documentado `useInput` (props padrão do slot `session`), num componente separado (`DraftBridge`) atrás de um error boundary (`DraftBoundary`): se o hook faltar ou lançar, o botão volta a ler o DOM do Lexical (o erro #311 do passado veio de chamar o hook no componente principal). Seletores devolvem primitivos (`draft`, `occurrences.length`, `phase`), sem risco de re-render infinito. `InputState.draft` é a projeção de texto do editor com os chips expandidos (melhor que `textContent`), `occurrences` conta os chips de referência e `phase !== 'plain'` significa editor somente leitura (o ✨ fica desabilitado). `inputActions.setDraft(text)` **remove os chips** por contrato; por isso, com referências no rascunho, o client pede confirmação antes de aprimorar. O painel mostra `⚡` com os tokens gastos pelas chamadas do plugin e se esconde com `panel: off`.

### Largura do painel

Medida **ao vivo** do card do input: `document.querySelector('[data-composer-dock]').parentElement` → `getBoundingClientRect().width` × **0.9** (5% de recuo por lado), com `ResizeObserver` + `resize`. Layouts laterais (`fixed`, 310 px, `maxHeight` `min(64vh, 560px)`, offset de 14 px, `top: 56` nos superiores) usam `ReactDOM.createPortal(document.body)` quando disponível (overlays fixed dentro do composer docked podem ser contidos por ancestrais).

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

### Strings de UI dinâmicas (BR-156)

Todo texto visível do card e do painel passa por `uiText`/`uiTemplate` sobre `data.ui[locale]` (o card lê o dicionário no mount com **um** `GET ?ui=1` por `sessionId`; o painel consome `data.ui` do poll GET). `localeId()` mapeia idiomas `pt*` do `navigator.language` para `pt` e qualquer outro para `en`; fallback de rede, resposta não-JSON, `ui` ausente ou chave não-string caem nas strings embutidas em inglês. As chaves `ui.*` agora cobrem tooltips/aria labels, confirms, erros, avisos e dicas das linhas; o teste de locale exige paridade en/pt e que toda chave seja usada. Ids internos de `aria-label` (`clear`, `toggle`, `export-md`, …) continuam estáveis como seletores. A resposta tardia após o unmount é descartada por guard `stopped`.

**Legendas ao hover (`title`)**: todo controle acionável tem `title` localizado — os botões de ação do painel (`toggle`, `layout`, `clear`, `export-md`, `export-json`, `close`), os handles de resize, os botões do card, além do header clicável, dos selos `LIVE`/`PLAN`, da barra de progresso e do label numérico de estatísticas (`2/8+1 · 21% · ~380m` → `panel.statsTitle`, com a legenda do formato). O `title` vem do mesmo dicionário servido (fallback embutido em inglês) e o `aria-label` continua sendo o id estável usado pelos testes.

### Cartão nativo de `todo_write` (BR-159)

Cada chamada `todo_write` faz o DSH desenhar um **cartão de checklist** na conversa (`@deepseek-ai/dsh-client-ui-tool`, `toolviews/todo-row.tsx`: registro keyed `key: 'todo_write'` no slot `tool.call.toolview`). Nem a tool (`dsh-tool-todo`) nem a UI de tools têm opção para escondê-lo, e como o shim do plugin usa o mesmo nome de fio (`TODO_WRITE_TOOL`), o cartão aparece em qualquer preset. Com o painel ligado, ele é uma segunda cópia, mais pobre, do plano — sem progresso, sub-tasks nem uso.

**Como a sombra funciona**: o client registra uma visão com a mesma chave e `priority: -1` — abaixo da nativa (`0`) — que devolve `null`; a chamada atômica desenha exatamente o que a visão devolve (`ToolCallTree.tsx`: `renderSlot('tool.call.toolview', …)`), então não sobra cartão vazio. **Descartar o registro devolve a visão nativa na hora**: é o que o ✓ faz, sem F5. Armadilha: mesma chave **e mesma prioridade** que outro registro (outro plugin sombreando o `todo_write` em `-1`) lança erro nomeando o ocupante; o registro vai num `try/catch` que avisa no console uma vez por tentativa e deixa o cartão nativo em paz (nova tentativa só no próximo ciclo off/on do ✓). `tool.call.toolview` não entra no `dsh.client.inject` do `package.json`: a ordem em relação ao `dsh-client-ui-tool` não importa (prioridades diferentes), e declarar essa dependência bloquearia o módulo onde o pacote não existisse.

**Quando a sombra existe**: `hideNativeTodoCard && !panelOff && isTaskPlanEnabled()` — ou seja, só enquanto o painel pode substituir o cartão (`hideNativeTodoCard: false` ou `panel: off` o mantêm). As duas opções chegam ao client por dois caminhos: (1) o `apply(ctx, config)` do módulo cliente recebe a config da linha do plugin sincronizada pelo carregador (`dsh-client-modules`, `src/client/entries.ts`: módulo cliente **sem** `Config` exportado recebe a config da linha — o nosso `client.js` não exporta); (2) rede de segurança, o Host repete `panel` e `hideNativeTodoCard` em **toda** resposta do `GET` (sem-árvore, `unchanged` e completa), lidos antes do corte `unchanged` — uma mudança vinda pelo `GET` sincroniza a sombra na hora. A transição é única por estado (flag `todoViewOn`): um `inject` ao ligar, um dispose ao desligar, tolerando um slot que não devolva disposer. O listener do evento de toggle (`dsh-enhance-prompt-taskplan-change`) e o registro saem no dispose do plugin.

### Preferências do client (`localStorage`)

| Chave | Valor |
|---|---|
| `dsh-enhance-prompt-taskplan` | `'1'`/`'0'` (toggle; ausente = ligado) — liga/desliga também a sombra do cartão nativo (BR-159) |
| `dsh-enhance-prompt-task-layout` | `bottom` \| `right-bottom` \| `right-top` \| `left-top` \| `left-bottom`. Nos quatro layouts laterais (cartão fixo de 310px, `overflow: hidden`) o header **quebra linha** (`flex-wrap: wrap`, `row-gap` 6px) para nenhum controle ser cortado, e a linha quebrada (contadores + botões) fica **centralizada** (`justify-content: center`; a 1ª linha não se move porque a barra de progresso tem `flex: 1` e a preenche); no `bottom` segue numa linha, título à esquerda |
| `dsh-enhance-prompt-task-size` | `{"width":<int>,"height":<int>}` dos painéis flutuantes — **um tamanho só, compartilhado** pelos quatro layouts laterais. Gravado apenas no `pointerup` (não a cada movimento). Ausente/corrupto = padrão (`width` 310, altura `min(64vh, 560px)`). Redimensionamento: só as **bordas livres** recebem alça (a âncora nunca se move — em `right-bottom` as bordas móveis são a esquerda e o topo, e o canto fica no topo-esquerdo); canto = largura+altura, borda vertical = largura, borda horizontal = altura. **Clamp** sempre: largura em `[220, vw−28]`, altura em `[160, vh−70]` — o painel nunca sai da tela. Duplo clique numa alça = tamanho padrão (`null` gravado). Listeners de `pointermove/pointerup` no `document` só durante o arrasto (removidos no `pointerup` e no unmount) |

---

## 6. APIs Cordis/DSH utilizadas

| API | Uso |
|---|---|
| `export function apply(ctx, config)` | Ponto de entrada do Host; config lida do parâmetro (não usar `export const Config` em plugin JS puro — causa erro de `validate`) |
| `ctx.llm.stream({ provider, model, messages, signal })` | Chamada LLM em stream; chunks por `chunk.type` |
| `ctx.commands.register(...)` | Comando `/enhance` |
| `ctx.webServer.register({ kind: 'exact', path, handler })` | Rotas do plugin; retorna disposer |
| `ctx.on('session/event', (session, event) => …)` | Feed pós-commit de eventos da sessão |
| `ctx.on('agent/error', { agent, turn, step, error })` | Erros de step/turn |
| `ctx.on('subagent/start', { runId, provider, parentSessionId, id, local })` | Liga a sessão do filho à do pai (3.6) |
| `ctx.systemPrompt.context({ name, order, text, interpolate })` | Contexto dinâmico durável (instruções do auto-plano); `text(assembleCtx)` recebe `assembleCtx.agent` |
| `ctx.tools.include(registry)` / `ctx.tools.get(name, agent)` | Registro do shim na visão herdada dos agentes; `get` por agente decide a visibilidade (a camada própria do preset sombreia a herdada) |
| `AgentToolRegistry` (`@deepseek-ai/dsh-tools/pipeline`) + `defineTool` (`@deepseek-ai/dsh-tools`) | Shim `todo_write` mostrado por agente via `registry.set(agent, names)`; validação de schema e erros `ToolArgsError`/`ToolContextUnavailableError` |
| `ctx.on('agent/created', { agent })` | Callback serial/awaited na criação do agente: sincroniza o shim (protegido — um throw falharia a criação) |
| `agent.inject(UserMessage)` | Entrega do plano por inbox na persona completa (`form: 'notice'`, `kind` próprio; fica pendente até o próximo step) |
| `agent.cancel({ kind: 'user' })` / `ctx.subagents.interrupt(id, { kind: 'user' })` | Parar o trabalho (⌫); `Agent` não tem `stop()` nem `interrupt()` |
| `session.deriveMessages()` / `session.snapshotEvents()` | Histórico para o contexto Deep e reconciliação; `session.events`, `session.log` e `readEvents()` não existem |
| `ctx.subagents.namesOf(agent)` | Nome do subagente (opcional) |
| `ctx.llm.prepareCall(config, signal, configure)` | Metadados do modelo (`reasoning.efforts`, `defaultMaxTokens`) e controles da chamada; `prepared.stream` |
| `GenerateOptions.system` / `maxTokens` / `reasoningEffort` / `temperature` | Prompt de sistema avulso e controles de custo |
| chunk `{ type: 'usage', usage }` | `TokenUsage` (`inputTokens`, `outputTokens`, `reasoningTokens`, `cacheReadTokens`) |
| `PeerScope.principal` (3º parâmetro do handler) | Autorização por tipo de principal |
| `useInput(selector)` (props do slot) | Rascunho semântico, `occurrences`, `phase` |
| `ctx.agents.get(sessionId)` / `.list()` | Resolução do agente/modelo |
| `ctx.workingDirectory.get(session)` | Diretório efetivo da sessão |
| `window.__ModuleLoader__.load({ id, factory })` | Registro do Client (id = nome do pacote npm) |
| `ctx.slots.inject / ctx.slots.register` | UI nos slots; `inject: sessionId => props` fornece o sessionId exato. Slot keyed: `{ name, key, priority }` — mesma chave convive por prioridade e a menor viva renderiza (sombra do cartão `todo_write`) |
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
| 9 | Plugin dentro do OneDrive → link do profile quebrou após kill (`cannot resolve profile bundle`) | Manter o código-fonte em disco local, fora de pastas sincronizadas |
| 10 | Fallback "sessão mais recente" no GET vazava planos entre sessões | GET **estrito** por `sessionId` exato (hook `inject` do slot) |
| 11 | Enhance substituía o plano em andamento | `mergeTaskLists`/`mergeLiveTodos` — soma com dedup; remoção só pelo modelo ou ⌫ |
| 12 | Painel espremido ao lado das stats no dock | `flex-wrap` no `[data-composer-dock]` + wrapper `order: 99` com largura medida |
| 13 | `todo_write` exige lista inteira e conteúdo não-duplicado | Seção `## Task Management` explicita o contrato no prompt aprimorado; `parseTaskList` deduplica |
| 14 | `tool/call` é log-only e gravado **antes** da execução; espelhar o `todo_write` ali mostrava listas rejeitadas pela validação | Só o `todo/write` commitado altera a lista |
| 15 | A falha de uma tool não está em `tool/call` e sim em `tool/result` (`message.isError`, `error.code`); a auto-correção nunca disparava | Listener em `tool/result`, com `callId → name` vindo do `tool/call` e filtro de aborts/negações |
| 16 | `todo_write({ todos: [] })` (limpar a lista) fazia o painel exibir o plano antigo todo pendente | `todos: []` é estado próprio; o painel se esconde |
| 17 | `agent.stop()`/`agent.interrupt()` não existem: o ⌫ nunca parava o agente | `agent.cancel({ kind: 'user' })` e `ctx.subagents.interrupt` |
| 18 | `session.events`/`session.log`/`readEvents()` não existem: o contexto de conversa do modo Deep ficava vazio sem aviso | `session.deriveMessages()` (fallback `snapshotEvents()`), com aviso e `context` na resposta |
| 19 | `user/message` também é emitido para contexto injetado, lembretes e mensagens entre agentes | Filtro `source.kind === 'user'` no auto-plano e no contexto |
| 20 | Cada subagente tem lista própria (single owner) e `subagent/start` repete a cada residência | `subagentLinks` por filho, sem sobrescrever; composição em árvore |
| 21 | Doc mais nova descreve `AssembleContext.session`; o DSH 44.7.0 expõe `agent` | O contexto dinâmico aceita `agent.session.id` e `session.id` |
| 22 | Ids de plano colidindo (T1, T2…) numa segunda geração quebravam os chips de dependência | `mergeTaskLists` remapeia `dependsOn` |
| 23 | Auto-plano ligado por padrão disparava uma chamada Deep completa por mensagem (≈4,6k tokens), inclusive em "sim, pode fazer", sem teto, com raciocínio padrão e sobreposta | `autoPlan: smart`, chamada só de plano, uma por vez, teto por hora, `maxTokens` e menor esforço |
| 24 | O `token-meter` só soma `assistant/message`; chamadas diretas a `ctx.llm.stream` não aparecem | Contadores próprios a partir do chunk `usage` (`⚡`) |
| 25 | Cancelar no browser não cancelava a chamada ao LLM no host | `res.on('close')` → `AbortController` |
| 26 | `signal \|\| timeoutController.signal` desligava o timeout de 120 s quando o `/enhance` passava um signal | `AbortSignal.any([signal, AbortSignal.timeout()])` |
| 27 | Rate limit gravado antes do sucesso bloqueava o retry de uma chamada que falhou | Marca o horário só no sucesso |
| 28 | `inputActions.setDraft` remove chips de referência; o `textContent` do DOM não é o rascunho semântico | `useInput` + confirmação quando há chips |
| 29 | Rota sem checagem de principal e com `Access-Control-Allow-Origin: *` | 403 para quem não é `owner`; sem CORS |
| 30 | O erro do LLM vem em `chunk.reason.failure` (DSH 44), não em `chunk.failure`: falhas reais (chave inválida, limite de contexto) viravam "resposta vazia" | Lê `reason.failure` (e `chunk.failure` legado); `aborted` só é erro quando não fomos nós |
| 31 | Com o teto de saída, a resposta pode terminar no meio do `<task_list>` e a metade do JSON ia para o rascunho | `parseTaskList` remove todos os blocos e qualquer bloco pendurado; `truncated` avisa o usuário. O aviso é **persistente** (não usa o timer de 5 s do erro) e é limpo no início da próxima chamada do ✨ |
| 32 | `⌫` e o próximo poll: `reconcileFromLog` ressuscitava a lista limpa a partir do log | `DELETE` marca a sessão como já reconciliada |
| 33 | Plano acrescentado depois que o anterior terminou ficava invisível ao modelo (`source === 'live'` calava o contexto) | `dueTasks` por sessão, limpas pelo próximo `todo/write` |
| 34 | O resultado do ✨ sobrescrevia o que o usuário digitou durante a espera | O client compara o rascunho atual com o enviado, confirma e descarta se a fase não é `plain` |
| 35 | Instruções que começam com "ok"/"pode"/"vai" eram tratadas como confirmação; um item `Debug:` pendente travava o auto-plano | Confirmação = até 8 palavras; Debug automático não conta |
| 37 | Kill forçado dentro da janela de 500 ms perdia o último `todo/write`; perfil novo sem diretório não persistia nada (falha silenciosa); duas instâncias no mesmo profile sobrescreviam uma à outra | `todo/write`/plano gravam na hora; `mkdirSync` recursivo; merge ao salvar (`mergeWithDisk`) sob trava de arquivo e tmp único por processo |
| 36 | `since=<stamp>` escondia mudanças só de uso (⚡ parado) e o POST aceitava corpo `null`/`{"text":5}` com 500 | O stamp inclui o uso; corpo inválido = 400; PATCH também tem teto de 100 KB |
| 38 | Sem card mensurável (`dock` ausente/largura 0) o rodapé herdava `90%` de nada, deformando o painel | Fallback do rodapé = `100%` da largura do dock (BR-135) |
| 39 | Erros comuns sumiam em 5 s, mas o aviso de truncamento também sumia — o usuário não entendia por que o prompt veio cortado | Estado `warn` separado do `error` efêmero: aviso persiste até a próxima chamada do ✨ (BR-147) |
| 40 | Depois do ✨ não havia volta: só Ctrl+Z nativo do editor (que não restaura o `setDraft`) | Undo próprio: snapshot do rascunho pré-✨ + listener `document` `keydown` (Ctrl/Cmd+Z, sem Shift, one-shot, só no modo bridged com `setDraft`); novo ✨ substitui o snapshot (BR-154) |
| 41 | Tooltip do ✨ e título do painel eram apenas em inglês, embora o pacote já shipasse locales | Locales servidos na rota (`ui: { en, pt }`), consumidos via `GET ?ui=1` (card) e no poll (painel), com fallback embutido (BR-156) |
| 42 | `window.confirm` que lança: apagar o plano tratava como cancelado, mas chips/substituição tratavam como confirmado — assimetria aparente | Deliberada: ação destrutiva falha fechada (o ⌫ nunca apaga por acidente); substituição é não-destrutiva (o original fica na mensagem e é desfazível com Ctrl+Z), então falha aberta para não travar o fluxo (S-3) |
| 43 | Nos quatro layouts laterais o painel é um cartão fixo de 310px com `overflow: hidden`, mas o header era um flex `nowrap` com título, modo, toggle, barra, contadores e 5 botões — todos `flexShrink: 0`: os controles finais (layout, ⌫, MD, `{}`, ×) eram cortados e o usuário perdia o único caminho de volta ao layout `bottom` | Header com `flex-wrap: wrap` + `row-gap` 6px nos layouts laterais; `bottom` segue numa linha (checagem ao vivo v1.6.4, item g) |
| 44 | Resposta não-2xx do `GET` era parseada como JSON: o corpo `{"error": …}` (sem `planId`) caía no ramo "sem plano" e **escondia o painel**; `fetch` rejeitado mantinha o snapshot antigo sem nada no console — um 500 ao vivo congelou o painel em `0/6` sem pista | O poll reporta `HTTP <status> <corpo>` / rejeição / corpo malformado no console, **mantém** o último estado e o stamp `since`, e recupera no próximo poll bom; corpo de erro nunca é tratado como "sem plano" |
| 45 | `lastTodoWriteFromLog` e `reconcileFromLog` tinham `catch {}` bare: a causa de uma leitura de log falhando (sessão fria logo após restart do host) sumia; e o `GET` podia responder 500 bruto pelo `catch` da rota | Causa logada nos dois pontos; o `GET` é autocontido: qualquer throw é logado **com stack** e respondido com **200** e plano vazio (corpo sempre parseável, mesmo com headers já enviados) |
| 46 | Preset `minimal` não monta `@deepseek-ai/dsh-tool-todo` e persona `complete: true` descarta todo contexto dinâmico: o painel congelava em `PLAN 0/N` (`source=plan`, sem todos) — o modelo nunca recebia as instruções | Shim `todo_write` por agente num `AgentToolRegistry` incluído em `ctx.tools` (visível só onde o preset não traz a tool) + entrega das `dueTasks` por `agent.inject` quando o último `system/message` marca a persona como completa (v1.8.0, ver 3.3.2) |
| 47 | O resolver do DSH só roteia `@deepseek-ai/*` de pacote linkado se o nome estiver declarado em `peerDependencies` do plugin — sem isso o import do peer falha em produção apesar de passar nos testes com hook | Peer **opcional** `@deepseek-ai/dsh-tools` no `package.json`; onde ele falta, `loadDshTools()` = `null` degrada sem quebrar (v1.8.0) |
| 48 | O peer `@deepseek-ai/dsh-tools` do npm não expõe `./pipeline` (só a build 0.3.0 do bundle) e um plugin linkado por junction resolve imports por *realpath*, sem `node_modules` no caminho — o import bare nunca funcionava em produção, apesar de `peer: true` no resolver do host | `loadDshTools()` tenta primeiro specifiers absolutos no app bundle (`<dir do exe>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/*`) e cai para o bare depois (v1.8.1) |
| 49 | `ctx.tools` só existe no escopo do agent preset: a instância raiz registrava o shim num serviço que ela própria não enxergava (`toolsService: absent` mesmo com o peer OK) | O shim é montado por uma segunda instância na composição do preset (`shimOnly: true`); a raiz mantém painel/✨//enhance (v1.8.1) |
| 50 | O Cordis só inicia um plugin quando todos os serviços do `inject` estático resolvem; sem `tools` nessa lista (a raiz não pode declará-la), a instância do preset arrancava antes do serviço e via `ctx.tools === undefined` | Espera pelo serviço com `ctx.inject(['tools'], cb)` — o contrato que o `dsh-tool-fs` declara estaticamente para `attachments`; o `dispose` cancela a espera pendente (v1.8.1) |
| 51 | Clique duplo no ✨ (ou um segundo ✨ no mesmo rascunho) empilhava dois planos: o dedup é por texto exato, a paráfrase do LLM não colidia, e as tasks do primeiro plano ficavam pendentes para sempre — o modelo só recebia a lista do segundo | Um ✨ manual supersede as tasks do ✨ anterior enquanto nenhum prompt direto foi enviado na sessão (`lastManual.userSeq`); log ilegível → merge (v1.8.2) |
| 52 | Automatizar a linha `shimOnly` do preset pelo `dsh.bundle.patch` do plugin: o dialeto só anexa rows de topo/`group: true`; tocar num preset é override por `id` que troca o `config` inteiro | Não automatizar de propósito — o bundle congelaria a lista de plugins do preset para todo usuário e perderia para o `cordis.patch.yml` do perfil; a linha fica como passo manual documentado no README (v1.8.2) |
| 53 | Com o painel ligado, cada `todo_write` desenhava também o cartão de checklist nativo do DSH: duas listas da mesma coisa na conversa, e nem `dsh-tool-todo` nem a UI de tools têm opção para esconder o cartão | Sombra no slot keyed `tool.call.toolview` com a mesma chave (`todo_write`) e `priority: -1`: a entrada viva de menor prioridade renderiza, então a sombra (devolve `null`) substitui a nativa e descartá-la a devolve na hora — o cartão segue o ✓ sem F5. Mesma chave + mesma prioridade lança erro (daí `-1`, com `try/catch`); `hideNativeTodoCard: false` ou `panel: off` mantêm o cartão (v1.9.0) |
| 54 | `⌫` só era durável até o próximo restart: `reconciled` vivia em memória, então a primeira `GET` de uma instância nova relia o último `todo/write` do log durável e trazia o plano apagado de volta | `DELETE` grava `clearedLogs` (`{ at, watermark }` por sessão; também para os descendentes); a reconciliação ignora `todo/write` com índice abaixo do watermark e o consome num write novo; `loadState` descarta `todoState` anterior ao mark; watermark `null` (log ilegível) falha fechado |
| 55 | O `finally` de um request abortado fazia `abortRef.current = null` sem checar identidade: se um request novo já tinha começado, o botão perdia o controller e não conseguia cancelá-lo | Só limpa se `abortRef.current === controller`; teste abort A → inicia B → A liquida → cancela B |
| 56 | O undo de Ctrl+Z era um listener global do `document` e substituía o rascunho mesmo com foco em outro campo editável | O listener só age fora de um campo editável alheio ao composer; aplica `preventDefault()` no atalho tratado |
| 57 | POST sem sessionId caía no agente mais recente: usava modelo/contexto de outra sessão e gravava o plano na sessão errada | `sessionId` obrigatório e string não vazia (400), desconhecido com sessões vivas (404), sem sessões vivas 409; nunca fallback (A2) |
| 58 | `countDirectUserMessages` chamava `isDirectUserMessage(e.data)` em todo evento: `todo/write`/`tool/call`/`turn/start` entravam na conta e quebravam o supersede v1.8.2 | Só `e.type === 'user/message'` conta (B1) |
| 59 | Resposta vazia do modelo lançava antes do `addUsage`: chamada faturada não aparecia no ⚡ | `addUsage` antes do throw no caminho vazio (B2) |
| 60 | `catch {}` no feed de sessão/builders/auto-plan sumiam com a causa | `console.warn` com tipo do evento/sessão e mensagem; mesmo retorno seguro (B6) |
| 61 | `reconciled.add` antes de ler o log: um throw transitório desligava a reconciliação para sempre | Marca só após leitura/fold bem-sucedidos; `null` (ilegível) continua retentável; consumir watermark com write ao vivo também marca (C2) |
| 62 | Auto-plano em voo continuava após `dispose` e podia gravar estado da instância morta | `AbortSignal` de vida; dispose aborta e suprime o aviso; teste com stream controlado (C3) |
| 63 | Poll de 1,5 s rodava com Task Plan OFF/`panel:off`/aba oculta | Efeito só com Task Plan ON e painel ativo; pausa/retoma em `visibilitychange`, cleanup do listener (C4) |
| 64 | Strings visíveis misturavam pt/en e 6 chaves `ui` estavam mortas | `uiText`/`uiTemplate` para todo texto visível; dicionários en/pt completos; 4 chaves mortas removidas; teste de paridade/uso + dicionário pt (B4) |
| 65 | `looseDepth` morto, `shimDiag.shown` inflado a cada `turn/start`, `peerError` = `"null"` para exports malformados | Campo removido; `shown = shimShownFor.size`; erro explícito "unexpected exports..." (C8) |
| 66 | Watermark só por índice: log compactado/reescrito podia identificar a lista errada | `digest` SHA-256 do prefixo; mismatch → fail-closed com aviso; write ao vivo ainda recupera (B3) |
| 67 | O estado em memória de outra instância só era visto após reload: um GET não enxergava o que outro processo já tinha gravado no mesmo profile | `syncStateFromDisk` no GET relê o arquivo e adota entradas mais novas pelos carimbos (`updatedAt`/`at`/`createdAt`), inclusive uso e vínculos; um mark de Clear apaga o `todoState` coberto e um estado mais novo que ele o supersede; arquivo malformado só avisa. Testes: escrita de outra instância, filho de SO real visto pelo pai vivo, Clear entre A/B e escrita nova revivendo a sessão |
| 68 | Troca de sessão durante o enhance: o slot de input é remontado por sessão e o cleanup de unmount abortava o fetch; o host salvava o plano, mas o prompt aprimorado se perdia ao voltar | Estado do pedido por `sessionId` fora do componente (`enhanceRuns`/`enhanceInbox`/`enhanceWatchers`); unmount não aborta, o resultado é entregue ao watcher da sessão ou fica na inbox até o próximo mount da **mesma** sessão; edição manual, fase bloqueada e undo continuam protegidos. Testes cobrem resultado em B, retorno com pedido ainda em voo, troca múltipla e confirmação de edição |
| 69 | Revisão do catálogo awesome-dsh-plugin: rota HTTP sem `auth` explícito e `engines.dsh` ainda `^0.3.0-rc.3` | `webServer.register` declara `auth: 'required'`; `engines.dsh` vira `>=0.3.0-rc.3` (exclui hosts que ignoram `WebRoute.auth`; `>=0.3.0` foi revertido porque o DSH 0.3.0-rc.3 instalado recusa carregar). A checagem de dono ficou como estava: só recusa quando há `peer` não-owner; `peer` ausente continua intencionalmente sem 403 pelo plugin (TC3 inalterado) |

---

## 8. Limites e segurança

| Proteção | Valor |
|---|---|
| Comprimento máx. do prompt | 10.000 chars (truncado com marcador) |
| Body HTTP máx. | 100 KB (413) |
| Timeout LLM | 120 s |
| Rate limit (aprimoramento manual) | 1 req / 3 s, **global** (variável de módulo, não por sessão); auto-plano ignora |
| Auto-plano | cooldown 5 s/sessão; `smart`: texto ≥ `autoPlanMinChars` (default 40, clamp mínimo de 8) · `always`: sem filtro de tamanho · geração sem tasks é grátis (não conta usage/cooldown/teto) |
| Geração do LLM (`parseTaskList`) | ≤ 30 tasks, `content` ≤ 300 chars, ≤ 5 `dependsOn` por task |
| Content-Type | `application/json` obrigatório (415) |
| CORS | nenhum header CORS é enviado (rota same-origin); métodos aceitos: `GET, POST, PATCH, DELETE, OPTIONS` |
| Tasks por plano / todos ao vivo / linhas compostas | 10.000 cada (`MAX_TASKS`; mantém as mais recentes) |
| Profundidade de subagentes / vínculos | 10.000 / 10.000 (`MAX_DEPTH`) |
| Auto-debug tasks | máx. 3 por plano |
| Persistência | retenção 7 dias, máx. 200 sessões-raiz (filhos não contam), escrita atômica |
| Painel | janela de 400 linhas; indentação visual até 12 níveis |
| Saída por chamada | `maxOutputTokens` 4096 (enhance), `autoPlanMaxOutputTokens` 1536 (nunca acima do teto do modelo) |
| Contexto Deep | `maxContextChars` 4.000 (usuário 600 / assistente 300 por mensagem) |
| Auto-plano | `autoPlanMinChars` 40, `autoPlanMaxPerHour` 30 por sessão, uma chamada por vez |
| Preferências / contadores | 5.000 sessões de toggle, 1.000 de uso |

### 8.1 Consumo de tokens

Estimativas com ≈3,6 chars/token, montando os prompts reais do plugin (nenhum provedor foi chamado; o consumo real vem do chunk `usage`, exposto no `⚡`):

| Chamada | Entrada | Saída | Quando |
|---|---|---|---|
| ✨ Enhance Deep | ≈2,2k (histórico longo; ≈1,3k com pouco contexto) | 0,5–1,5k | clique manual |
| ✨ Enhance Quick | ≈0,46k | 0,5–1,5k | clique manual |
| Auto-plano `smart` (Quick, só plano) | ≈0,35k | ≈0,15–0,3k | prompt substancial, sem plano ativo |
| Auto-plano antes da 1.6 (Deep, texto + plano) | ≈3,4k | ≈1,2k | **toda** mensagem de 8+ chars |
| `## Task Management` | +≈250 | n/a | no prompt (manual) ou contexto dinâmico (auto) |
| `todo_write` (do modelo) | n/a | ≈25 por task por chamada | a tool substitui a lista inteira; o texto pede lote |

Efeito líquido: o plugin **aumenta** o consumo (chamadas extras, instruções no histórico e `todo_write` mais frequente); o ganho é de qualidade e rastreio, não medido em tokens. O medidor de sessão do DSH não vê essas chamadas, por isso o contador próprio.

---

## 9. Referências

### Documentação oficial do DeepSeek Harness (usada para entender o sistema)

- **Todo subsystem** — evento `todo/write`, `TodoItem`, regras de ownership
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/todo.md>
- **`@deepseek-ai/dsh-tool-todo`** — contrato do `todo_write` (substituição de lista inteira, validação, projeção `todos`, reminders)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/todo/tool-todo/README.md>
- **`@deepseek-ai/dsh-tools` + `/pipeline`** — `defineTool` (schema, `ToolArgsError`, `ToolContextUnavailableError`) e `AgentToolRegistry` (tools por agente, `set(agent, names)`) usados pelo shim (3.3.2)
- **Grupo `packages/todo`** — mapa do grupo e pacotes
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/todo/README.md>
- **System Prompt Assembly** — `ctx.systemPrompt`, seções, contextos, `AssembleContext`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/system-prompt.md>
- **Grupo `packages/context`** — plugins de contexto de request (workspace, tempo, referências)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/README.md>
- **`@deepseek-ai/dsh-hooks-claude-code`** — ponte de hooks (`agent/pre-step`, `tools/pre-execute`, `tools/post-execute`, `agent/turn-stopping`, `subagent/*`). Usada só para entender a pipeline e as mensagens de erro (`HOOK_DENIED`); **não** documenta `agent/error`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/hooks-claude-code/README.md>
- **Sessions** — `SessionEventMap` (`tool/call` log-only antes da execução, `tool/result` com `isError`/`error`, `user/message` com `source`), `Session.deriveMessages()`, `snapshotEvents()`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session.md>
- **Core** — `Agent` (`cancel`, `inject`, `session`), evento `agent/error`, `AgentCancelCause`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/core.md>
- **Subagents** — `ctx.subagents`, `subagent/start`/`subagent/end`, `interrupt`, `namesOf`, árvore e catálogo
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md>
- **Tool Execution Pipeline** — ordem `tool/call` → execução → `tool/result`
  <https://zread.ai/deepseek-ai/deepseek-harness/17-tool-execution-pipeline>

Os formatos acima foram conferidos contra o código-fonte do DSH instalado (`dsh-session`, `dsh-agent`, `dsh-subagent`, `dsh-system-prompt`, `dsh-tool-todo`, `dsh-llm`, e — desde a v1.8.0 — `dsh-tools`/`dsh-tools/pipeline`: `AgentToolRegistry.set`, sombreamento de camadas em `ctx.tools.get`, `agent/created` serial, `agent.inject`). Divergência conhecida da doc mais nova: `AssembleContext.session` (o instalado expõe `agent`).

### Documentação do DSH usada pelo Enhance Prompt

APIs que o fluxo de aprimoramento (`/enhance`, rota web e card do composer) usa de fato. Cada página foi lida; o que o plugin usa de cada uma:

- **LLM Streaming** — `ctx.llm.stream`, `Message`/`ContentBlock`, protocolo `StreamChunk` (`text-delta`, `finish`, `failure`)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/llm-streaming.md>
- **Human Commands** — `ctx.commands.register`, `CommandDefinition` (`name`, `description`, `input.hint`), `CommandInvocation` (`agent`, `rawInput`, `signal`) e `CommandResult` (`success`/`error` com `text`), usados pelo `/enhance`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/commands.md>
- **HTTP Server** — `ctx.webServer.register({ kind, path, auth, handler })`, handler `(req, res, peer?)`, ordem de match (exato, prefixo mais longo, fallback); a rota declara `auth: 'required'` explicitamente e o handler mantém a checagem owner-only para um Peer presente (403 para principal não-owner; Peer ausente não é barrado pelo plugin, TC3)
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/web-server.md>
- **Web Client Slots** — `ctx.slots.inject`/`register`, cardinalidade `list`, props padrão `useInput`/`inputActions` (`ui-conversation`) e a hierarquia que contém `conversation.input.right` e `conversation.composer.dock` sob `conversation.composer.bar`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/slots.md>
- **Client Modules** — `dsh.client` no `package.json`, `exports["./client"]`, `inject`/`immediately`, grafo `window.__DSH_BOOT__` e a rota `/plugins` que serve o `client.js`
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/client-modules.md>
- **Working Directory** — `ctx.workingDirectory.get(session)` (leitura sem I/O do diretório efetivo); o contexto de diretório nunca entra no system prompt
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/working-directory.md>

Para as APIs de sessão, agente e subagente usadas pelo Task Plan, veja as referências acima (Sessions, Core, Subagents e Tool Execution Pipeline).

### Documentação externa (exemplos/inspiração)

- **Zoo Code — Task Todo List** (feature analisada e superada: status, gatilhos, painel expandido, limitações de lista plana)
  <https://docs.zoocode.dev/features/task-todo-list>
- **Zoo Code — Enhance Prompt** (feature de referência para o aprimoramento de prompt)
  <https://docs.zoocode.dev/features/enhance-prompt>

### Repositório

- Plugin: <https://github.com/diegosouzacdv/dsh-enhance-prompt>
- npm: <https://www.npmjs.com/package/@diegosouzacdv/dsh-enhance-prompt>
- DeepSeek Harness: <https://github.com/deepseek-ai/deepseek-harness>

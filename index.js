/**
 * Enhance Prompt — Host half.
 * Registers the /enhance slash command AND a web route for the client button.
 * v1.2.0: Task Plan — structured task list generation + live todo_write tracking.
 * v1.6.0: cost controls (smart auto plan, plan-only calls, lowest reasoning effort, output caps, usage tracking),
 * abort propagation, owner-only route. v1.5.0: audited against the DSH docs — committed-only todo tracking, tool/result
 * failure detection, subagent task hierarchy, sticky plan<->todo matching, log-backed
 * reconciliation and an auto-plan that reaches the model through ctx.systemPrompt.
 * Transforms a brief user prompt into a highly detailed, technically precise prompt
 * via the configured LLM, grounded in the actual session and workspace context.
 * v1.8.0: Task Plan tracking in any preset — a todo_write shim for presets that mount
 * no dsh-tool-todo, and the plan delivered through agent.inject when the persona is complete.
 *
 * Config options (set in cordis.patch.yml under the plugin row's config):
 *   detailLevel: 'quick' | 'deep'  (default: 'deep')
 *   systemPrompt: string           (override the system prompt)
 *   provider: string               (LLM provider override)
 *   model: string                  (LLM model override)
 *   includeContext: boolean        (default: true)
 *   maxContextMessages: number     (default: 10)
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const QUICK_SYSTEM_PROMPT = `You are a prompt engineer. Expand the user's brief prompt into a clearer, more specific, and technically precise version. Rules:
1. Preserve the original intent exactly.
2. Add relevant technical details and constraints the user likely wants but didn't state.
3. Structure with sections if the task is complex.
4. Keep the same language as the original.
5. Reply with ONLY the enhanced prompt — no preamble, no quotes, no meta-text.
6. If the input already contains an error message or warning, preserve it verbatim in a "## Mensagem Original" block.
7. If the prompt is already detailed, make minimal improvements.`

const PLAN_ONLY_SYSTEM_PROMPT = `You are a task planner for a software assistant. Read the user's request (and the context, if any) and reply with ONLY the task list block described below. Do not rewrite the request, add commentary, or write anything outside the block.`

const DEEP_SYSTEM_PROMPT = `You are an expert prompt engineer specializing in software development tasks. Your job is to transform the user's brief prompt into a highly detailed, technically precise, and comprehensive prompt that will produce the best possible result from an AI coding assistant.

CRITICAL RULES:
1. Preserve the user's original intent and goal exactly — do not change what they want to accomplish.
2. GROUND your enhancement in the SPECIFIC context provided below. Reference actual file paths, module names, function names, class names, and code structures from the workspace and conversation. Do NOT generate generic advice — make it specific to THIS project and THIS codebase.
3. If conversation context is provided, use it to understand what the user has been working on, what decisions were made, what problems were encountered, and what the current state of the work is.
4. If workspace context is provided, reference the actual directory structure, technology stack, configuration files, and relevant source files.
5. Structure the prompt clearly with sections when the task is complex (e.g., "## Contexto", "## Escopo", "## Método", "## Formato de Saída", "## Critérios").
6. Add quality criteria and acceptance conditions that define when the task is complete.
7. Specify the expected output format (code, explanation, file changes, etc.).
8. Include edge cases, error handling, and validation requirements when relevant.
9. Do NOT add explanations, comments, or meta-text about the enhancement process itself.
10. Reply with ONLY the enhanced prompt text — no preamble, no surrounding quotes, no bullet points about what you changed.
11. Keep the same language as the original prompt.
12. If the original prompt is already detailed and well-structured, make minimal improvements rather than rewriting it entirely.
13. When the user asks to investigate, debug, or analyze something, include specific instructions about WHICH files to examine, WHAT patterns to look for, and HOW to trace the execution flow in THIS specific codebase.
14. Include concrete file paths and module names from the workspace context whenever possible.
15. ERROR/WARNING PRESERVATION: If the user's input contains an error message, warning, stack trace, or a continuation question (e.g., "deu erro X", "e agora?", "failed with Y"), you MUST preserve the original error/warning text VERBATIM inside the enhanced prompt, wrapped in a clearly marked block like:

## Mensagem Original do Usuário
> [exact original text here]

Then add debugging context and instructions AROUND it. Never remove, summarize, or paraphrase the original error message. The enhanced prompt must contain the literal original text so the AI assistant can see exactly what the user reported.`

/**
 * Suffix appended to the system prompt so the model also produces a structured
 * task breakdown after the enhanced text. Parsed and stripped host-side; a
 * malformed block degrades gracefully to "enhanced text only" (legacy flow).
 */
function taskListSuffix(quick, planOnly) {
  return `

TASK LIST REQUIREMENT (mandatory final output step):
${planOnly
    ? 'Output EXACTLY this block and nothing else (no enhanced prompt, no commentary):'
    : 'After the enhanced prompt text, on a new line, append EXACTLY this block and nothing else after it:'}
<task_list>
{"tasks":[{"id":"T1","content":"...","weight":1,"estimate":15,"dependsOn":[]}]}
</task_list>
Rules for the task list:
- ${quick
    ? 'Produce 3 to 5 MACRO tasks (high-level phases only).'
    : 'Produce 5 to 8 GRANULAR tasks, using dependsOn to express ordering where it matters.'}
- id: sequential "T1", "T2", ...
- content: imperative, max ~12 words, SAME LANGUAGE as the enhanced prompt. Every task must have DIFFERENT content (no duplicates).
- weight: integer 1-5 estimating relative effort/complexity of the task.
- estimate: integer minutes you expect this task to take for a competent developer (1-480).
- dependsOn: array of EARLIER task ids that must complete before this one (empty array if none).
- If the user input is a trivial question or small talk (not a work request), output <task_list>{"tasks":[]}</task_list>.
- The block must be valid JSON inside the tags. No comments, no trailing commas.`
}

/**
 * Instructions that keep the Task Plan alive through DSH's built-in todo_write
 * tool (live tracking). Used both inside the enhanced prompt and as the dynamic
 * context injected for auto plans.
 */
function taskManagementBody(tasks) {
  const lines = tasks.map((t) => `- ${t.content}`).join('\n')
  return `Track this task list with the todo_write tool. Every call REPLACES the whole list, so send the complete array. Create the tasks at the start, copy each task's text EXACTLY as written below (do not reword it, never repeat a text), keep at most one task in_progress, and mark tasks completed as they finish. Call todo_write whenever a task changes status. Before your final answer of every turn, reconcile the list: mark finished work completed (never leave finished work in_progress), record blockers truthfully, and do not resend a truly unchanged list. If the plan changes (errors, discoveries), update the list instead of abandoning it.
${lines}`
}

function taskManagementSection(tasks) {
  return `

## Task Management
${taskManagementBody(tasks)}`
}

/** Lembrete único de lista possivelmente velha (systemPrompt ou persona complete). */
const STALE_NUDGE_TEXT = 'The Task Plan still has unfinished items after the last turn — reconcile with todo_write before continuing.'

// --- v1.8.0: Task Plan tracking in any preset -------------------------------------
// A `minimal`-style preset mounts no dsh-tool-todo (the model has no todo_write
// tool), and a persona with `complete: true` drops every prompt context (the
// auto plan never reaches the model). The plugin then ships its own todo_write
// — same name, schema and `todo/write` event as DSH's — for agents whose preset
// lacks the tool, and delivers the plan through agent.inject instead of the
// dynamic prompt context.

/** Model-facing name of DSH's todo list tool (dsh-tool-todo). */
const TODO_WRITE_TOOL = 'todo_write'
const TODO_STATUSES = ['pending', 'in_progress', 'completed']
/** `MessageSource.kind` of the plan instructions the plugin injects by itself. */
const PLAN_CONTEXT_KIND = 'enhance-prompt:task-plan'
const TODO_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'string', required: true, description: "What the task is — a short imperative line." },
    status: {
      type: 'string',
      required: true,
      enum: [...TODO_STATUSES],
      description: 'pending (not started) | in_progress (now) | completed (done).',
    },
  },
}

/**
 * Absolute file-URL specifiers for the DSH tools package inside the running
 * desktop app: `<exe dir>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools`.
 * Importing by absolute path is what makes the optional peer work for every user:
 * npm's public `@deepseek-ai/dsh-tools` lacks the `./pipeline` export, and a
 * junction-installed plugin resolves imports by realpath with no `node_modules`
 * walk-up — so the bare specifier can never work on its own. The host process
 * itself loads from the asar, so these imports resolve there natively.
 * @param execPath - the running executable path (`process.execPath`).
 * @returns `{ index, pipeline }` file-URL specifiers.
 */
export function bundleToolSpecifiers(execPath = process.execPath) {
  try {
    const pkg = path.join(path.dirname(execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools')
    return {
      index: pathToFileURL(path.join(pkg, 'lib', 'index.js')).href,
      pipeline: pathToFileURL(path.join(pkg, 'lib', 'pipeline.js')).href,
    }
  /* node:coverage ignore next */ // unreachable defensive guard: path.dirname/pathToFileURL do not throw on supported platforms
  } catch { return null }
}

/**
 * Resolve the DSH tool APIs the shim needs: first from the running app bundle
 * (absolute paths, see `bundleToolSpecifiers`), then from the bare optional
 * peer `@deepseek-ai/dsh-tools` (unit tests, hosts that reroute imports).
 * `null` where both fail: the shim and the plan injection then stay off, and
 * the diagnostics snapshot records why (`peerError`/`peerSource`).
 * @param importer - dynamic import function (injectable for tests).
 * @returns `defineTool`, the two tool error classes and `AgentToolRegistry`, or null.
 */
let dshToolsError = null // why the peer is missing, for the shim diagnostics snapshot
let dshToolsSource = 'none' // 'bundle' | 'bare' | 'none' — how the peer resolved
export async function loadDshTools(importer = (specifier) => import(specifier)) {
  const attempts = []
  const spec = bundleToolSpecifiers()
  if (spec) attempts.push(['bundle', spec.index, spec.pipeline])
  attempts.push(['bare', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tools/pipeline'])
  let lastError = null
  for (const [source, indexSpec, pipelineSpec] of attempts) {
    try {
      const [tools, pipeline] = await Promise.all([importer(indexSpec), importer(pipelineSpec)])
      if (typeof tools?.defineTool !== 'function' || typeof pipeline?.AgentToolRegistry !== 'function') {
        lastError = new Error('unexpected exports from the ' + source + ' dsh-tools')
        continue
      }
      dshToolsError = null
      dshToolsSource = source
      return {
        defineTool: tools.defineTool,
        ToolArgsError: tools.ToolArgsError,
        ToolContextUnavailableError: tools.ToolContextUnavailableError,
        AgentToolRegistry: pipeline.AgentToolRegistry,
      }
    } catch (err) {
      lastError = err
    }
  }
  dshToolsSource = 'none'
  dshToolsError = lastError?.message || String(lastError)
  return null
}
const dshTools = await loadDshTools()

/**
 * Build the canonical list the model wrote: trimmed non-empty unique content.
 * Mirrors dsh-tool-todo's value constraints; the registry already enforced the
 * status enum and the item shape (`additionalProperties: false`).
 * @param raw - the schema-checked list the model supplied.
 * @param ToolArgsError - the registry's argument error class.
 * @returns the canonical `{ content, status }` items.
 */
function toTodoItems(raw, ToolArgsError) {
  const todos = []
  const seen = new Set()
  for (const [index, item] of raw.entries()) {
    const content = item.content.trim()
    if (content.length === 0) {
      throw new ToolArgsError([`todos[${index}].content must be a non-empty string`])
    }
    if (seen.has(content)) {
      throw new ToolArgsError([`todos[${index}].content duplicates ${JSON.stringify(content)}`])
    }
    seen.add(content)
    todos.push({ content, status: item.status })
  }
  return todos
}

/**
 * The plugin's own todo_write: same name, schema, `todo/write` event and model
 * result as dsh-tool-todo, so the Task Plan panel folds it like the original.
 * @param api - `defineTool`, `ToolArgsError` and `ToolContextUnavailableError` from `@deepseek-ai/dsh-tools`.
 * @returns the registry-ready definition.
 */
function defineTodoWriteShim(api) {
  const { ToolArgsError, ToolContextUnavailableError } = api
  return api.defineTool({
    name: TODO_WRITE_TOOL,
    host: 'independent',
    description:
      'Record and update a task list to plan multi-step work and show progress; skip it for trivial '
      + 'single-step tasks. Add one todo per concrete step before you start. '
      + 'While work remains, keep the todos being worked on `in_progress`, several only when work runs in parallel. '
      + 'Mark each todo `completed` as soon as it is done. '
      + 'Before your final answer of every turn, reconcile the list: mark finished work completed (never leave finished work in_progress), record blockers truthfully, and do not resend a truly unchanged list.',
    parameters: {
      todos: {
        type: 'array',
        required: true,
        description: 'The COMPLETE task list, replacing any previous list.',
        items: TODO_ITEM_SCHEMA,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          todos: { type: 'array', required: true, items: TODO_ITEM_SCHEMA },
          counts: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              pending: { type: 'integer', required: true },
              inProgress: { type: 'integer', required: true },
              completed: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Updated todo list: ${value.counts.pending} pending, ${value.counts.inProgress} in progress, ${value.counts.completed} completed.`,
      }],
    },
    execute(args, exec) {
      const todos = toTodoItems(args.todos, ToolArgsError)
      if (!exec.agent) {
        // The list is per-agent-session state: a caller without an owning
        // session has nowhere to write it. Reject rather than silently no-op.
        throw new ToolContextUnavailableError('todo_write requires an owning agent session')
      }
      exec.agent.session.append('todo/write', { todos })
      const count = (status) => todos.filter((t) => t.status === status).length
      return Promise.resolve({
        todos: todos.map((t) => ({ content: t.content, status: t.status })),
        counts: { pending: count('pending'), inProgress: count('in_progress'), completed: count('completed') },
      })
    },
    presentCall: (args) => ({ card: 'generic', title: 'Update todo list', kind: 'other', rawInput: args.todos }),
  })
}

export const inject = ['commands', 'llm', 'webServer', 'agents', 'workingDirectory']

/**
 * Mount the todo_write shim on the tools service of the scope `ctx` belongs to:
 * register the shim in an AgentToolRegistry included in `ctx.tools`, then show it
 * to every agent whose own preset layer does not already provide todo_write.
 * Shared by the full root apply and the `shimOnly` agent-preset instance: the
 * tools service only exists inside the preset scope, which is why a root plugin
 * never sees it (the `enhance-prompt-shim-diag*.json` snapshots answer this).
 * @param ctx - the Cordis scope to mount the shim on.
 * @param stateFile - the plugin state file; its directory receives the snapshot.
 * @param diagFile - snapshot file name (the preset instance writes its own file).
 * @returns `{ diag, dispose }` - the live diagnostics and an unload function.
 */
function setupTodoShim(ctx, stateFile, diagFile) {
  let toolsSvc = null
  try { toolsSvc = ctx.tools || null } catch { toolsSvc = null }
  let shimRegistry = null // the AgentToolRegistry once it is included
  let todoShim = null     // the plugin's todo_write definition
  const shimShownFor = new WeakSet() // agents currently showing the shim
  const offs = []         // every include/listener removal captured here
  // v1.8.1: why the todo_write shim is (not) active in this scope, persisted next to
  // the state file so a silent no-registration is always answerable after a live test.
  const shimDiag = {
    peer: !!dshTools,
    peerError: dshToolsError,
    peerSource: dshToolsSource, // how the peer resolved: 'bundle' | 'bare' | 'none'
    toolsService: toolsSvc ? 'present' : 'absent',
    hasInclude: typeof toolsSvc?.include,
    hasGet: typeof toolsSvc?.get,
    registered: false, // set after the registration attempt below
    shown: 0,
    knownAgents: 0,
  }
  const warnShim = (err) => console.warn('[enhance-prompt] todo_write shim sync failed:', err?.message)
  /**
   * Show the shim to one agent unless its own preset already offers todo_write
   * (which shadows inherited tools). Re-run on `agent/created` and at every
   * `turn/start`, i.e. before the loop captures the turn's tools.
   * @param agent - the agent to evaluate.
   */
  function syncTodoShim(agent) {
    if (!agent) return
    let current
    try {
      current = toolsSvc.get(TODO_WRITE_TOOL, agent)
    } catch {
      return // registry unavailable for this agent right now: keep the previous decision
    }
    if (current === todoShim) {
      shimShownFor.add(agent)
      shimDiag.shown = shimShownFor.size
      return
    }
    if (current) {
      // The preset provides its own tool: stay out of its way.
      if (shimShownFor.has(agent)) {
        shimRegistry.set(agent, [])
        shimShownFor.delete(agent)
        shimDiag.shown = shimShownFor.size
      }
      return
    }
    shimRegistry.set(agent, [TODO_WRITE_TOOL])
    shimShownFor.add(agent)
    shimDiag.shown = shimShownFor.size
  }
  if (dshTools && typeof toolsSvc?.include === 'function' && typeof toolsSvc?.get === 'function') {
    try {
      shimRegistry = new dshTools.AgentToolRegistry()
      todoShim = defineTodoWriteShim(dshTools)
      shimRegistry.register(todoShim)
      const off = toolsSvc.include(shimRegistry)
      if (typeof off === 'function') offs.push(off)
    } catch (err) {
      console.warn('[enhance-prompt] todo_write shim registration failed:', err?.message)
      todoShim = null
      shimRegistry = null
    }
  }
  shimDiag.registered = !!shimRegistry
  if (shimRegistry) {
    // Agents that already exist when the scope loads, then every new one.
    try {
      const known = ctx.agents.list()
      shimDiag.knownAgents = known.length
      for (const agent of known) syncTodoShim(agent)
    } catch (err) {
      warnShim(err)
    }
    try {
      const off = ctx.on('agent/created', (payload) => {
        // Serial and awaited by the host: a throw here would fail agent creation.
        try {
          syncTodoShim(payload?.agent)
        } catch (err) {
          warnShim(err)
        }
      })
      if (typeof off === 'function') offs.push(off)
    } catch (err) {
      console.warn('[enhance-prompt] agent/created listener failed:', err?.message)
    }
    try {
      const off = ctx.on('session/event', (session, event) => {
        // The shim instance owns the turn/start re-sync: the loop captures the
        // turn's tools right after this event (preset switches, new sessions).
        if (event?.type !== 'turn/start') return
        try {
          syncTodoShim(ctx.agents.get(session?.id))
        } catch (err) {
          warnShim(err)
        }
      })
      if (typeof off === 'function') offs.push(off)
    } catch (err) {
      console.warn('[enhance-prompt] turn/start listener failed:', err?.message)
    }
  }
  try {
    fs.writeFileSync(path.join(path.dirname(stateFile), diagFile), JSON.stringify(shimDiag))
  } catch (err) {
    console.warn('[enhance-prompt] shim diagnostics write failed:', err?.message)
  }
  return {
    diag: shimDiag,
    dispose() {
      for (const off of offs) {
        try { off() } catch { /* already gone */ }
      }
    },
  }
}

// --- Production limits ---
const MAX_PROMPT_LENGTH = 10000       // Max chars for input prompt
const MAX_BODY_SIZE = 100 * 1024      // Max HTTP body size (100 KB)
const LLM_TIMEOUT_MS = 120000         // 2 min timeout for LLM stream
const RATE_LIMIT_MS = 3000            // Min 3s between enhancement requests
const MAX_TASKS = 10000               // Max tasks per list (plan, live todos and composed tree)
const MAX_DEPTH = 10000               // Max subagent nesting depth
const MAX_GENERATED_TASKS = 30        // Max tasks accepted from one LLM generation
const MAX_SESSIONS = 200              // Max sessions kept in memory / on disk
const RETENTION_MS = 7 * 24 * 3600 * 1000
const MATCH_THRESHOLD = 0.5           // Min similarity to link a todo to a planned task
const FUZZY_BUDGET = 250000           // Max (todos x plan tasks) comparisons per fold
const MAX_USAGE_ENTRIES = 1000        // Usage counters kept (per session)
const MAX_PREFS = 5000                // Toggle preferences kept
const LOCK_TRIES = 20                 // State-file lock: attempts before saving unlocked
const LOCK_WAIT_MS = 10               // ...wait between attempts
const LOCK_STALE_MS = 5000            // ...a lock older than this is abandoned (dead process)
let lastRequestTime = 0               // Rate limiter state (time of the last SUCCESSFUL manual enhancement)

/** The profile state file path (env-driven; null only on a broken platform). */
function resolveStateFile() {
  try {
    const profileDir = process.env.DSH_PROFILE_DIR
      || path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
    return path.join(profileDir, 'enhance-prompt-state.json')
  /* node:coverage ignore next */ // unreachable defensive guard: path.join/os.homedir do not throw on supported platforms
  } catch { return null }
}

export function apply(ctx, config) {
  if (config?.shimOnly === true) {
    // Agent-preset instance (v1.8.1): the tools service may still be mounting when
    // this scope's plugins start, so the mount waits on `ctx.inject(['tools'])` —
    // the runtime contract dsh-tool-fs declares through its static inject. The full
    // root instance keeps the panel, the enhancement and /enhance; both share the
    // state file and the session log as the source of truth.
    let handle = null
    let cancelWait = null
    try {
      cancelWait = ctx.inject(['tools'], (toolsCtx) => {
        handle = setupTodoShim(toolsCtx, resolveStateFile(), 'enhance-prompt-shim-diag-preset.json')
      })
    } catch (err) {
      console.warn('[enhance-prompt] shimOnly tools wait failed:', err?.message)
    }
    return () => {
      try { if (typeof cancelWait === 'function') cancelWait() } catch { /* already gone */ }
      if (handle) handle.dispose()
    }
  }
  // Capture service references at activation time (context is active here).
  // HTTP request handlers run outside the active Cordis context,
  // so we must use these captured references instead of ctx.xxx at request time.
  const llm = ctx.llm
  const agents = ctx.agents
  const commands = ctx.commands
  const webServer = ctx.webServer
  const workingDirectory = ctx.workingDirectory
  // Optional services (absent in some compositions): never required to load.
  let subagentsSvc = null
  try { subagentsSvc = ctx.subagents || null } catch { subagentsSvc = null }
  let systemPromptSvc = null
  try { systemPromptSvc = ctx.systemPrompt || null } catch { systemPromptSvc = null }

  // --- Task Plan state: sessionId -> { planId, rev, mode, tasks, todos, source, instructed, updatedAt } ---
  // `tasks`  = plan generated at enhance time (weights + dependencies).
  // `todos`  = live status folded from the model's committed todo/write snapshots;
  //            each item may carry `planTaskId` (sticky link to a planned task).
  //            `null` = never written, `[]` = the model cleared the list.
  const todoState = new Map()

  // Per-session Task Plan auto-generation preference (reported by the client
  // toggle). When true, every direct user message in that session auto-generates
  // a task plan in the background.
  const taskPlanPrefs = new Map()
  const autoPlanCooldown = new Map() // sessionId -> last auto-gen timestamp

  // Subagent hierarchy: childSessionId -> { parentSid, anchor, name, provider, createdAt }.
  // `anchor` is the normalized content of the parent's active task when the
  // subagent started; the child's tasks render as sub-tasks of that task.
  const subagentLinks = new Map()
  let linksVersion = 0

  // tool/call bookkeeping so a failing tool/result can name the tool.
  const callNames = new Map()
  const reconciled = new Set()
  // Durable "Clear" watermarks: sessionId -> { at, watermark }. The session log keeps
  // the old todo/write snapshots, so reconciliation ignores entries below the log
  // length recorded at the wipe and accepts a newer write (index >= watermark).
  // A null watermark (log unreadable at clear time) fails closed.
  const clearedLogs = new Map()

  // Cost bookkeeping and concurrency guards.
  // usageStats: sessionId -> { calls, autoCalls, unreported, inputTokens, outputTokens, reasoningTokens, cacheReadTokens, last, updatedAt }
  const usageStats = new Map()
  const manualInFlight = new Set()  // sessions with a running manual enhancement
  const autoPlanInFlight = new Set() // sessions with a running auto plan
  const autoPlanTimes = new Map()   // sessionId -> timestamps of recent auto plans
  // One lifetime signal for background auto plans: dispose aborts them so a late
  // result cannot resurrect state in a dead instance (hot reload / unload).
  const autoPlanLifetime = new AbortController()
  let disposed = false

  // --- Durable persistence: Task Plans survive app restarts ---
  const STATE_VERSION = 1
  const stateFile = resolveStateFile()
  // Raw text of the shared profile file this instance last read/adopted. A GET
  // compares it again so a save made by another host on the same profile is seen
  // without a restart (see syncStateFromDisk).
  let lastDiskRaw = null

  let saveTimer = null
  // Ids this instance dropped on purpose (panel clear, pruning, eviction): never re-imported from the shared file.
  const forgotten = new Set()
  function forget(id) {
    forgotten.add(id)
    if (forgotten.size > MAX_PREFS) forgotten.delete(forgotten.keys().next().value)
  }
  /**
   * Record the durable Clear watermark for one session: how many events its log
   * held at the wipe. `null` when the log cannot be read: reconciliation then
   * fails closed until a live todo/write arrives.
   */
  function noteClearedLog(sid) {
    let watermark = null
    let digest = null
    try {
      const session = agents.get(sid)?.session
      if (typeof session?.snapshotEvents === 'function') {
        const events = session.snapshotEvents()
        watermark = events.length
        // A SHA-256 of the exact prefix the watermark covers: if the host ever
        // compacts or rewrites the log, the index alone no longer identifies the
        // wiped list. Reconciliation then fails closed (see reconcileFromLog).
        digest = logPrefixDigest(events, watermark)
      }
    } catch (err) {
      watermark = null
      digest = null
      console.warn('[enhance-prompt] clear watermark read failed:', err?.message || String(err))
    }
    clearedLogs.set(sid, { at: Date.now(), watermark, digest })
  }
  /** Drop a consumed watermark; `forget` keeps the shared file from re-importing the old mark. */
  function consumeClearedLog(sid) {
    if (!clearedLogs.delete(sid)) return false
    forget(sid)
    return true
  }
  /** The state file as another instance of this plugin (same profile) last wrote it, or null. */
  function readDiskState() {
    try {
      const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      return data && data.version === STATE_VERSION ? data : null
    } catch { return null }
  }
  /**
   * Read-through for other hosts on the same profile. There is no shared memory
   * and no push channel between processes, so the GET (which the client already
   * polls every 1.5 s) re-reads the profile file and adopts newer stamps from
   * it. Locally dropped ids stay dropped; a state newer than a local clear mark
   * supersedes that mark (another host carried the session past the Clear).
   */
  function syncStateFromDisk() {
    let raw
    try { raw = fs.readFileSync(stateFile, 'utf8') } catch { return }
    if (raw === lastDiskRaw) return
    lastDiskRaw = raw
    try {
      const data = JSON.parse(raw)
      if (!data || data.version !== STATE_VERSION) return
      const cutoff = Date.now() - RETENTION_MS
      for (const [sid, mark] of (Array.isArray(data.clearedLogs) ? data.clearedLogs : [])) {
        if (!mark || typeof mark !== 'object' || !(mark.at >= cutoff)) continue
        const cur = clearedLogs.get(sid)
        if (!cur || mark.at > cur.at) clearedLogs.set(sid, mark)
        const st = todoState.get(sid)
        if (st && st.updatedAt <= mark.at) todoState.delete(sid)
      }
      for (const [sid, st] of (Array.isArray(data.todoState) ? data.todoState : [])) {
        if (!st || typeof st !== 'object' || !(st.updatedAt >= cutoff)) continue
        const mark = clearedLogs.get(sid)
        if (mark && st.updatedAt <= mark.at) continue
        if (forgotten.has(sid)) {
          if (!mark) continue
          forgotten.delete(sid)
          clearedLogs.delete(sid)
        }
        const cur = todoState.get(sid)
        if (!cur || st.updatedAt > cur.updatedAt) todoState.set(sid, st)
      }
      for (const [sid, v] of (Array.isArray(data.taskPlanPrefs) ? data.taskPlanPrefs : [])) {
        if (typeof v === 'boolean' && !taskPlanPrefs.has(sid)) taskPlanPrefs.set(sid, v)
      }
      let linksChanged = false
      for (const [child, link] of (Array.isArray(data.subagentLinks) ? data.subagentLinks : [])) {
        if (!link || typeof link !== 'object' || !link.parentSid || !(link.createdAt >= cutoff)) continue
        const cur = subagentLinks.get(child)
        if (!cur || link.createdAt > cur.createdAt) { subagentLinks.set(child, link); linksChanged = true }
      }
      for (const [sid, u] of (Array.isArray(data.usageStats) ? data.usageStats : [])) {
        if (!u || typeof u !== 'object' || !(u.updatedAt >= cutoff)) continue
        const cur = usageStats.get(sid)
        if (!cur || u.updatedAt > cur.updatedAt) usageStats.set(sid, u)
      }
      if (linksChanged) linksVersion++
      pruneTodoState()
    } catch (err) {
      console.warn('[enhance-prompt] state sync failed:', err?.message || String(err))
    }
  }
  /**
   * Union of this instance's entries and the file's: an entry only the file knows (written by another
   * instance on the same profile) is kept, and when both know it the newer stamp wins. Ids this
   * instance forgot on purpose stay gone; entries past retention are dropped.
   */
  function mergeWithDisk(mem, rows, stampOf, cutoff) {
    const out = new Map(mem)
    if (!Array.isArray(rows)) return [...out]
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const [key, val] = row
      if (forgotten.has(key) || !val || typeof val !== 'object') continue
      const stamp = stampOf(val)
      if (stamp < cutoff) continue
      const cur = out.get(key)
      if (!cur || stamp > stampOf(cur)) out.set(key, val)
    }
    return [...out]
  }
  // Cross-process lock around read-merge-write: the file's `.lock` is created with O_EXCL (atomic). A lock older than
  // LOCK_STALE_MS belongs to a dead process and is taken over; after LOCK_TRIES attempts the save proceeds unlocked
  // (a late merge is better than a lost save).
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  function acquireStateLock() {
    const lock = stateFile + '.lock'
    for (let i = 0; i < LOCK_TRIES; i++) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx'))
        return lock
      } catch (err) {
        if (err?.code !== 'EEXIST') return null // cannot lock here (permissions...): save unlocked
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue }
        } catch { /* the lock vanished or cannot be inspected: just retry */ }
        Atomics.wait(sleepBuf, 0, 0, LOCK_WAIT_MS)
      }
    }
    return null
  }
  function releaseStateLock(lock) {
    if (!lock) return
    try { fs.unlinkSync(lock) } catch { /* already gone */ }
  }
  function writeStateNow() {
    /* node:coverage ignore next */ // unreachable defensive guard: stateFile is always a string
    if (!stateFile) return
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true }) // a fresh profile has no directory yet
      const lock = acquireStateLock()
      try {
        const disk = readDiskState()
        const cutoff = Date.now() - RETENTION_MS
        const prefs = new Map(taskPlanPrefs)
        for (const row of (Array.isArray(disk?.taskPlanPrefs) ? disk.taskPlanPrefs : [])) {
          if (Array.isArray(row) && !prefs.has(row[0]) && typeof row[1] === 'boolean') prefs.set(row[0], row[1])
        }
        const payload = {
          version: STATE_VERSION,
          savedAt: Date.now(),
          todoState: mergeWithDisk(todoState, disk?.todoState, (v) => v.updatedAt || 0, cutoff),
          clearedLogs: mergeWithDisk(clearedLogs, disk?.clearedLogs, (v) => v.at || 0, cutoff),
          taskPlanPrefs: [...prefs.entries()],
          subagentLinks: mergeWithDisk(subagentLinks, disk?.subagentLinks, (v) => v.createdAt || 0, cutoff),
          usageStats: mergeWithDisk(usageStats, disk?.usageStats, (v) => v.updatedAt || 0, cutoff),
        }
        const tmp = stateFile + '.' + process.pid + '.tmp' // unique per process: two hosts never share a half-written file
        fs.writeFileSync(tmp, JSON.stringify(payload))
        fs.renameSync(tmp, stateFile)
      } finally {
        releaseStateLock(lock)
      }
    } catch (err) {
      console.warn('[enhance-prompt] state save failed:', err?.message)
    }
  }
  function saveState() {
    /* node:coverage ignore next */ // unreachable defensive guard: stateFile is always a string
    if (!stateFile) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(writeStateNow, 500)
  }
  /** Persist right now (no debounce): used for the model's committed todo/write and for stored plans, so a hard kill never loses them. */
  function saveStateNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    writeStateNow()
  }
  function loadState() {
    /* node:coverage ignore next */ // unreachable defensive guard: stateFile is always a string
    if (!stateFile) return
    try {
      const raw = fs.readFileSync(stateFile, 'utf8')
      lastDiskRaw = raw
      const data = JSON.parse(raw)
      if (!data || data.version !== STATE_VERSION) return
      const cutoff = Date.now() - RETENTION_MS // keep 7 days
      for (const [sid, mark] of (data.clearedLogs || [])) {
        if (mark && typeof mark === 'object' && (mark.at || 0) >= cutoff) clearedLogs.set(sid, mark)
      }
      for (const [sid, st] of (data.todoState || [])) {
        if (st && typeof st === 'object' && (st.updatedAt || 0) >= cutoff) {
          const mark = clearedLogs.get(sid)
          // A stale state written by another instance before this clear must not win.
          if (!mark || (st.updatedAt || 0) > (mark.at || 0)) todoState.set(sid, st)
        }
      }
      for (const [sid, v] of (data.taskPlanPrefs || [])) {
        taskPlanPrefs.set(sid, v === true)
      }
      for (const [child, link] of (data.subagentLinks || [])) {
        if (link && typeof link === 'object' && link.parentSid && (link.createdAt || 0) >= cutoff) {
          subagentLinks.set(child, link)
        }
      }
      for (const [sid, u] of (data.usageStats || [])) {
        if (u && typeof u === 'object' && (u.updatedAt || 0) >= cutoff) usageStats.set(sid, u)
      }
      pruneTodoState()
    } catch { /* first run or unreadable file: start fresh */ }
  }
  loadState()

  /**
   * Keep at most MAX_SESSIONS top-level sessions (oldest evicted first). Subagent
   * sessions are not counted: they live and die with their root, so a deep
   * subagent chain is never cut in the middle.
   */
  function pruneTodoState() {
    const roots = [...todoState.entries()].filter(([sid]) => !subagentLinks.has(sid))
    if (roots.length <= MAX_SESSIONS) return
    /* node:coverage ignore next */ // unreachable defensive guard: loaded/stored entries always carry updatedAt
    roots.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    let excess = roots.length - MAX_SESSIONS
    for (const [sid] of roots) {
      if (excess-- <= 0) break
      const doomed = [sid, ...descendantsOf(sid)]
      for (const d of doomed) {
        todoState.delete(d)
        subagentLinks.delete(d)
        forget(d)
      }
      linksVersion++
    }
  }

  // detailLevel: 'quick' (fast, no context) or 'deep' (full context grounding)
  const detailLevel = config.detailLevel === 'quick' ? 'quick' : 'deep'

  // --- Cost controls (every option has a safe default) ---
  const posInt = (v, d) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : d)
  // Auto plan: 'smart' (default) = only when it can help; 'always' = every direct prompt; 'off'.
  const autoPlanMode = ['off', 'smart', 'always'].includes(config.autoPlan) ? config.autoPlan : 'smart'
  const autoPlanDetail = config.autoPlanDetailLevel === 'deep' ? 'deep' : 'quick'
  const autoPlanMinChars = Math.max(8, posInt(config.autoPlanMinChars, 40))
  const autoPlanMaxPerHour = Number.isFinite(config.autoPlanMaxPerHour) ? Math.max(0, Math.floor(config.autoPlanMaxPerHour)) : 30 // 0 = unlimited
  const maxOutputTokens = posInt(config.maxOutputTokens, 4096)
  const autoPlanMaxOutputTokens = posInt(config.autoPlanMaxOutputTokens, 1536)
  // 'lowest' (default) = least reasoning the model offers; 'default' = leave the model's default; or an explicit effort id.
  const reasoningSetting = typeof config.reasoningEffort === 'string' && config.reasoningEffort ? config.reasoningEffort : 'lowest'
  const temperature = Number.isFinite(config.temperature) ? config.temperature : undefined
  const maxContextChars = Number.isFinite(config.maxContextChars) && config.maxContextChars >= 0 ? Math.floor(config.maxContextChars) : 4000
  const panelMode = config.panel === 'off' ? 'off' : 'on'
  // BR-159: while true (default) the Client shadows DSH's own todo_write card whenever the Task
  // Plan panel is on. Read from the row config by the Client, and repeated on every GET answer.
  const hideNativeTodoCard = config.hideNativeTodoCard !== false
  // BR-156: served UI strings — the locale dicts ship with the package and ride on
  // every GET answer so the client can localize the ✨ tooltip and the panel title.
  const here = path.dirname(fileURLToPath(import.meta.url))
  const servedUi = {
    en: JSON.parse(fs.readFileSync(path.join(here, 'locale', 'en.json'), 'utf8')).ui,
    pt: JSON.parse(fs.readFileSync(path.join(here, 'locale', 'pt.json'), 'utf8')).ui,
  }

  /** Count one LLM call (and the provider-reported tokens, when the adapter sends a usage chunk). */
  function addUsage(sid, usage, kind) {
    if (!sid) return
    const u = usageStats.get(sid) || { calls: 0, autoCalls: 0, unreported: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, last: null, updatedAt: 0 }
    u.calls++
    if (kind === 'auto') u.autoCalls++
    if (usage) {
      u.inputTokens += usage.inputTokens || 0
      u.outputTokens += usage.outputTokens || 0
      u.reasoningTokens += usage.reasoningTokens || 0
      u.cacheReadTokens += usage.cacheReadTokens || 0
      u.last = { kind, inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0, reasoningTokens: usage.reasoningTokens || 0 }
    } else {
      u.unreported++
      u.last = { kind }
    }
    u.updatedAt = Date.now()
    usageStats.set(sid, u)
    if (usageStats.size > MAX_USAGE_ENTRIES) {
      const evicted = usageStats.keys().next().value
      usageStats.delete(evicted)
      forget(evicted)
    }
    saveState()
  }

  // --- Plan <-> todo matching (TodoItem has no id: link by content, then keep the link) ---

  /**
   * Link each todo to a planned task. Priority: link inherited from the previous
   * snapshot (same content) > exact content > best fuzzy similarity (one-to-one).
   * The resulting `planTaskId` is stored, so later rewordings keep their plan metadata.
   */
  function linkTodosToPlan(items, planTasks, prevTodos) {
    if (!planTasks.length || !items.length) return
    const planById = new Map(planTasks.map((p) => [p.id, p]))
    const planByKey = new Map()
    for (const p of planTasks) {
      const k = normContent(p.content)
      if (k && !planByKey.has(k)) planByKey.set(k, p)
    }
    const prevByKey = new Map()
    for (const t of prevTodos || []) prevByKey.set(normContent(t.content), t)
    const used = new Set()

    for (const it of items) { // pass 1: inherited link or exact content
      const key = normContent(it.content)
      let pid = prevByKey.get(key)?.planTaskId
      if (!(pid && planById.has(pid) && !used.has(pid))) {
        pid = null
        const p = planByKey.get(key)
        if (p && !used.has(p.id)) pid = p.id
      }
      if (pid) { it.planTaskId = pid; used.add(pid) }
    }

    const unmatched = items.filter((it) => !it.planTaskId)
    if (!unmatched.length) return
    if (unmatched.length * planTasks.length > FUZZY_BUDGET) return // pathological size: exact links only
    for (const it of unmatched) { // pass 2: fuzzy, one-to-one
      const idx = items.indexOf(it)
      let best = null
      let bestScore = 0
      for (let i = 0; i < planTasks.length; i++) {
        const p = planTasks[i]
        if (used.has(p.id)) continue
        let s = similarity(it.content, p.content)
        if (s > 0 && i === idx) s = Math.min(1, s + 0.05) // positional prior
        if (s > bestScore) { best = p; bestScore = s }
      }
      if (best && bestScore >= MATCH_THRESHOLD) { it.planTaskId = best.id; used.add(best.id) }
    }
  }

  // --- Live tracking: fold committed todo state + failure auto-correction ---
  // Sources (all fire-and-forget, fully guarded):
  //  - `todo/write` session event  -> authoritative committed list (log-only, `{ todos }`)
  //  - `tool/result` with isError  -> auto-inject a Debug task (max 3)
  //  - `agent/error`               -> auto-inject a Debug task
  //  - `subagent/start`            -> link the child's tasks under the parent's active task
  //  - `user/message` (direct)     -> auto plan when the toggle is ON
  //  - `turn/start`                -> re-evaluate the todo_write shim (v1.8.0)
  //  - `system/message`            -> persona complete? deliver the plan by inbox (v1.8.0)
  // NOTE: `tool/call` is NOT used to mirror todo_write: it is logged BEFORE the
  // tool validates its input, so a rejected list would show up as if committed.
  let disposeEventListener = () => {}
  let disposeErrorListener = () => {}
  let disposeSubagentListener = () => {}
  let disposeContext = () => {}
  // --- v1.8.0/v1.8.1: todo_write for presets that mount no dsh-tool-todo ------------
  // The shim mounts through setupTodoShim(): on the root scope when it exposes
  // ctx.tools (rare), and through the `shimOnly` instance inside each agent preset
  // scope, which is where the tools service actually lives (the diagnostics files
  // answer which one happened).
  const shimHandle = setupTodoShim(ctx, stateFile, 'enhance-prompt-shim-diag.json')

  // --- v1.8.0: the plan under a `complete` persona ------------------------------------
  // A system/message with `source.complete === true` makes the persona the model's
  // whole prompt: every dynamic context is dropped, including the Task Management
  // section. The plan then travels as an injected user message (form `notice`),
  // once per plan revision, until the model's todo_write acknowledges it.
  const completePrompts = new Set()   // sessions whose latest system/message is complete
  const promptModeChecked = new Set() // sessions whose mode is known (event or log read)
  const injectedPlans = new Map()     // sessionId -> signature of the plan last injected

  /**
   * Remember the mode a session's latest system/message states.
   * @param sid - session id.
   * @param data - the `system/message` event data.
   */
  function notePromptMode(sid, data) {
    promptModeChecked.add(sid)
    if (data?.message?.source?.complete === true) {
      completePrompts.add(sid)
      deliverPlanByInject(sid)
    } else {
      completePrompts.delete(sid)
    }
  }

  /**
   * Whether the session's persona is complete. After a host restart no new
   * system/message arrives: the mode is then read once from the durable log.
   * @param sid - session id.
   * @returns true when the latest system/message carries `complete: true`.
   */
  function promptIsComplete(sid) {
    if (promptModeChecked.has(sid)) return completePrompts.has(sid)
    promptModeChecked.add(sid)
    let complete = false
    try {
      const session = agents.get(sid)?.session
      if (typeof session?.snapshotEvents === 'function') {
        const events = session.snapshotEvents()
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]?.type === 'system/message') {
            complete = events[i].data?.message?.source?.complete === true
            break
          }
        }
      }
    } catch (err) {
      console.warn('[enhance-prompt] system prompt mode read failed:', err?.message)
    }
    if (complete) completePrompts.add(sid)
    return complete
  }

  /**
   * Hand the plan's not-yet-acknowledged tasks to the model through the agent's
   * inbox (it lands before the next step). No-op unless the persona is complete,
   * the Task Plan toggle is ON and the plan changed since the last delivery.
   * @param sid - session id.
   */
  function deliverPlanByInject(sid) {
    if (!promptIsComplete(sid)) return
    const st = todoState.get(sid)
    if (taskPlanPrefs.get(sid) === true && st?.staleAt && !st.staleNudgedAt) {
      deliverStaleReminderByInject(sid, st)
    }
    const dueTasks = st?.dueTasks || []
    if (dueTasks.length === 0 || taskPlanPrefs.get(sid) !== true) return
    const signature = dueTasks.map((t) => t.content).join('\n')
    if (injectedPlans.get(sid) === signature) return
    const agent = agents.get(sid)
    if (typeof agent?.inject !== 'function') return
    try {
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: '## Task Management\n' + taskManagementBody(dueTasks) }],
        source: {
          kind: PLAN_CONTEXT_KIND,
          form: 'notice',
          summary: `Task plan: ${dueTasks.length} task${dueTasks.length === 1 ? '' : 's'} to track with todo_write`,
        },
      })
      injectedPlans.set(sid, signature)
    } catch (err) {
      console.warn('[enhance-prompt] plan injection failed:', err?.message)
    }
  }

  /**
   * Lembrete para persona `complete`, onde systemPrompt.context não chega ao modelo.
   * Usa o mesmo agent.inject de deliverPlanByInject; quem chama garante o modo e a
   * preferência. Só injeta uma vez por estado stale: staleNudgedAt é a trava.
   */
  function deliverStaleReminderByInject(sid, st) {
    const agent = agents.get(sid)
    if (typeof agent?.inject !== 'function') return
    try {
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: STALE_NUDGE_TEXT }],
        source: {
          kind: PLAN_CONTEXT_KIND,
          form: 'notice',
          summary: 'Task Plan may be stale: reconcile unfinished items with todo_write',
        },
      })
      st.staleNudgedAt = Date.now()
      saveStateNow()
    } catch (err) {
      console.warn('[enhance-prompt] stale reminder injection failed:', err?.message)
    }
  }

  /**
   * Só `turn/end` com reason.kind === 'completed' conta: erro, cancelamento, timeout
   * ou bloqueio também podem terminar com item aberto e não provam que a lista está
   * velha. Não mexe em status nem em updatedAt (o último write continua a referência);
   * staleAt e staleWriteAt só sinalizam que aquele snapshot pode ter ficado para trás.
   */
  function markStaleOnTurnEnd(sid) {
    const st = todoState.get(sid)
    if (!st || !Array.isArray(st.todos)) return false
    if (!st.todos.some((t) => t.status === 'pending' || t.status === 'in_progress')) return false
    st.staleAt = Date.now()
    st.staleWriteAt = st.updatedAt || 0
    st.staleNudgedAt = 0
    saveStateNow()
    return true
  }

  function foldTodosInto(sid, rawTodos) {
    if (!sid || !Array.isArray(rawTodos)) return
    // A live write after a Clear supersedes the watermark for this session.
    // The old log is now known stale, so the next GET must not re-fold it over
    // this live snapshot; otherwise a cleared session could resurrect its old list.
    if (consumeClearedLog(sid)) reconciled.add(sid)
    const prev = todoState.get(sid)
    const planTasks = Array.isArray(prev?.tasks) ? prev.tasks : []
    const prevByKey = new Map()
    for (const t of prev?.todos || []) prevByKey.set(normContent(t.content), t)

    const items = []
    for (const t of rawTodos.slice(0, MAX_TASKS)) {
      const content = String(t?.content ?? '').trim().slice(0, 300)
      if (!content) continue
      const item = {
        id: 'L' + (items.length + 1),
        content,
        status: t?.status === 'completed' ? 'completed'
          : t?.status === 'in_progress' ? 'in_progress'
          : 'pending',
      }
      if (prevByKey.get(normContent(content))?.auto === true) item.auto = true
      items.push(item)
    }
    linkTodosToPlan(items, planTasks, prev?.todos)

    const cleared = items.length === 0
    todoState.set(sid, {
      ...(prev || {}),
      planId: prev?.planId || Date.now(),
      rev: prev?.rev || Date.now(),
      mode: prev?.mode || 'deep',
      // The model cleared its list: the plan is over, drop the planned tasks too.
      tasks: cleared ? [] : planTasks,
      todos: items,
      source: 'live',
      dueTasks: [], // the model is tracking now: nothing is pending instruction
      updatedAt: Date.now(),
      staleAt: 0,
      staleWriteAt: 0,
      staleNudgedAt: 0,
      todoRev: (prev?.todoRev || 0) + 1,
    })
    pruneTodoState()
    saveStateNow()
  }

  function injectDebugTask(sid, label) {
    const state = todoState.get(sid)
    if (!state || !Array.isArray(state.todos) || state.todos.length === 0) return
    const content = 'Debug: ' + label
    if (state.todos.some((t) => normContent(t.content) === normContent(content))) return
    if (state.todos.filter((t) => t.auto).length >= 3) return // cap auto-branching
    if (state.todos.length >= MAX_TASKS) return
    state.todos = state.todos.concat([{
      id: 'D' + (state.todos.length + 1),
      content,
      status: 'pending',
      auto: true,
    }])
    state.updatedAt = Date.now()
    saveState()
  }

  function rememberCall(callId, name) {
    if (!callId) return
    callNames.set(callId, name || 'tool')
    if (callNames.size > 500) callNames.delete(callNames.keys().next().value)
  }

  /** tool/result: `{ message: { toolCallId, isError }, error?: { name, code } }` */
  function handleToolResult(sid, data) {
    const msg = data?.message
    if (!(msg?.isError === true || data?.error)) return
    const code = String(data?.error?.code || '')
    const errName = String(data?.error?.name || '')
    // Cancellations and policy denials are intentional, not bugs to debug.
    if (/ABORT|DENIED|REJECTED|CANCEL|BLOCKED/i.test(code + ' ' + errName)) return
    const name = callNames.get(msg?.toolCallId) || 'tool'
    if (name === 'todo_write') return // the model already sees the validation error
    injectDebugTask(sid, 'fix failing ' + name + ' call')
  }

  /**
   * Direct user prompts have `source.kind === 'user'` (or no source). Injected
   * context, reminders, goal continuations and agent-to-agent messages are
   * `user/message` events too, but carry another producer's kind.
   */
  function isDirectUserMessage(data) {
    const kind = data?.source?.kind
    return !kind || kind === 'user'
  }

  // Short acknowledgements never start a new plan ("sim", "pode fazer", "ok, continue"...).
  const CONFIRMATION_RE = /^(sim|n[aã]o|ok|okay|beleza|blz|certo|continue|continua|segue|yes|yep|nope|proceed|thanks|thank you|obrigad[oa]|valeu|perfeito|[oó]timo)\b/i

  /** Why an auto plan should NOT run for this prompt (null = run it). */
  function autoPlanSkipReason(sid, text) {
    if (autoPlanMode === 'off') return 'off'
    if (autoPlanInFlight.has(sid)) return 'in-flight'
    /* node:coverage ignore next */ // unreachable defensive guard: text is always a string here
    const trimmed = String(text || '').trim()
    if (trimmed.startsWith('/')) return 'command'
    const nowTs = Date.now()
    if (autoPlanMaxPerHour > 0) {
      const recent = (autoPlanTimes.get(sid) || []).filter((t) => nowTs - t < 3600000)
      if (recent.length >= autoPlanMaxPerHour) return 'hourly-cap'
    }
    if (autoPlanMode === 'always') return null
    if (trimmed.length < autoPlanMinChars) return 'short'
    // An acknowledgement is short: a long sentence that merely starts with "ok"/"continue" is an instruction.
    if (trimmed.split(/\s+/).length <= 8 && CONFIRMATION_RE.test(trimmed)) return 'confirmation'
    const st = todoState.get(sid)
    // A plan is already running (or waiting to start): do not stack another one.
    // Auto-injected Debug tasks do not count as running work.
    if (Array.isArray(st?.todos) && st.todos.some((t) => t.status !== 'completed' && !t.auto && !/^debug:/i.test(t.content))) return 'plan-active'
    // A plan that was never started stops blocking after 30 minutes.
    /* node:coverage ignore next */ // unreachable defensive guard: state entries always carry updatedAt
    if (!Array.isArray(st?.todos) && Array.isArray(st?.tasks) && st.tasks.length > 0 && nowTs - (st.updatedAt || 0) < 30 * 60 * 1000) return 'plan-pending'
    return null
  }

  /**
   * Auto Task Plan: when the client toggle is ON for a session, a direct user
   * message may trigger a background task-plan generation (fire-and-forget).
   * Cost controls: smart filter (see autoPlanSkipReason), one call at a time per
   * session, hourly cap, 5 s cooldown — counted only by calls that actually
   * produce tasks (an empty generation is free) — plus a plan-only prompt (no
   * rewritten prompt is generated), Quick context by default, a small output cap
   * and the lowest reasoning effort.
   */
  function scheduleAutoPlan(sid, text) {
    try {
      const nowTs = Date.now()
      const last = autoPlanCooldown.get(sid) || 0
      if (nowTs - last < 5000) return
      if (autoPlanSkipReason(sid, text)) return
      const agent = agents.get(sid)
      if (!agent) return
      autoPlanInFlight.add(sid)

      ;(async () => {
        try {
          const result = await enhanceText(text, agent, autoPlanLifetime.signal, autoPlanDetail, true, {
            kind: 'auto',
            skipRateLimit: true,
            planOnly: true,
            maxTokens: autoPlanMaxOutputTokens,
            provider: config.autoPlanProvider || undefined,
            model: config.autoPlanModel || undefined,
          })
          if (!result.tasks.length) return
          // The generation produced a plan: only now do the 5 s cooldown and the
          // hourly cap count the attempt (a response without tasks is free).
          autoPlanCooldown.set(sid, nowTs)
          const times = (autoPlanTimes.get(sid) || []).filter((t) => nowTs - t < 3600000)
          times.push(nowTs)
          autoPlanTimes.set(sid, times)
          storePlan(sid, result.tasks, autoPlanDetail, { instructed: false, keepRev: true })
        } catch (err) {
          // Auto-generation never surfaces errors to the user, but the cause is not
          // swallowed: it must be visible to diagnosis in the host log.
          if (!disposed) console.warn('[enhance-prompt] auto plan failed' + (sid ? ' for ' + sid : '') + ':', err?.message || String(err))
        } finally {
          autoPlanInFlight.delete(sid)
        }
      })()
    } catch (err) {
      console.warn('[enhance-prompt] auto plan scheduling failed:', err?.message || String(err))
    }
  }

  /**
   * Merge a generated plan into the session's state. Only the model's todo_write
   * or the Clear button remove tasks, with one exception (v1.8.2): a manual
   * enhance supersedes the tasks of the manual enhance right before it when no
   * prompt was sent in between — that plan was never put in play (a double ✨
   * or a second try on the same draft must not stack two plans).
   */
  function storePlan(sid, newTasks, mode, opts) {
    const prev = todoState.get(sid)
    const manual = opts?.instructed === true
    const userSeq = manual ? countDirectUserMessages(agents.get(sid)?.session) : null
    const last = prev?.lastManual
    const superseded = manual && userSeq !== null && last && last.userSeq === userSeq ? new Set(last.ids) : null
    const keptTasks = superseded ? prev.tasks.filter((t) => !superseded.has(t.id)) : prev?.tasks
    const prevKeys = new Set((keptTasks || []).map((t) => normContent(t.content)))
    const mergedTasks = mergeTaskLists(keptTasks, newTasks)
    const liveList = Array.isArray(prev?.todos) && prev.todos.length > 0 ? prev.todos : null
    // Live rows appended for the superseded plan leave with it; the model's own rows stay.
    const keptTodos = superseded && liveList ? liveList.filter((t) => !(/^P/.test(t.id) && superseded.has(t.planTaskId))) : liveList
    const mergedTodos = liveList ? mergeLiveTodos(keptTodos, newTasks, mergedTasks) : null
    const rev = Date.now()
    // Tasks the model has not been told about yet. A manual enhance embeds the
    // instructions in the prompt itself; an auto plan delivers them through the
    // dynamic prompt context until the model's next todo_write acknowledges them.
    const added = mergedTasks.filter((t) => !prevKeys.has(normContent(t.content)))
    const dueTasks = opts?.instructed === true ? (prev?.dueTasks || []) : (prev?.dueTasks || []).concat(added).slice(-MAX_TASKS)
    todoState.set(sid, {
      ...(prev || {}),
      planId: prev?.planId || rev,
      rev: opts?.keepRev ? (prev?.rev || rev) : rev,
      mode,
      tasks: mergedTasks,
      todos: mergedTodos,
      source: mergedTodos ? 'live' : 'plan',
      dueTasks,
      lastManual: manual ? { ids: added.map((t) => t.id), userSeq } : last,
      updatedAt: rev,
    })
    pruneTodoState()
    saveStateNow()
    // v1.8.0: under a complete persona the context never reaches the model —
    // deliver the new tasks by inbox instead (a manual enhance embeds them in
    // the prompt it answers with).
    if (opts?.instructed !== true) deliverPlanByInject(sid)
    return rev
  }

  // --- Log-backed reconciliation: the session log is the source of truth ---
  function lastTodoWriteFromLog(session) {
    try {
      if (typeof session?.snapshotEvents !== 'function') return null
      const events = session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e && e.type === 'todo/write') {
          return Array.isArray(e.data?.todos) ? { todos: e.data.todos, index: i, events } : null
        }
      }
      return undefined // scanned the whole log: no todo/write
    } catch (err) {
      // A cold or half-restored session (right after a host restart) may throw here. The
      // panel keeps the in-memory list; the cause is logged, never swallowed.
      console.warn('[enhance-prompt] session log read failed:', err?.message || String(err))
      return null
    }
  }

  /**
   * Number of prompts the user actually sent in this session, read from the
   * durable log (injected messages carry another source.kind and do not count).
   * `null` when the log cannot be read: callers then keep the merge.
   */
  function countDirectUserMessages(session) {
    try {
      if (typeof session?.snapshotEvents !== 'function') return null
      let count = 0
      for (const e of session.snapshotEvents()) {
        // `isDirectUserMessage` only classifies the payload; it does not filter the
        // event kind. todo/write, tool/call, turn/start and system/message carry no
        // source.kind and would otherwise be counted as prompts the user sent.
        if (e?.type === 'user/message' && isDirectUserMessage(e.data)) count++
      }
      return count
    } catch (err) {
      console.warn('[enhance-prompt] direct prompt count read failed:', err?.message || String(err))
      return null
    }
  }

  /** Once per session per process: rebuild the live list from the durable log. */
  function reconcileFromLog(sid) {
    if (!sid || reconciled.has(sid)) return
    try {
      const session = agents.get(sid)?.session
      if (!session) return
      const found = lastTodoWriteFromLog(session)
      // undefined = the log was scanned successfully and has no todo/write (done);
      // null = unreadable / malformed (retry on the next GET instead of giving up).
      if (found === undefined) { reconciled.add(sid); return }
      if (!found) return
      const mark = clearedLogs.get(sid)
      if (mark) {
        // A null watermark (unreadable log at clear time) fails closed.
        if (!Number.isFinite(mark.watermark)) return
        // The prefix must still be byte-for-byte the one the watermark covered:
        // a compacted/rewritten log invalidates the index, so do not guess.
        if (logPrefixDigest(found.events, mark.watermark) !== mark.digest) {
          console.warn('[enhance-prompt] clear watermark invalidated by a rewritten session log for ' + sid)
          return
        }
        // Log entries older than the clear's watermark belong to the wiped list.
        if (found.index < mark.watermark) return
        consumeClearedLog(sid)
      }
      const logged = found.todos
      const current = Array.isArray(todoState.get(sid)?.todos) ? todoState.get(sid).todos : null
      /* node:coverage ignore next */ // unreachable defensive guard: list is always an array here
      const sig = (list) => (list || []).map((t) => (t.status || '') + '|' + String(t.content ?? '').trim()).join('\n')
      if (current && sig(current.filter((t) => !t.auto)) === sig(logged)) { reconciled.add(sid); return }
      foldTodosInto(sid, logged)
      reconciled.add(sid)
    } catch (err) {
      // Reconciliation is best-effort (the panel keeps serving the in-memory list), but
      // the cause is logged: a half-restored session right after a host restart must
      // not fail invisibly.
      console.warn('[enhance-prompt] log reconciliation failed for session ' + sid + ':', err?.message || String(err))
    }
  }

  // --- Subagent hierarchy ---
  function childrenIndex() {
    const kids = new Map()
    for (const [child, link] of subagentLinks) {
      const arr = kids.get(link.parentSid)
      if (arr) arr.push([child, link])
      else kids.set(link.parentSid, [[child, link]])
    }
    /* node:coverage ignore next */ // unreachable defensive guard: createdAt is always set on links
    for (const arr of kids.values()) arr.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0))
    return kids
  }

  function descendantsOf(sid) {
    const kids = childrenIndex()
    const out = []
    const seen = new Set([sid])
    const queue = [sid]
    while (queue.length) {
      const cur = queue.shift()
      for (const [child] of kids.get(cur) || []) {
        if (seen.has(child)) continue
        seen.add(child)
        out.push(child)
        queue.push(child)
      }
    }
    return out
  }

  /** Display list of one session: live todos (with plan metadata) or the plan. */
  function viewTodos(sid) {
    const st = todoState.get(sid)
    if (!st) return []
    const plan = Array.isArray(st.tasks) ? st.tasks : []
    if (Array.isArray(st.todos)) {
      if (st.todos.length === 0) return [] // the model cleared its list
      const byId = new Map(plan.map((p) => [p.id, p]))
      return st.todos.map((t) => {
        const p = t.planTaskId ? byId.get(t.planTaskId) : null
        return {
          id: p ? p.id : t.id,
          content: t.content,
          status: t.status,
          weight: p?.weight || 1,
          estimate: p?.estimate ?? null,
          dependsOn: p?.dependsOn || [],
          auto: t.auto === true || /^debug:/i.test(t.content),
        }
      })
    }
    return plan.map((t) => ({
      id: t.id,
      content: t.content,
      status: 'pending',
      weight: t.weight || 1,
      estimate: t.estimate ?? null,
      dependsOn: t.dependsOn || [],
      auto: false,
    }))
  }

  function anchorIndex(view, link) {
    if (link.anchor) {
      const i = view.findIndex((t) => normContent(t.content) === link.anchor)
      if (i >= 0) return i
    }
    const active = view.findIndex((t) => t.status === 'in_progress')
    if (active >= 0) return active
    return view.length ? 0 : -1 // no active task: the first task
  }

  /**
   * Flat, depth-annotated rows for a session and every subagent below it.
   * Subagent tasks appear as sub-tasks of the parent's task they were started
   * under, recursively. Iterative (explicit stack): depth is only limited by MAX_DEPTH.
   */
  function composeRows(rootSid) {
    const kids = childrenIndex()
    const rows = []
    const visited = new Set([rootSid])
    const stack = []

    function makeFrame(sid, depth) {
      const view = viewTodos(sid)
      const links = kids.get(sid) || []
      const anchored = new Map()
      const loose = []
      for (const [child, link] of links) {
        const at = anchorIndex(view, link)
        if (at < 0) { loose.push(child); continue }
        const arr = anchored.get(at)
        if (arr) arr.push(child)
        else anchored.set(at, [child])
      }
      return { sid, depth, view, anchored, i: 0, queue: loose.slice() }
    }
    function labelOf(sid) {
      const l = subagentLinks.get(sid)
      return l ? (l.name || String(sid).slice(0, 8)) : null
    }

    stack.push(makeFrame(rootSid, 0))
    while (stack.length && rows.length < MAX_TASKS) {
      const f = stack[stack.length - 1]
      if (f.queue.length) {
        const child = f.queue.shift()
        const childDepth = f.queueDepth !== undefined ? f.queueDepth : f.depth + 1
        if (!visited.has(child) && childDepth <= MAX_DEPTH) {
          visited.add(child)
          stack.push(makeFrame(child, childDepth))
        }
        continue
      }
      f.queueDepth = undefined
      if (f.i >= f.view.length) { stack.pop(); continue }
      const t = f.view[f.i]
      rows.push({
        key: f.sid + ':' + f.i,
        id: t.id,
        content: t.content,
        status: t.status,
        weight: t.weight,
        estimate: t.estimate,
        dependsOn: t.dependsOn,
        auto: t.auto,
        depth: f.depth,
        sessionId: f.sid,
        agent: labelOf(f.sid),
      })
      f.queue = (f.anchored.get(f.i) || []).slice()
      f.queueDepth = f.depth + 1
      f.i++
    }
    return rows
  }

  /** Cheap change marker for the whole tree (lets the client skip unchanged polls). */
  function treeStamp(rootSid) {
    let maxUpdated = todoState.get(rootSid)?.updatedAt || 0
    let maxStale = todoState.get(rootSid)?.staleAt || 0
    let maxTodoRev = todoState.get(rootSid)?.todoRev || 0
    for (const child of descendantsOf(rootSid)) {
      const cs = todoState.get(child)
      const u = cs?.updatedAt || 0
      if (u > maxUpdated) maxUpdated = u
      const s = cs?.staleAt || 0
      if (s > maxStale) maxStale = s
      const r = cs?.todoRev || 0
      if (r > maxTodoRev) maxTodoRev = r
    }
    // usage changes must bump the stamp too, or the client would keep a stale ⚡ counter
    const active = agents.get(rootSid)?.status === 'running' ? 1 : 0
    return maxUpdated + '.' + linksVersion + '.' + (todoState.get(rootSid)?.rev || 0) + '.' + (usageStats.get(rootSid)?.updatedAt || 0) + '.' + maxStale + '.' + maxTodoRev + '.' + active
  }

  /** Stop the session's agent and its subagents (best effort, documented APIs). */
  function cancelSessionWork(sid, descendants) {
    for (const child of descendants) {
      try {
        if (typeof subagentsSvc?.interrupt === 'function') {
          subagentsSvc.interrupt(child, { kind: 'user' })
        } else {
          agents.get(child)?.cancel?.({ kind: 'user' })
        }
      } catch { /* ignore */ }
    }
    try {
      const agent = agents.get(sid)
      if (agent && typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
    } catch { /* ignore — stopping is best-effort */ }
  }

  try {
    const off = ctx.on('session/event', (session, event) => {
      try {
        if (!event) return
        const sid = session?.id
        if (!sid) return

        // v1.8.0) a complete persona drops every prompt context: track the mode
        // and hand a pending plan to the model by inbox
        if (event.type === 'system/message') {
          notePromptMode(sid, event.data)
          return
        }

        // 0) direct user message -> auto Task Plan when the toggle is ON for this session
        if (event.type === 'user/message') {
          if (taskPlanPrefs.get(sid) === true && isDirectUserMessage(event.data)) {
            const text = extractUserText(event)
            if (text) scheduleAutoPlan(sid, text)
          }
          return
        }

        // 1) tool/call (log-only, committed BEFORE execution): remember the tool name only
        if (event.type === 'tool/call') {
          rememberCall(event.data?.callId, event.data?.name)
          return
        }

        // 2) tool/result: failures carry `message.isError` / `error`
        if (event.type === 'tool/result') {
          handleToolResult(sid, event.data)
          return
        }

        // 3) committed todo/write snapshot (authoritative, last write wins)
        if (event.type === 'todo/write') {
          foldTodosInto(sid, event.data?.todos)
        }
        // 3b) turno concluído com itens abertos -> o snapshot pode ter ficado para trás
        if (event.type === 'turn/end') {
          if (event.data?.reason?.kind === 'completed' && markStaleOnTurnEnd(sid)) deliverPlanByInject(sid)
          return
        }
      } catch (err) {
        // Never break the session feed because of panel bookkeeping — but never
        // lose the cause either (the event type makes the warning actionable).
        console.warn('[enhance-prompt] session event handler failed' + (event?.type ? ' (' + event.type + ')' : '') + ':', err?.message || String(err))
      }
    })
    if (typeof off === 'function') disposeEventListener = off
  } catch (err) {
    console.warn('[enhance-prompt] session/event listener failed:', err?.message)
  }

  // 4) agent step/turn errors -> auto-correction branch
  try {
    const offErr = ctx.on('agent/error', (payload) => {
      try {
        const sid = payload?.agent?.session?.id || payload?.agent?.id
        if (!sid) return
        const errName = String(payload?.error?.name || '')
        if (/abort/i.test(errName)) return // user cancellation is not a bug
        injectDebugTask(sid, 'investigate agent error (turn ' + (payload?.turn ?? '?') + ')')
      } catch { /* ignore */ }
    })
    if (typeof offErr === 'function') disposeErrorListener = offErr
  } catch (err) {
    console.warn('[enhance-prompt] agent/error listener failed:', err?.message)
  }

  // 5) subagent started -> its tasks become sub-tasks of the parent's active task
  try {
    const offSub = ctx.on('subagent/start', (info) => {
      try {
        const child = info?.id ?? info?.childId ?? info?.sessionId
        const parent = info?.parentSessionId ?? info?.parentId
        if (!child || !parent || child === parent) return
        // `subagent/start` fires once per residency epoch (again on resume):
        // keep the original anchor and creation order.
        if (subagentLinks.has(child)) return
        if (subagentLinks.size >= MAX_TASKS) return
        // Refuse cycles and absurd nesting.
        let depth = 1
        let cur = parent
        while (cur && subagentLinks.has(cur)) {
          if (cur === child || ++depth > MAX_DEPTH) return
          cur = subagentLinks.get(cur).parentSid
        }
        if (cur === child) return
        let name = null
        try { name = subagentsSvc?.namesOf?.(agents.get(child))?.self || null } catch { name = null }
        const view = viewTodos(parent)
        const active = view.find((t) => t.status === 'in_progress') || view.find((t) => t.status === 'pending') || view[0]
        subagentLinks.set(child, {
          parentSid: parent,
          anchor: active ? normContent(active.content) : null,
          name: name || info?.name || null,
          provider: info?.provider || null,
          createdAt: Date.now(),
        })
        linksVersion++
        saveState()
      } catch { /* ignore */ }
    })
    if (typeof offSub === 'function') disposeSubagentListener = offSub
  } catch (err) {
    console.warn('[enhance-prompt] subagent/start listener failed:', err?.message)
  }

  // 6) Auto plans reach the model without touching the user's prompt: a dynamic
  //    prompt context (durable, cache-safe snapshot) carries the task instructions
  //    until the model starts tracking with todo_write.
  try {
    if (typeof systemPromptSvc?.context === 'function') {
      const off = systemPromptSvc.context({
        name: 'enhance-prompt:task-plan',
        order: 9000,
        interpolate: false,
        text: (assembleCtx) => {
          try {
            // DSH >= 44 exposes the assembling agent (`agent.session`); newer
            // docs also describe `session` directly. Accept both.
            const sid = assembleCtx?.agent?.session?.id || assembleCtx?.session?.id || assembleCtx?.agent?.id
            const st = sid ? todoState.get(sid) : null
            if (!st || taskPlanPrefs.get(sid) !== true) return ''
            const parts = []
            // Uma única injeção por estado stale; turn/end novo com pendências rearma.
            if (st.staleAt && !st.staleNudgedAt) {
              st.staleNudgedAt = Date.now()
              saveStateNow()
              parts.push(STALE_NUDGE_TEXT)
            }
            if (Array.isArray(st.dueTasks) && st.dueTasks.length > 0) {
              parts.push('## Task Management\n' + taskManagementBody(st.dueTasks))
            }
            return parts.join('\n\n')
          } catch { return '' }
        },
      })
      if (typeof off === 'function') disposeContext = off
    }
  } catch (err) {
    console.warn('[enhance-prompt] task-plan context registration failed:', err?.message)
  }

  /**
   * Open the LLM stream with the cost controls applied: output cap and the lowest
   * reasoning effort the model offers, resolved through `llm.prepareCall` (the
   * documented way to read model metadata). Falls back to a plain stream when the
   * runtime has no prepareCall or rejects the controls.
   */
  async function openStream(provider, model, base, controls) {
    const signal = base.signal
    if (typeof llm.prepareCall === 'function') {
      try {
        const prepared = await llm.prepareCall({ provider, model }, signal, (current, info) => {
          const next = { ...current }
          if (controls.maxTokens) {
            const modelCap = info?.defaultMaxTokens
            next.maxTokens = modelCap && modelCap < controls.maxTokens ? modelCap : controls.maxTokens
          }
          const efforts = info?.reasoning?.efforts // ordered from least to greatest effort
          if (Array.isArray(efforts) && efforts.length > 0 && reasoningSetting !== 'default') {
            const wanted = reasoningSetting === 'lowest' ? null : efforts.find((e) => e.id === reasoningSetting)
            next.reasoningEffort = (wanted || efforts[0]).id
          }
          if (temperature !== undefined) next.temperature = temperature
          return next
        })
        return prepared.stream({ ...prepared.config, ...base })
      } catch (err) {
        /* node:coverage ignore next */ // unreachable defensive guard: signal is always defined here (combined timeout signal)
        if (signal?.aborted) throw err
        // Unsupported controls or an adapter without prepareCall: fall back to the plain call.
      }
    }
    return llm.stream({ provider, model, ...base })
  }

  /**
   * Core enhancement logic: takes text, calls LLM, returns enhanced text and/or the task plan.
   * opts: { kind: 'manual' | 'command' | 'auto', skipRateLimit, planOnly, maxTokens, provider, model }
   * Includes timeout, cancellation, input sanitization, rate limiting and usage tracking.
   */
  async function enhanceText(text, agent, signal, overrideDetailLevel, taskPlanEnabled, opts = {}) {
    /* node:coverage ignore next */ // unreachable defensive guard: every caller passes opts.kind
    const kind = opts.kind || 'manual'
    const planOnly = opts.planOnly === true
    const guarded = kind !== 'auto'
    const sid = agent?.session?.id || agent?.id

    // --- Input sanitization ---
    /* node:coverage ignore next 4 */ // unreachable defensive guard: callers never pass blank text (HTTP/command/auto all guard before)
    let sanitized = (text || '').trim()
    if (!sanitized) {
      throw new Error('No text provided.')
    }
    if (sanitized.length > MAX_PROMPT_LENGTH) {
      sanitized = sanitized.slice(0, MAX_PROMPT_LENGTH) + '\n…[truncated — prompt exceeded ' + MAX_PROMPT_LENGTH + ' chars]'
    }

    // --- Rate limiting (manual calls only) + one manual call at a time per session ---
    if (guarded) {
      const now = Date.now()
      if (!opts.skipRateLimit && now - lastRequestTime < RATE_LIMIT_MS) {
        const waitSec = Math.ceil((RATE_LIMIT_MS - (now - lastRequestTime)) / 1000)
        throw new Error(`Rate limited. Wait ${waitSec}s before enhancing again.`)
      }
      if (sid && manualInFlight.has(sid)) {
        throw new Error('An enhancement is already running for this session.')
      }
      if (sid) manualInFlight.add(sid)
    }

    try {
      // --- Resolve detail level ---
      const effectiveLevel = overrideDetailLevel || detailLevel
      const effectiveQuick = effectiveLevel === 'quick'
      const effectiveSystemPrompt = planOnly
        ? PLAN_ONLY_SYSTEM_PROMPT
        : (config.systemPrompt || (effectiveQuick ? QUICK_SYSTEM_PROMPT : DEEP_SYSTEM_PROMPT))
      const effectiveIncludeContext = effectiveQuick ? false : (config.includeContext !== false)
      const effectiveMaxContext = posInt(config.maxContextMessages, effectiveQuick ? 3 : 10)
      // Task Plan can be disabled per request (client toggle) — classic behavior.
      const effectiveTaskPlan = planOnly ? true : taskPlanEnabled !== false

      // --- Resolve provider and model ---
      const selection = agent?.model?.current?.()
      const provider = opts.provider || config.provider || selection?.provider
      const model = opts.model || config.model || selection?.model

      if (!provider || !model) {
        throw new Error('No LLM provider/model configured. Ensure the session has a model selected.')
      }

      // --- Build the single system prompt (documented one-shot `system` field) ---
      let systemText = effectiveSystemPrompt + (effectiveTaskPlan ? taskListSuffix(effectiveQuick, planOnly) : '')

      // Context from the session and workspace (skipped in quick mode)
      const contextInfo = { workspace: false, messages: 0 }
      if (effectiveIncludeContext && agent) {
        const contextParts = []

        const workspaceCtx = buildWorkspaceContext(workingDirectory, agent)
        if (workspaceCtx) {
          contextParts.push(workspaceCtx)
          contextInfo.workspace = true
        }

        const conversation = buildConversationContext(agent, effectiveMaxContext, maxContextChars)
        if (conversation.text) {
          contextParts.push(conversation.text)
          contextInfo.messages = conversation.count
        }

        if (contextParts.length > 0) {
          systemText += `\n\n=== CONTEXT FOR ENHANCEMENT ===\nUse this context to make the result SPECIFIC to this project and session. Reference actual paths, files, and details from below.\n\n${contextParts.join('\n\n')}\n=== END CONTEXT ===`
        }
      }

      const messages = [{ role: 'user', content: [{ type: 'text', text: sanitized }] }]

      // --- Stream the LLM response: timeout + caller cancellation + cost controls ---
      const timeoutSignal = AbortSignal.timeout(LLM_TIMEOUT_MS)
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

      let enhanced = ''
      let usage = null
      let truncated = false
      let started = false
      const cancelledOrTimedOut = () => {
        if (signal?.aborted) return new Error('Enhancement cancelled.')
        if (timeoutSignal.aborted) return new Error(`LLM request timed out after ${LLM_TIMEOUT_MS / 1000}s.`)
        return null
      }
      try {
        const stream = await openStream(provider, model, { messages, system: systemText, signal: combined }, {
          maxTokens: opts.maxTokens || maxOutputTokens,
        })
        started = true
        for await (const chunk of stream) {
          if (combined.aborted) break
          if (chunk.type === 'text-delta' && chunk.text) {
            enhanced += chunk.text
          }
          if (chunk.type === 'usage' && chunk.usage) {
            usage = chunk.usage
          }
          if (chunk.type === 'finish') {
            // DSH 44: `{ type: 'finish', reason: { kind, failure? } }`; older builds put `failure` on the chunk.
            const reason = chunk.reason
            const failure = chunk.failure || reason?.failure
            if (failure && reason?.kind !== 'aborted') {
              throw new Error(failure.message || failure.code || 'LLM request failed')
            }
            if (reason?.kind === 'aborted' && !combined.aborted) {
              throw new Error(failure?.message || 'LLM request aborted')
            }
            if (reason?.kind === 'max-tokens') truncated = true
            break
          }
        }
      } catch (err) {
        // Tokens were probably spent even though the call did not complete: count the call.
        if (started) addUsage(sid, usage, kind)
        throw cancelledOrTimedOut() || err
      }
      const stopped = cancelledOrTimedOut()
      if (stopped) {
        addUsage(sid, usage, kind)
        throw stopped
      }

      const raw = enhanced.trim()
      if (!raw && !planOnly) {
        // The provider may have billed the call even though no text came back
        // (content filter, refusal, malformed stream): count it before failing.
        addUsage(sid, usage, kind)
        throw new Error('The model returned an empty response.')
      }

      // --- Parse and strip the <task_list> block (graceful fallback) ---
      const parsedResult = effectiveTaskPlan ? parseTaskList(raw) : { text: raw, tasks: [] }
      const cleanText = planOnly ? '' : parsedResult.text
      const tasks = parsedResult.tasks
      // A planOnly (auto) call that produced no tasks is free: nothing is recorded.
      if (!(planOnly && tasks.length === 0)) addUsage(sid, usage, kind)
      if (!planOnly && !cleanText) throw new Error('The model returned only a task list and no prompt text.')

      // Append the live-tracking instruction only when we actually have tasks.
      const finalText = tasks.length > 0 && !planOnly ? cleanText + taskManagementSection(tasks) : cleanText

      if (guarded && !opts.skipRateLimit) lastRequestTime = Date.now() // limit counts from the last success
      return { text: finalText, tasks, plainText: cleanText, context: contextInfo, usage, truncated }
    } finally {
      if (guarded && sid) manualInFlight.delete(sid)
    }
  }

  // --- Register the /enhance slash command ---
  const disposeCommand = commands.register({
    name: 'enhance',
    description: 'Enhance the current prompt with AI-generated technical detail',
    input: { hint: '<text to enhance>' },
    handler: async ({ agent, rawInput }, signal) => {
      const text = (rawInput || '').trim()

      if (!text) {
        return {
          kind: 'success',
          text: 'Usage: type your prompt in the composer, then click the ✨ button or run /enhance <your prompt>. The AI will transform it into a detailed, technically precise prompt.',
        }
      }

      try {
        const result = await enhanceText(text, agent, signal, undefined, undefined, { kind: 'command' })
        return { kind: 'success', text: result.text }
      } catch (err) {
        return {
          kind: 'error',
          text: `Enhancement failed: ${err?.message || String(err)}`,
        }
      }
    },
  })

  // --- Register a web route for the client button ---
  let disposeRoute = () => {}
  try {
    disposeRoute = webServer.register({
      kind: 'exact',
      path: '/plugin/enhance-prompt',
      auth: 'required',
      handler: async (req, res, peer) => {
        try {
          // Same-origin GUI route with explicit host route admission (`auth: 'required'`):
          // no CORS headers. Owner-only for a present Peer: any non-owner principal is
          // refused (fail closed). A missing Peer is intentionally not rejected here.
          if (peer && peer.principal?.kind !== 'owner') {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Forbidden' }))
            return
          }

          // Preflight (same-origin clients never send it; answered for tooling)
          if (req.method === 'OPTIONS') {
            res.writeHead(204)
            res.end()
            return
          }

          // --- GET: live Task Plan state for the client panel ---
          if (req.method === 'GET') {
            // Read-only bookkeeping: whatever happens below, the client gets a usable 200
            // (a 500 here froze the live panel on a stale snapshot) and the cause is logged
            // with its stack, so a broken path is never invisible.
            let sid = null
            try {
              const url = new URL(req.url || '/', 'http://localhost')
              sid = url.searchParams.get('session')
              const since = url.searchParams.get('since')
              // STRICT per-session isolation: never leak another session's plan.
              if (sid) {
                syncStateFromDisk()
                reconcileFromLog(sid)
              }
              const state = sid ? todoState.get(sid) : undefined
              const stale = !!(state && state.staleAt)
              const running = !!(sid && agents.get(sid)?.status === 'running')
              const hasTree = !!sid && (!!state || descendantsOf(sid).some((c) => todoState.has(c)))
              res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              if (!hasTree) {
                res.end(JSON.stringify({ planId: null, tasks: [], todos: null, rows: [], stale: false, staleAt: 0, running, usage: usageStats.get(sid) || null, panel: panelMode, hideNativeTodoCard: hideNativeTodoCard, ui: servedUi }))
                return
              }
              const stamp = treeStamp(sid)
              if (since && since === stamp) {
                res.end(JSON.stringify({ planId: state?.planId || 'tree', stamp, unchanged: true, stale, staleAt: state?.staleAt || 0, running, usage: usageStats.get(sid) || null, panel: panelMode, hideNativeTodoCard: hideNativeTodoCard, ui: servedUi }))
                return
              }
              res.end(JSON.stringify({
                planId: state?.planId || 'tree',
                rev: state?.rev || 0,
                mode: state?.mode || detailLevel,
                tasks: state?.tasks || [],
                todos: state?.todos ?? null,
                source: state?.source || 'plan',
                updatedAt: state?.updatedAt || 0,
                stale,
                staleAt: state?.staleAt || 0,
                running,
                stamp,
                rows: composeRows(sid),
                usage: usageStats.get(sid) || null,
                panel: panelMode, hideNativeTodoCard: hideNativeTodoCard,
                ui: servedUi,
              }))
            } catch (err) {
              console.warn('[enhance-prompt] Task Plan GET failed' + (sid ? ' for session ' + sid : '') + ':', err?.stack || err?.message || String(err))
              // Headers already sent (status locked to 200): only the body is completed; otherwise the
              // degraded answer is written from scratch. Either way the client gets a parseable plan.
              const degraded = JSON.stringify({ planId: null, tasks: [], todos: null, rows: [], stale: false, staleAt: 0, running: false, usage: null, panel: panelMode, hideNativeTodoCard: hideNativeTodoCard, ui: servedUi })
              if (!res.headersSent) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              }
              if (!res.writableEnded) res.end(degraded)
            }
            return
          }

          // --- DELETE: clear this session's Task Plan (cancel development) ---
          if (req.method === 'DELETE') {
            const url = new URL(req.url || '/', 'http://localhost')
            const sid = url.searchParams.get('session')
            if (!sid || !sid.trim()) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'session query param is required' }))
              return
            }
            const descendants = descendantsOf(sid)
            const cleared = todoState.delete(sid)
            forget(sid)
            for (const child of descendants) {
              todoState.delete(child)
              subagentLinks.delete(child)
              forget(child)
            }
            linksVersion++
            reconciled.add(sid) // never resurrect a cleared list from the session log
            // Durable clear: the log keeps old todo/write snapshots, so remember the
            // watermark that reconciliation must ignore after a restart.
            for (const d of [sid, ...descendants]) noteClearedLog(d)
            saveState()
            // Best-effort: stop the agent (agent.cancel) and its subagents.
            cancelSessionWork(sid, descendants)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ cleared, descendants: descendants.length }))
            return
          }

          // --- PATCH: client reports the Task Plan toggle preference per session ---
          if (req.method === 'PATCH') {
            const chunks = []
            let bodySize = 0
            for await (const chunk of req) {
              bodySize += chunk.length
              if (bodySize > MAX_BODY_SIZE) {
                res.writeHead(413, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: `Request body too large (max ${MAX_BODY_SIZE / 1024} KB)` }))
                return
              }
              chunks.push(chunk)
            }
            const body = Buffer.concat(chunks).toString('utf8')
            try {
              const parsedCfg = JSON.parse(body || '{}')
              if (parsedCfg && typeof parsedCfg.sessionId === 'string' && parsedCfg.sessionId) {
                taskPlanPrefs.set(parsedCfg.sessionId, parsedCfg.taskPlan === true)
                if (taskPlanPrefs.size > MAX_PREFS) taskPlanPrefs.delete(taskPlanPrefs.keys().next().value)
                saveState()
              }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: true }))
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Invalid JSON body' }))
            }
            return
          }

          // Only accept POST
          if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Method not allowed' }))
            return
          }

          // --- Content-Type validation ---
          const contentType = (req.headers['content-type'] || '').toLowerCase()
          if (!contentType.includes('application/json')) {
            res.writeHead(415, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Content-Type must be application/json' }))
            return
          }

          // --- Body size limit (DoS protection) ---
          const contentLength = parseInt(req.headers['content-length'] || '0', 10)
          if (contentLength > MAX_BODY_SIZE) {
            res.writeHead(413, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: `Request body too large (max ${MAX_BODY_SIZE / 1024} KB)` }))
            return
          }

          // Read request body with size guard (chunks accumulate as Buffers so
          // multibyte UTF-8 sequences split between chunks survive the concat)
          const chunks = []
          let bodySize = 0
          for await (const chunk of req) {
            bodySize += chunk.length
            if (bodySize > MAX_BODY_SIZE) {
              res.writeHead(413, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: `Request body too large (max ${MAX_BODY_SIZE / 1024} KB)` }))
              return
            }
            chunks.push(chunk)
          }
          const body = Buffer.concat(chunks).toString('utf8')

          let parsed
          try {
            parsed = JSON.parse(body)
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Invalid JSON body' }))
            return
          }

          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Body must be a JSON object' }))
            return
          }
          const text = (typeof parsed.text === 'string' ? parsed.text : '').trim()
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'No text provided' }))
            return
          }

          // Strict detailLevel: only absent/null keeps the configured fallback
          const rawLevel = parsed.detailLevel
          if (rawLevel !== undefined && rawLevel !== null && rawLevel !== 'quick' && rawLevel !== 'deep') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'detailLevel must be "quick" or "deep"' }))
            return
          }

          // Allow per-request detailLevel override from the client
          const requestDetailLevel = rawLevel ?? null
          // Task Plan toggle from the client (default: enabled)
          const taskPlanEnabled = parsed.taskPlan !== false

          const sessionId = parsed.sessionId
          if (typeof sessionId !== 'string' || !sessionId.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'sessionId is required and must be a non-empty string.' }))
            return
          }
          // Strict per-session targeting: never fall back to another (or the most
          // recent) agent — that would use another session's model/conversation and
          // store the plan under the wrong session.
          const agent = agents.get(sessionId)
          if (!agent) {
            // No live session at all keeps the historical 409/boot message; an
            // unknown id while other sessions exist is a 404 for that id.
            if (agents.list().length === 0) {
              res.writeHead(409, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'No active session found. Open a session and select a model first.' }))
              return
            }
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Session not found: ' + sessionId }))
            return
          }

          // The client aborts the fetch when the user cancels: stop the LLM call too (no tokens burned after cancel).
          const abortCtl = new AbortController()
          const onClose = () => { if (!res.writableEnded) abortCtl.abort() }
          if (typeof res.on === 'function') res.on('close', onClose)
          let result
          try {
            result = await enhanceText(text, agent, abortCtl.signal, requestDetailLevel, taskPlanEnabled, { kind: 'manual' })
          } finally {
            if (typeof res.off === 'function') res.off('close', onClose)
          }
          const effectiveMode = requestDetailLevel || detailLevel

          // --- Store the generated Task Plan for live tracking ---
          // Merge semantics: a new enhancement ADDS to the existing plan of
          // this session instead of replacing it. Tasks already planned or
          // already tracked live are kept (with their status); only the
          // model's own todo_write updates can remove tasks.
          const sid = agent?.session?.id || sessionId
          let rev = null
          if (taskPlanEnabled && sid && result.tasks.length > 0) {
            rev = storePlan(sid, result.tasks, effectiveMode, { instructed: true })
          }

          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
          }
          res.end(JSON.stringify({
            enhanced: result.text,
            tasks: result.tasks,
            mode: effectiveMode,
            taskPlan: taskPlanEnabled,
            rev,
            context: result.context,
            usage: result.usage || null,
            usageTotals: usageStats.get(sid) || null,
            truncated: result.truncated === true,
          }))
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
          }
          res.end(JSON.stringify({ error: err?.message || String(err) }))
        }
      },
    })
  } catch (err) {
    console.warn('[enhance-prompt] web route registration failed:', err?.message)
  }

  return () => {
    disposed = true
    autoPlanLifetime.abort()
    disposeCommand()
    disposeRoute()
    disposeEventListener()
    disposeErrorListener()
    disposeSubagentListener()
    disposeContext()
    shimHandle.dispose()
    completePrompts.clear()
    promptModeChecked.clear()
    injectedPlans.clear()
    if (saveTimer) clearTimeout(saveTimer)
    writeStateNow() // final flush before unload
    todoState.clear()
    subagentLinks.clear()
  }
}

/** Normalize task content for dedup/matching. */
function normContent(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9À-￿]+/g, ' ').trim()
}

/** Stable fingerprint of the first `count` session-log events (clear-watermark guard). */
function logPrefixDigest(events, count) {
  return createHash('sha256').update(JSON.stringify(events.slice(0, count))).digest('hex')
}

/**
 * Similarity in [0, 1] between two task descriptions: 1 for equal text, 0.75-1
 * when one contains the other (long enough to be meaningful), else the Jaccard
 * index of their word sets.
 */
function similarity(a, b) {
  const na = normContent(a)
  const nb = normContent(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const shorter = Math.min(na.length, nb.length)
  if (shorter >= 8 && (na.includes(nb) || nb.includes(na))) {
    return 0.75 + 0.25 * (shorter / Math.max(na.length, nb.length))
  }
  const A = new Set(na.split(' ').filter((w) => w.length > 1))
  const B = new Set(nb.split(' ').filter((w) => w.length > 1))
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const w of A) if (B.has(w)) inter++
  return inter / (A.size + B.size - inter)
}

/** Extract plain text from a user/message session event. */
function extractUserText(event) {
  /* node:coverage ignore next */ // unreachable defensive guard: session events are always objects
  const data = event?.data || event || {}
  const content = data.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    let out = ''
    for (const b of content) {
      if (b && b.type === 'text' && b.text) out += b.text
    }
    return out.trim()
  }
  return ''
}

/**
 * Merge a freshly generated task list into the session's existing plan.
 * Existing tasks keep their id/weight/deps; only NEW content is appended.
 * Colliding ids are renamed AND the incoming `dependsOn` are remapped to the
 * final ids (a duplicate of an existing task maps to that task).
 */
function mergeTaskLists(existing, incoming) {
  const merged = Array.isArray(existing) ? existing.slice() : []
  const byKey = new Map()
  const usedIds = new Set()
  for (const t of merged) {
    byKey.set(normContent(t.content), t)
    usedIds.add(t.id)
  }
  const idMap = new Map() // incoming id -> final id
  const fresh = []
  let counter = merged.length
  /* node:coverage ignore next */ // unreachable defensive guard: callers always pass an array
  for (const t of incoming || []) {
    const key = normContent(t.content)
    /* node:coverage ignore next */ // unreachable defensive guard: parseTaskList never emits empty-content tasks
    if (!key) continue
    const dup = byKey.get(key)
    if (dup) { if (t.id) idMap.set(t.id, dup.id); continue }
    let id = t.id
    if (!id || usedIds.has(id)) {
      do { counter++; id = 'T' + counter } while (usedIds.has(id))
    }
    usedIds.add(id)
    if (t.id) idMap.set(t.id, id)
    const entry = { ...t, id }
    byKey.set(key, entry)
    fresh.push([entry, t.dependsOn])
  }
  for (const [entry, deps] of fresh) {
    /* node:coverage ignore next 3 */ // unreachable defensive guard: dependsOn is already sanitized (forward-only, unique) by parseTaskList
    entry.dependsOn = (Array.isArray(deps) ? deps : [])
      .map((d) => idMap.get(d))
      .filter((d, i, arr) => d && d !== entry.id && arr.indexOf(d) === i)
    merged.push(entry)
  }
  const kept = merged.slice(-MAX_TASKS)
  if (kept.length !== merged.length) {
    const ids = new Set(kept.map((t) => t.id))
    for (const t of kept) {
      if (Array.isArray(t.dependsOn)) t.dependsOn = t.dependsOn.filter((d) => ids.has(d))
    }
  }
  return kept
}

/**
 * Append new plan tasks (not already present) as pending items to the live
 * todo list, so an in-flight plan accumulates instead of being replaced.
 * The model's next todo_write remains authoritative and may prune them.
 * `planTasks` = the merged plan (used to link each new todo to its planned task).
 */
function mergeLiveTodos(todos, incoming, planTasks) {
  /* node:coverage ignore next */ // unreachable defensive guard: callers always pass an array
  const merged = (todos || []).slice()
  const seen = new Set(merged.map((t) => normContent(t.content)))
  /* node:coverage ignore next */ // unreachable defensive guard: callers always pass an array
  const planByKey = new Map((planTasks || []).map((p) => [normContent(p.content), p]))
  let n = merged.length
  /* node:coverage ignore next */ // unreachable defensive guard: callers always pass an array
  for (const t of incoming || []) {
    const key = normContent(t.content)
    if (!key || seen.has(key)) continue
    // Also skip when an existing todo contains / is contained by the new task.
    let dup = false
    for (const s of seen) {
      if (Math.min(s.length, key.length) >= 8 && (s.includes(key) || key.includes(s))) { dup = true; break }
      /* node:coverage ignore next */ // unreachable defensive guard: identical keys are filtered by seen.has(key) above
      if (s === key) { dup = true; break }
    }
    if (dup) continue
    seen.add(key)
    n++
    const item = { id: 'P' + n, content: t.content, status: 'pending' }
    const planned = planByKey.get(key)
    if (planned) item.planTaskId = planned.id
    merged.push(item)
  }
  return merged.slice(-MAX_TASKS)
}

/**
 * Parse and strip the <task_list> block from the raw LLM output.
 * Graceful fallback: no tags or malformed JSON -> enhanced text only, no tasks.
 * Duplicate contents are dropped (todo_write rejects duplicates) and `dependsOn`
 * keeps only EARLIER, existing tasks (no cycles, no dangling ids).
 * @returns {{ text: string, tasks: Array<{id: string, content: string, weight: number, estimate: number|null, dependsOn: string[], status: string}> }}
 */
function parseTaskList(raw) {
  const re = /<task_list>([\s\S]*?)<\/task_list>/gi
  const blocks = [...raw.matchAll(re)]
  // Strip EVERY block (a model may repeat it), then any dangling half block left by a token cap.
  let text = raw.replace(re, '')
  const open = text.search(/<task_list>/i)
  if (open >= 0) text = text.slice(0, open)
  text = text.replace(/<\/task_list>/gi, '').trim() // stray closing tag
  if (blocks.length === 0) return { text, tasks: [] }
  let tasks = []
  for (const block of blocks) { // first block whose JSON holds a tasks array wins
    let parsed
    try { parsed = JSON.parse(block[1].trim()) } catch { continue }
    if (!parsed || !Array.isArray(parsed.tasks)) continue
    const seenKeys = new Map() // normalized content -> surviving id
    const idMap = new Map()    // original id -> surviving id
    const kept = []
    for (const t of parsed.tasks) {
      if (!t || typeof t.content !== 'string' || !t.content.trim()) continue
      const content = t.content.replace(/<\/?task_list>/gi, '').trim().slice(0, 300) // task text never carries the protocol tags
      const key = normContent(content)
      if (!key) continue
      const origId = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : null
      if (seenKeys.has(key)) { if (origId) idMap.set(origId, seenKeys.get(key)); continue }
      if (kept.length >= MAX_GENERATED_TASKS) break
      let id = origId && !kept.some((k) => k.id === origId) ? origId : 'T' + (kept.length + 1)
      while (kept.some((k) => k.id === id)) id = id + '_'
      seenKeys.set(key, id)
      if (origId) idMap.set(origId, id)
      kept.push({
        id,
        content,
        weight: Number.isFinite(t.weight) ? Math.min(5, Math.max(1, Math.round(t.weight))) : 1,
        estimate: Number.isFinite(t.estimate) ? Math.min(480, Math.max(1, Math.round(t.estimate))) : null,
        dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => typeof d === 'string') : [],
        status: 'pending',
      })
    }
    const position = new Map(kept.map((k, i) => [k.id, i]))
    tasks = kept.map((k, i) => {
      k.dependsOn = k.dependsOn
        .map((d) => idMap.get(d) || d)
        .filter((d, j, arr) => position.has(d) && position.get(d) < i && arr.indexOf(d) === j)
        .slice(0, 5)
      return k
    })
    break
  }
  return { text, tasks }
}

/**
 * Build workspace context: working directory, project info.
 * @param {object} workingDirectory - The workingDirectory service (captured at activation).
 * @param {object} agent - The agent whose session provides the workspace.
 */
function buildWorkspaceContext(workingDirectory, agent) {
  try {
    const parts = []

    // Working directory
    const session = agent?.session
    if (session) {
      const cwd = workingDirectory?.get?.(session)
      if (cwd) {
        parts.push(`Working directory: ${cwd}`)
      }
    }

    // Session metadata (SessionHeader carries the creation cwd)
    if (session?.header) {
      if (session.header.cwd) {
        parts.push(`Session workspace: ${session.header.cwd}`)
      }
    }

    if (parts.length === 0) return ''
    return `## Workspace\n${parts.join('\n')}`
  } catch (err) {
    console.warn('[enhance-prompt] workspace context build failed:', err?.message || String(err))
    return ''
  }
}

let warnedNoConversationApi = false

/** Text of a derived message / event payload (ContentBlock[] or string). */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block && block.type === 'text' && block.text) text += block.text
  }
  return text
}

/**
 * Recent user/assistant messages for the enhancement context, within a character
 * budget. Uses the documented Session API: `deriveMessages()` (the model-visible
 * history) with `snapshotEvents()` as fallback. Injected context (non-'user'
 * sources) is skipped. User messages keep up to 600 chars; assistant messages 300
 * (600 for the latest one). Oldest entries are dropped first when `maxChars` is
 * exceeded (0 = unlimited).
 * @returns {{ text: string, count: number }}
 */
function buildConversationContext(agent, maxMessages, maxChars) {
  try {
    const session = agent?.session
    if (!session) return { text: '', count: 0 }

    // [{ role: 'User'|'Assistant', text }] in chronological order
    let entries = null
    if (typeof session.deriveMessages === 'function') {
      entries = []
      for (const m of session.deriveMessages()) {
        if (!m) continue
        if (m.role === 'user') {
          const kind = m.source?.kind
          if (kind && kind !== 'user') continue
          entries.push({ role: 'User', text: messageText(m.content) })
        } else if (m.role === 'assistant') {
          entries.push({ role: 'Assistant', text: messageText(m.content) })
        }
      }
    } else if (typeof session.snapshotEvents === 'function') {
      entries = []
      for (const e of session.snapshotEvents()) {
        if (e?.type === 'user/message') {
          const kind = e.data?.source?.kind
          if (kind && kind !== 'user') continue
          entries.push({ role: 'User', text: messageText(e.data?.content) })
        } else if (e?.type === 'assistant/message') {
          entries.push({ role: 'Assistant', text: messageText(e.data?.message?.content ?? e.data?.content) })
        }
      }
    }

    if (!entries) {
      if (!warnedNoConversationApi) {
        warnedNoConversationApi = true
        console.warn('[enhance-prompt] session.deriveMessages()/snapshotEvents() unavailable: Deep mode runs without conversation context')
      }
      return { text: '', count: 0 }
    }

    const picked = entries.filter((e) => e.text.trim()).slice(-maxMessages)
    if (picked.length === 0) return { text: '', count: 0 }
    let lastAssistant = -1
    picked.forEach((e, i) => { if (e.role === 'Assistant') lastAssistant = i })
    let parts = picked.map((e, i) => {
      const limit = e.role === 'User' || i === lastAssistant ? 600 : 300
      const t = e.text.trim()
      return `[${e.role}]: ${t.length > limit ? t.slice(0, limit) + '…' : t}`
    })
    if (maxChars > 0) {
      let total = parts.reduce((n, p) => n + p.length, 0)
      while (parts.length > 1 && total > maxChars) { total -= parts[0].length; parts = parts.slice(1) }
    }
    return { text: `## Recent Conversation\n${parts.join('\n\n')}`, count: parts.length }
  } catch (err) {
    console.warn('[enhance-prompt] conversation context build failed:', err?.message || String(err))
    return { text: '', count: 0 }
  }
}

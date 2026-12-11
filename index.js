/**
 * Enhance Prompt — Host half.
 * Registers the /enhance slash command AND a web route for the client button.
 * v1.2.0: Task Plan — structured task list generation + live todo_write tracking.
 * v1.5.0: audited against the DSH docs — committed-only todo tracking, tool/result
 * failure detection, subagent task hierarchy, sticky plan<->todo matching, log-backed
 * reconciliation and an auto-plan that reaches the model through ctx.systemPrompt.
 * Transforms a brief user prompt into a highly detailed, technically precise prompt
 * via the configured LLM, grounded in the actual session and workspace context.
 *
 * Config options (set in cordis.patch.yml under the plugin row's config):
 *   detailLevel: 'quick' | 'deep'  (default: 'deep')
 *   systemPrompt: string           (override the system prompt)
 *   provider: string               (LLM provider override)
 *   model: string                  (LLM model override)
 *   includeContext: boolean        (default: true)
 *   maxContextMessages: number     (default: 10)
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const QUICK_SYSTEM_PROMPT = `You are a prompt engineer. Expand the user's brief prompt into a clearer, more specific, and technically precise version. Rules:
1. Preserve the original intent exactly.
2. Add relevant technical details and constraints the user likely wants but didn't state.
3. Structure with sections if the task is complex.
4. Keep the same language as the original.
5. Reply with ONLY the enhanced prompt — no preamble, no quotes, no meta-text.
6. If the input already contains an error message or warning, preserve it verbatim in a "## Mensagem Original" block.
7. If the prompt is already detailed, make minimal improvements.`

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
function taskListSuffix(quick) {
  return `

TASK LIST REQUIREMENT (mandatory final output step):
After the enhanced prompt text, on a new line, append EXACTLY this block and nothing else after it:
<task_list>
{"tasks":[{"id":"T1","content":"...","weight":1,"estimate":15,"dependsOn":[]}]}
</task_list>
Rules for the task list:
- ${quick
    ? 'Produce 3 to 6 MACRO tasks (high-level phases only).'
    : 'Produce 5 to 12 GRANULAR tasks, using dependsOn to express ordering where it matters.'}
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
  const lines = tasks.map((t) => `- [ ] ${t.content}`).join('\n')
  return `Track this exact task list with the todo_write tool. Every todo_write call REPLACES the whole list, so always send the complete array. Create all tasks at the start, copy each task's text EXACTLY as written below (do not reword it, and never repeat the same text twice), keep at most one task in_progress at a time, mark each one completed as soon as it is done, and never drop a task unless its work is truly finished or cancelled. If the plan needs to change (errors, new discoveries), update the todo list with todo_write instead of abandoning it.
${lines}`
}

function taskManagementSection(tasks) {
  return `

## Task Management
${taskManagementBody(tasks)}`
}

export const inject = ['commands', 'llm', 'webServer', 'agents', 'workingDirectory']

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
let lastRequestTime = 0               // Rate limiter state

export function apply(ctx, config) {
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

  // --- Durable persistence: Task Plans survive app restarts ---
  const STATE_VERSION = 1
  let stateFile = null
  try {
    const profileDir = process.env.DSH_PROFILE_DIR
      || path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
    stateFile = path.join(profileDir, 'enhance-prompt-state.json')
  } catch { stateFile = null }

  let saveTimer = null
  function writeStateNow() {
    if (!stateFile) return
    try {
      const payload = {
        version: STATE_VERSION,
        savedAt: Date.now(),
        todoState: [...todoState.entries()],
        taskPlanPrefs: [...taskPlanPrefs.entries()],
        subagentLinks: [...subagentLinks.entries()],
      }
      const tmp = stateFile + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(payload))
      fs.renameSync(tmp, stateFile)
    } catch (err) {
      console.warn('[enhance-prompt] state save failed:', err?.message)
    }
  }
  function saveState() {
    if (!stateFile) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(writeStateNow, 500)
  }
  function loadState() {
    if (!stateFile) return
    try {
      const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      if (!data || data.version !== STATE_VERSION) return
      const cutoff = Date.now() - RETENTION_MS // keep 7 days
      for (const [sid, st] of (data.todoState || [])) {
        if (st && typeof st === 'object' && (st.updatedAt || 0) >= cutoff) todoState.set(sid, st)
      }
      for (const [sid, v] of (data.taskPlanPrefs || [])) {
        taskPlanPrefs.set(sid, v === true)
      }
      for (const [child, link] of (data.subagentLinks || [])) {
        if (link && typeof link === 'object' && link.parentSid && (link.createdAt || 0) >= cutoff) {
          subagentLinks.set(child, link)
        }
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
    roots.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    let excess = roots.length - MAX_SESSIONS
    for (const [sid] of roots) {
      if (excess-- <= 0) break
      const doomed = [sid, ...descendantsOf(sid)]
      for (const d of doomed) {
        todoState.delete(d)
        subagentLinks.delete(d)
      }
      linksVersion++
    }
  }

  // detailLevel: 'quick' (fast, no context) or 'deep' (full context grounding)
  const detailLevel = config.detailLevel || 'deep'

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
  // NOTE: `tool/call` is NOT used to mirror todo_write: it is logged BEFORE the
  // tool validates its input, so a rejected list would show up as if committed.
  let disposeEventListener = () => {}
  let disposeErrorListener = () => {}
  let disposeSubagentListener = () => {}
  let disposeContext = () => {}

  function foldTodosInto(sid, rawTodos) {
    if (!sid || !Array.isArray(rawTodos)) return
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
      updatedAt: Date.now(),
    })
    pruneTodoState()
    saveState()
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

  /**
   * Auto Task Plan: when the client toggle is ON for a session, every direct
   * user message triggers a background task-plan generation (fire-and-forget).
   * Cooldown of 5s per session avoids duplicate runs on quick resends.
   */
  function scheduleAutoPlan(sid, text) {
    try {
      const nowTs = Date.now()
      const last = autoPlanCooldown.get(sid) || 0
      if (nowTs - last < 5000) return
      autoPlanCooldown.set(sid, nowTs)

      const agent = agents.get(sid)
      if (!agent) return

      ;(async () => {
        try {
          const result = await enhanceText(text, agent, undefined, detailLevel, true, true)
          if (!result.tasks.length) return
          storePlan(sid, result.tasks, detailLevel, { instructed: false, keepRev: true })
        } catch {
          // Auto-generation must never surface errors to the user.
        }
      })()
    } catch { /* ignore */ }
  }

  /** Merge a generated plan into the session's state (never replaces). */
  function storePlan(sid, newTasks, mode, opts) {
    const prev = todoState.get(sid)
    const mergedTasks = mergeTaskLists(prev?.tasks, newTasks)
    const liveList = Array.isArray(prev?.todos) && prev.todos.length > 0 ? prev.todos : null
    const mergedTodos = liveList ? mergeLiveTodos(liveList, newTasks, mergedTasks) : null
    const rev = Date.now()
    todoState.set(sid, {
      ...(prev || {}),
      planId: prev?.planId || rev,
      rev: opts?.keepRev ? (prev?.rev || rev) : rev,
      mode,
      tasks: mergedTasks,
      todos: mergedTodos,
      source: mergedTodos ? 'live' : 'plan',
      // A manual enhance embeds the instructions in the prompt itself.
      instructed: opts?.instructed === true ? true : (prev?.instructed === true && !!prev?.todos),
      updatedAt: rev,
    })
    pruneTodoState()
    saveState()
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
          return Array.isArray(e.data?.todos) ? e.data.todos : null
        }
      }
      return undefined // scanned the whole log: no todo/write
    } catch { return null }
  }

  /** Once per session per process: rebuild the live list from the durable log. */
  function reconcileFromLog(sid) {
    if (!sid || reconciled.has(sid)) return
    reconciled.add(sid)
    try {
      const session = agents.get(sid)?.session
      if (!session) { reconciled.delete(sid); return }
      const logged = lastTodoWriteFromLog(session)
      if (!Array.isArray(logged)) return
      const current = Array.isArray(todoState.get(sid)?.todos) ? todoState.get(sid).todos : null
      const sig = (list) => (list || []).map((t) => (t.status || '') + '|' + String(t.content ?? '').trim()).join('\n')
      if (current && sig(current.filter((t) => !t.auto)) === sig(logged)) return
      foldTodosInto(sid, logged)
    } catch { /* reconciliation is best-effort */ }
  }

  // --- Subagent hierarchy ---
  function childrenIndex() {
    const kids = new Map()
    for (const [child, link] of subagentLinks) {
      const arr = kids.get(link.parentSid)
      if (arr) arr.push([child, link])
      else kids.set(link.parentSid, [[child, link]])
    }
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
      return { sid, depth, view, anchored, i: 0, queue: loose.slice(), looseDepth: depth }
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
    for (const child of descendantsOf(rootSid)) {
      const u = todoState.get(child)?.updatedAt || 0
      if (u > maxUpdated) maxUpdated = u
    }
    return maxUpdated + '.' + linksVersion + '.' + (todoState.get(rootSid)?.rev || 0)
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

        // 0) direct user message -> auto Task Plan when the toggle is ON for this session
        if (event.type === 'user/message') {
          if (taskPlanPrefs.get(sid) === true && isDirectUserMessage(event.data)) {
            const text = extractUserText(event)
            if (text && text.length >= 8) scheduleAutoPlan(sid, text)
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
      } catch {
        // Never break the session feed because of panel bookkeeping.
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
            if (!st || st.instructed === true || st.source === 'live') return ''
            if (!Array.isArray(st.tasks) || st.tasks.length === 0) return ''
            if (taskPlanPrefs.get(sid) !== true) return ''
            return '## Task Management\n' + taskManagementBody(st.tasks)
          } catch { return '' }
        },
      })
      if (typeof off === 'function') disposeContext = off
    }
  } catch (err) {
    console.warn('[enhance-prompt] task-plan context registration failed:', err?.message)
  }

  /**
   * Core enhancement logic: takes text, calls LLM, returns enhanced text.
   * Includes timeout, input sanitization, and rate limiting.
   */
  async function enhanceText(text, agent, signal, overrideDetailLevel, taskPlanEnabled, skipRateLimit) {
    // --- Input sanitization ---
    let sanitized = (text || '').trim()
    if (!sanitized) {
      throw new Error('No text provided.')
    }
    if (sanitized.length > MAX_PROMPT_LENGTH) {
      sanitized = sanitized.slice(0, MAX_PROMPT_LENGTH) + '\n…[truncated — prompt exceeded ' + MAX_PROMPT_LENGTH + ' chars]'
    }

    // --- Rate limiting (skipped for internal auto-generation) ---
    const now = Date.now()
    if (!skipRateLimit && now - lastRequestTime < RATE_LIMIT_MS) {
      const waitSec = Math.ceil((RATE_LIMIT_MS - (now - lastRequestTime)) / 1000)
      throw new Error(`Rate limited. Wait ${waitSec}s before enhancing again.`)
    }
    if (!skipRateLimit) lastRequestTime = now

    // --- Resolve detail level ---
    const effectiveLevel = overrideDetailLevel || detailLevel
    const effectiveQuick = effectiveLevel === 'quick'
    const effectiveSystemPrompt = config.systemPrompt || (effectiveQuick ? QUICK_SYSTEM_PROMPT : DEEP_SYSTEM_PROMPT)
    const effectiveIncludeContext = effectiveQuick ? false : (config.includeContext !== false)
    const effectiveMaxContext = config.maxContextMessages || (effectiveQuick ? 3 : 10)
    // Task Plan can be disabled per request (client toggle) — classic behavior.
    const effectiveTaskPlan = taskPlanEnabled !== false

    // --- Resolve provider and model ---
    const selection = agent?.model?.current?.()
    const provider = config.provider || selection?.provider
    const model = config.model || selection?.model

    if (!provider || !model) {
      throw new Error('No LLM provider/model configured. Ensure the session has a model selected.')
    }

    // --- Build messages array ---
    const messages = []

    messages.push({
      role: 'system',
      content: [{ type: 'text', text: effectiveSystemPrompt + (effectiveTaskPlan ? taskListSuffix(effectiveQuick) : '') }],
    })

    // Build context from session and workspace (skipped in quick mode)
    const contextInfo = { workspace: false, messages: 0 }
    if (effectiveIncludeContext && agent) {
      const contextParts = []

      const workspaceCtx = buildWorkspaceContext(workingDirectory, agent)
      if (workspaceCtx) {
        contextParts.push(workspaceCtx)
        contextInfo.workspace = true
      }

      const conversation = buildConversationContext(agent, effectiveMaxContext)
      if (conversation.text) {
        contextParts.push(conversation.text)
        contextInfo.messages = conversation.count
      }

      if (contextParts.length > 0) {
        messages.push({
          role: 'system',
          content: [{
            type: 'text',
            text: `=== CONTEXT FOR ENHANCEMENT ===\nUse this context to make the enhanced prompt SPECIFIC to this project and session. Reference actual paths, files, and details from below.\n\n${contextParts.join('\n\n')}\n=== END CONTEXT ===`,
          }],
        })
      }
    }

    messages.push({
      role: 'user',
      content: [{ type: 'text', text: sanitized }],
    })

    // --- Stream the LLM response with timeout ---
    const timeoutController = new AbortController()
    const timeoutId = setTimeout(() => timeoutController.abort(), LLM_TIMEOUT_MS)

    // Combine external signal with timeout signal
    const combinedSignal = signal || timeoutController.signal

    let enhanced = ''
    try {
      for await (const chunk of llm.stream({
        provider,
        model,
        messages,
        signal: combinedSignal,
      })) {
        if (combinedSignal?.aborted) {
          if (timeoutController.signal.aborted && !signal?.aborted) {
            throw new Error(`LLM request timed out after ${LLM_TIMEOUT_MS / 1000}s.`)
          }
          break
        }
        if (chunk.type === 'text-delta' && chunk.text) {
          enhanced += chunk.text
        }
        if (chunk.type === 'finish') {
          if (chunk.failure) {
            throw new Error(chunk.failure.message || chunk.failure.code || 'LLM request failed')
          }
          break
        }
      }
    } finally {
      clearTimeout(timeoutId)
    }

    const raw = enhanced.trim()
    if (!raw) {
      throw new Error('The model returned an empty response.')
    }

    // --- Parse and strip the <task_list> block (graceful fallback) ---
    const parsedResult = effectiveTaskPlan ? parseTaskList(raw) : { text: raw, tasks: [] }
    const cleanText = parsedResult.text
    const tasks = parsedResult.tasks

    // Append the live-tracking instruction only when we actually have tasks.
    const finalText = tasks.length > 0 ? cleanText + taskManagementSection(tasks) : cleanText

    return { text: finalText, tasks, plainText: cleanText, context: contextInfo }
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
        const result = await enhanceText(text, agent, signal)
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
      handler: async (req, res) => {
        try {
          // --- CORS headers ---
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

          // Handle CORS preflight
          if (req.method === 'OPTIONS') {
            res.writeHead(204)
            res.end()
            return
          }

          // --- GET: live Task Plan state for the client panel ---
          if (req.method === 'GET') {
            const url = new URL(req.url || '/', 'http://localhost')
            const sid = url.searchParams.get('session')
            const since = url.searchParams.get('since')
            // STRICT per-session isolation: never leak another session's plan.
            if (sid) reconcileFromLog(sid)
            const state = sid ? todoState.get(sid) : undefined
            const hasTree = !!sid && (!!state || descendantsOf(sid).some((c) => todoState.has(c)))
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            if (!hasTree) {
              res.end(JSON.stringify({ planId: null, tasks: [], todos: null, rows: [] }))
              return
            }
            const stamp = treeStamp(sid)
            if (since && since === stamp) {
              res.end(JSON.stringify({ planId: state?.planId || 'tree', stamp, unchanged: true }))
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
              stamp,
              rows: composeRows(sid),
            }))
            return
          }

          // --- DELETE: clear this session's Task Plan (cancel development) ---
          if (req.method === 'DELETE') {
            const url = new URL(req.url || '/', 'http://localhost')
            const sid = url.searchParams.get('session')
            const descendants = sid ? descendantsOf(sid) : []
            let cleared = false
            if (sid) {
              cleared = todoState.delete(sid)
              for (const child of descendants) {
                todoState.delete(child)
                subagentLinks.delete(child)
              }
              linksVersion++
              reconciled.delete(sid)
            }
            saveState()
            // Best-effort: stop the agent (agent.cancel) and its subagents.
            if (sid) cancelSessionWork(sid, descendants)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ cleared, descendants: descendants.length }))
            return
          }

          // --- PATCH: client reports the Task Plan toggle preference per session ---
          if (req.method === 'PATCH') {
            let body = ''
            for await (const chunk of req) body += chunk
            try {
              const parsedCfg = JSON.parse(body || '{}')
              if (parsedCfg.sessionId) {
                taskPlanPrefs.set(parsedCfg.sessionId, parsedCfg.taskPlan === true)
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

          // Read request body with size guard
          let body = ''
          let bodySize = 0
          for await (const chunk of req) {
            bodySize += chunk.length
            if (bodySize > MAX_BODY_SIZE) {
              res.writeHead(413, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: `Request body too large (max ${MAX_BODY_SIZE / 1024} KB)` }))
              return
            }
            body += chunk
          }

          let parsed
          try {
            parsed = JSON.parse(body)
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Invalid JSON body' }))
            return
          }

          const text = (parsed.text || '').trim()
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'No text provided' }))
            return
          }

          // Allow per-request detailLevel override from the client
          const requestDetailLevel = parsed.detailLevel || null
          // Task Plan toggle from the client (default: enabled)
          const taskPlanEnabled = parsed.taskPlan !== false

          const sessionId = parsed.sessionId
          let agent = null
          if (sessionId) {
            agent = agents.get(sessionId)
          }
          if (!agent) {
            const agentList = agents.list()
            if (agentList.length > 0) {
              agent = agentList[agentList.length - 1]
            }
          }

          // No active session/agent — cannot resolve model
          if (!agent) {
            res.writeHead(409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'No active session found. Open a session and select a model first.' }))
            return
          }

          const result = await enhanceText(text, agent, undefined, requestDetailLevel, taskPlanEnabled)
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
    disposeCommand()
    disposeRoute()
    disposeEventListener()
    disposeErrorListener()
    disposeSubagentListener()
    disposeContext()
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
  for (const t of incoming || []) {
    const key = normContent(t.content)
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
  const merged = (todos || []).slice()
  const seen = new Set(merged.map((t) => normContent(t.content)))
  const planByKey = new Map((planTasks || []).map((p) => [normContent(p.content), p]))
  let n = merged.length
  for (const t of incoming || []) {
    const key = normContent(t.content)
    if (!key || seen.has(key)) continue
    // Also skip when an existing todo contains / is contained by the new task.
    let dup = false
    for (const s of seen) {
      if (Math.min(s.length, key.length) >= 8 && (s.includes(key) || key.includes(s))) { dup = true; break }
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
  const match = raw.match(/<task_list>([\s\S]*?)<\/task_list>/i)
  if (!match) return { text: raw, tasks: [] }
  const text = (raw.slice(0, match.index) + raw.slice(match.index + match[0].length)).trim()
  let tasks = []
  try {
    const parsed = JSON.parse(match[1].trim())
    if (parsed && Array.isArray(parsed.tasks)) {
      const seenKeys = new Map() // normalized content -> surviving id
      const idMap = new Map()    // original id -> surviving id
      const kept = []
      for (const t of parsed.tasks) {
        if (!t || typeof t.content !== 'string' || !t.content.trim()) continue
        const content = t.content.trim().slice(0, 300)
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
    }
  } catch {
    // Malformed JSON: strip the block anyway (keep the prompt clean), no tasks.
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
  } catch {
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
 * Extract recent user/assistant messages from the agent's session to provide
 * conversation context. Uses the documented Session API: `deriveMessages()`
 * (the model-visible history) with `snapshotEvents()` as fallback. Injected
 * context (non-'user' sources) is skipped.
 * @returns {{ text: string, count: number }}
 */
function buildConversationContext(agent, maxMessages) {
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
    const parts = picked.map((e) => {
      const t = e.text.trim()
      return `[${e.role}]: ${t.length > 800 ? t.slice(0, 800) + '…' : t}`
    })
    return { text: `## Recent Conversation\n${parts.join('\n\n')}`, count: picked.length }
  } catch {
    return { text: '', count: 0 }
  }
}

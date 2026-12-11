/**
 * Enhance Prompt — Host half.
 * Registers the /enhance slash command AND a web route for the client button.
 * v1.2.0: Task Plan — structured task list generation + live todo_write tracking.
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
- content: imperative, max ~12 words, SAME LANGUAGE as the enhanced prompt.
- weight: integer 1-5 estimating relative effort/complexity of the task.
- estimate: integer minutes you expect this task to take for a competent developer (1-480).
- dependsOn: array of task ids that must complete before this one (empty array if none).
- If the user input is a trivial question or small talk (not a work request), output <task_list>{"tasks":[]}</task_list>.
- The block must be valid JSON inside the tags. No comments, no trailing commas.`
}

/**
 * Section appended to the enhanced prompt itself so the executing model keeps
 * the Task Plan alive through DSH's built-in todo_write tool (live tracking).
 */
function taskManagementSection(tasks) {
  const lines = tasks.map((t) => `- [ ] ${t.content}`).join('\n')
  return `

## Task Management
Track this exact task list with the todo_write tool. Every todo_write call REPLACES the whole list, so always send the complete array. Create all tasks at the start, keep at most one task in_progress at a time, mark each one completed as soon as it is done, and never drop a task unless its work is truly finished or cancelled. If the plan needs to change (errors, new discoveries), update the todo list with todo_write instead of abandoning it.
${lines}`
}

export const inject = ['commands', 'llm', 'webServer', 'agents', 'workingDirectory']

// --- Production limits ---
const MAX_PROMPT_LENGTH = 10000       // Max chars for input prompt
const MAX_BODY_SIZE = 100 * 1024      // Max HTTP body size (100 KB)
const LLM_TIMEOUT_MS = 120000         // 2 min timeout for LLM stream
const RATE_LIMIT_MS = 3000            // Min 3s between enhancement requests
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

  // --- Task Plan state: sessionId -> { planId, mode, tasks, todos, source, updatedAt } ---
  // `tasks`  = plan generated at enhance time (weights + dependencies).
  // `todos`  = live status folded from the model's todo_write tool calls.
  const todoState = new Map()

  // Per-session Task Plan auto-generation preference (reported by the client
  // toggle). When true, every user message in that session auto-generates a
  // task plan in the background.
  const taskPlanPrefs = new Map()
  const autoPlanCooldown = new Map() // sessionId -> last auto-gen timestamp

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
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000 // keep 7 days
      for (const [sid, st] of (data.todoState || [])) {
        if (st && typeof st === 'object' && (st.updatedAt || 0) >= cutoff) todoState.set(sid, st)
      }
      for (const [sid, v] of (data.taskPlanPrefs || [])) {
        taskPlanPrefs.set(sid, v === true)
      }
      pruneTodoState()
    } catch { /* first run or unreadable file: start fresh */ }
  }
  loadState()

  function pruneTodoState() {
    if (todoState.size <= 50) return
    const entries = [...todoState.entries()].sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    while (todoState.size > 50 && entries.length) {
      todoState.delete(entries.shift()[0])
    }
  }

  // detailLevel: 'quick' (fast, no context) or 'deep' (full context grounding)
  const detailLevel = config.detailLevel || 'deep'
  const isQuick = detailLevel === 'quick'
  const systemPrompt = config.systemPrompt || (isQuick ? QUICK_SYSTEM_PROMPT : DEEP_SYSTEM_PROMPT)
  const includeContext = isQuick ? false : (config.includeContext !== false)
  const maxContextMessages = config.maxContextMessages || (isQuick ? 3 : 10)

  // --- Live tracking: fold todo state + auto-correction from session logs ---
  // Sources (all fire-and-forget, fully guarded):
  //  - `tool/call` with name todo_write  -> instant status mirror (pre-commit)
  //  - `todo/write` snapshot event       -> authoritative committed list
  //  - `tool/call` with error markers    -> auto-inject a Debug task (max 3)
  //  - `agent/error`                     -> auto-inject a Debug task
  let disposeEventListener = () => {}
  let disposeErrorListener = () => {}

  function foldTodosInto(sid, rawTodos) {
    if (!sid || !Array.isArray(rawTodos)) return
    const todos = rawTodos.slice(0, 60).map((t, i) => ({
      id: 'L' + (i + 1),
      content: String(t?.content ?? '').slice(0, 300),
      status: t?.status === 'completed' ? 'completed'
        : t?.status === 'in_progress' ? 'in_progress'
        : 'pending',
    }))
    const prev = todoState.get(sid)
    todoState.set(sid, {
      planId: prev?.planId || Date.now(),
      rev: prev?.rev || Date.now(),
      mode: prev?.mode || 'deep',
      tasks: prev?.tasks || [],
      todos,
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
    state.todos = state.todos.concat([{
      id: 'D' + (state.todos.length + 1),
      content,
      status: 'pending',
      auto: true,
    }])
    state.updatedAt = Date.now()
    saveState()
  }

  /**
   * Auto Task Plan: when the client toggle is ON for a session, every user
   * message triggers a background task-plan generation (fire-and-forget).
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
          const prev = todoState.get(sid)
          const mergedTasks = mergeTaskLists(prev?.tasks, result.tasks)
          const mergedTodos = prev?.todos ? mergeLiveTodos(prev.todos, result.tasks) : null
          const rev = Date.now()
          todoState.set(sid, {
            planId: prev?.planId || rev,
            rev: prev?.rev || rev,
            mode: detailLevel,
            tasks: mergedTasks,
            todos: mergedTodos,
            source: mergedTodos ? 'live' : 'plan',
            updatedAt: rev,
          })
          pruneTodoState()
          saveState()
        } catch {
          // Auto-generation must never surface errors to the user.
        }
      })()
    } catch { /* ignore */ }
  }

  try {
    const off = ctx.on('session/event', (session, event) => {
      try {
        if (!event) return
        const sid = session?.id
        if (!sid) return

        // 0) user message -> auto Task Plan when the toggle is ON for this session
        if (event.type === 'user/message') {
          if (taskPlanPrefs.get(sid) === true) {
            const text = extractUserText(event)
            if (text && text.length >= 8) scheduleAutoPlan(sid, text)
          }
          return
        }

        // 1) todo_write tool call (instant mirror)
        if (event.type === 'tool/call') {
          const data = event.data || {}
          if (data.name === 'todo_write') {
            let args = data.arguments
            if (typeof args === 'string') {
              try { args = JSON.parse(args) } catch { return }
            }
            if (args && Array.isArray(args.todos)) foldTodosInto(sid, args.todos)
            return
          }
          // 2) failed tool call -> auto-correction branch
          if (toolCallFailed(data)) {
            injectDebugTask(sid, 'fix failing ' + (data.name || 'tool') + ' call')
          }
          return
        }

        // 3) committed todo/write snapshot (authoritative)
        if (event.type === 'todo/write') {
          const raw = event.data?.todos ?? event.todos
          foldTodosInto(sid, raw)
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
        const sid = payload?.agent?.session?.id
        if (!sid) return
        injectDebugTask(sid, 'investigate agent error (turn ' + (payload?.turn ?? '?') + ')')
      } catch { /* ignore */ }
    })
    if (typeof offErr === 'function') disposeErrorListener = offErr
  } catch (err) {
    console.warn('[enhance-prompt] agent/error listener failed:', err?.message)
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
    if (effectiveIncludeContext && agent) {
      const contextParts = []

      const workspaceCtx = buildWorkspaceContext(workingDirectory, agent)
      if (workspaceCtx) {
        contextParts.push(workspaceCtx)
      }

      const conversationCtx = buildConversationContext(agent, effectiveMaxContext)
      if (conversationCtx) {
        contextParts.push(conversationCtx)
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

    return { text: finalText, tasks, plainText: cleanText }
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
            // STRICT per-session isolation: never leak another session's plan.
            const state = sid ? todoState.get(sid) : undefined
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify(state
              ? {
                  planId: state.planId,
                  rev: state.rev,
                  mode: state.mode,
                  tasks: state.tasks || [],
                  todos: state.todos || null,
                  source: state.source || 'plan',
                  updatedAt: state.updatedAt,
                }
              : { planId: null, tasks: [], todos: null }))
            return
          }

          // --- DELETE: clear this session's Task Plan (cancel development) ---
          if (req.method === 'DELETE') {
            const url = new URL(req.url || '/', 'http://localhost')
            const sid = url.searchParams.get('session')
            const cleared = sid ? todoState.delete(sid) : false
            saveState()
            // Best-effort: stop the agent's running work for this session.
            try {
              const agent = sid ? agents.get(sid) : null
              const stopFn = agent?.stop || agent?.interrupt
              if (typeof stopFn === 'function') {
                stopFn.call(agent, 'Task Plan cancelled by user')
              }
            } catch { /* ignore — stopping is best-effort */ }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ cleared }))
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
          const rev = Date.now()
          if (taskPlanEnabled && sid && result.tasks.length > 0) {
            const prev = todoState.get(sid)
            const mergedTasks = mergeTaskLists(prev?.tasks, result.tasks)
            const mergedTodos = prev?.todos
              ? mergeLiveTodos(prev.todos, result.tasks)
              : null
            todoState.set(sid, {
              planId: prev?.planId || rev,
              rev,
              mode: effectiveMode,
              tasks: mergedTasks,
              todos: mergedTodos,
              source: mergedTodos ? 'live' : 'plan',
              updatedAt: rev,
            })
            pruneTodoState()
            saveState()
          }

          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
          }
          res.end(JSON.stringify({
            enhanced: result.text,
            tasks: result.tasks,
            mode: effectiveMode,
            taskPlan: taskPlanEnabled,
            rev: taskPlanEnabled && sid && result.tasks.length > 0 ? rev : null,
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
    if (saveTimer) clearTimeout(saveTimer)
    writeStateNow() // final flush before unload
    todoState.clear()
  }
}

/** Whether a `tool/call` event data records a failure (shapes hosts use). */
function toolCallFailed(d) {
  if (!d || typeof d !== 'object') return false
  if (d.isError === true) return true
  if (d.error !== undefined && d.error !== null && d.error !== false) return true
  if (d.status === 'error') return true
  const result = d.result
  if (result && typeof result === 'object' && result.error !== undefined && result.error !== null && result.error !== false) return true
  return false
}

/** Normalize task content for dedup/matching. */
function normContent(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u00c0-\uffff]+/g, ' ').trim()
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
 */
function mergeTaskLists(existing, incoming) {
  const merged = Array.isArray(existing) ? existing.slice() : []
  const seen = new Set(merged.map((t) => normContent(t.content)))
  let extra = merged.length
  for (const t of incoming || []) {
    const key = normContent(t.content)
    if (!key || seen.has(key)) continue
    seen.add(key)
    extra++
    merged.push({ ...t, id: t.id && !merged.some((m) => m.id === t.id) ? t.id : 'T' + extra })
  }
  return merged.slice(-40)
}

/**
 * Append new plan tasks (not already present) as pending items to the live
 * todo list, so an in-flight plan accumulates instead of being replaced.
 * The model's next todo_write remains authoritative and may prune them.
 */
function mergeLiveTodos(todos, incoming) {
  const merged = (todos || []).slice()
  const seen = new Set(merged.map((t) => normContent(t.content)))
  let n = merged.length
  for (const t of incoming || []) {
    const key = normContent(t.content)
    if (!key || seen.has(key)) continue
    // Also skip when an existing todo contains / is contained by the new task.
    let dup = false
    for (const s of seen) {
      if (s.includes(key) || key.includes(s)) { dup = true; break }
    }
    if (dup) continue
    seen.add(key)
    n++
    merged.push({ id: 'P' + n, content: t.content, status: 'pending' })
  }
  return merged.slice(-60)
}

/**
 * Parse and strip the <task_list> block from the raw LLM output.
 * Graceful fallback: no tags or malformed JSON -> enhanced text only, no tasks.
 * @returns {{ text: string, tasks: Array<{id: string, content: string, weight: number, dependsOn: string[], status: string}> }}
 */
function parseTaskList(raw) {
  const match = raw.match(/<task_list>([\s\S]*?)<\/task_list>/i)
  if (!match) return { text: raw, tasks: [] }
  const text = (raw.slice(0, match.index) + raw.slice(match.index + match[0].length)).trim()
  let tasks = []
  try {
    const parsed = JSON.parse(match[1].trim())
    if (parsed && Array.isArray(parsed.tasks)) {
      tasks = parsed.tasks
        .filter((t) => t && typeof t.content === 'string' && t.content.trim())
        .slice(0, 30)
        .map((t, i) => ({
          id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : 'T' + (i + 1),
          content: t.content.trim().slice(0, 300),
          weight: Number.isFinite(t.weight) ? Math.min(5, Math.max(1, Math.round(t.weight))) : 1,
          estimate: Number.isFinite(t.estimate) ? Math.min(480, Math.max(1, Math.round(t.estimate))) : null,
          dependsOn: Array.isArray(t.dependsOn)
            ? t.dependsOn.filter((d) => typeof d === 'string').slice(0, 5)
            : [],
          status: 'pending',
        }))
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

    // Session metadata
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

/**
 * Extract recent user/assistant messages from the agent's session
 * to provide conversation context for the enhancement.
 */
function buildConversationContext(agent, maxMessages) {
  try {
    const session = agent?.session
    if (!session) return ''

    // Try multiple ways to access session events
    let events = null
    if (session.events && Array.isArray(session.events)) {
      events = session.events
    } else if (session.log && Array.isArray(session.log)) {
      events = session.log
    } else if (typeof session.readEvents === 'function') {
      events = session.readEvents()
    }

    if (!events || !events.length) return ''

    const parts = []
    let count = 0

    // Iterate from the end (most recent) backwards
    for (let i = events.length - 1; i >= 0 && count < maxMessages; i--) {
      const event = events[i]
      if (!event) continue

      // Handle different event structures
      const type = event.type || event.event?.type || ''
      const data = event.data || event.event?.data || event

      if (type === 'user/message' || type === 'assistant/message') {
        const content = data?.content
        if (!content) continue

        let text = ''
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && block.type === 'text' && block.text) {
              text += block.text
            }
          }
        } else if (typeof content === 'string') {
          text = content
        }

        if (text.trim()) {
          const role = type === 'user/message' ? 'User' : 'Assistant'
          const truncated = text.length > 800 ? text.slice(0, 800) + '…' : text
          parts.unshift(`[${role}]: ${truncated}`)
          count++
        }
      }
    }

    if (parts.length === 0) return ''
    return `## Recent Conversation\n${parts.join('\n\n')}`
  } catch {
    return ''
  }
}

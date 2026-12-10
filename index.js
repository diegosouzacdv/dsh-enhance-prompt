/**
 * Enhance Prompt — Host half.
 * Registers the /enhance slash command AND a web route for the client button.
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

  // detailLevel: 'quick' (fast, no context) or 'deep' (full context grounding)
  const detailLevel = config.detailLevel || 'deep'
  const isQuick = detailLevel === 'quick'
  const systemPrompt = config.systemPrompt || (isQuick ? QUICK_SYSTEM_PROMPT : DEEP_SYSTEM_PROMPT)
  const includeContext = isQuick ? false : (config.includeContext !== false)
  const maxContextMessages = config.maxContextMessages || (isQuick ? 3 : 10)

  /**
   * Core enhancement logic: takes text, calls LLM, returns enhanced text.
   * Includes timeout, input sanitization, and rate limiting.
   */
  async function enhanceText(text, agent, signal, overrideDetailLevel) {
    // --- Input sanitization ---
    let sanitized = (text || '').trim()
    if (!sanitized) {
      throw new Error('No text provided.')
    }
    if (sanitized.length > MAX_PROMPT_LENGTH) {
      sanitized = sanitized.slice(0, MAX_PROMPT_LENGTH) + '\n…[truncated — prompt exceeded ' + MAX_PROMPT_LENGTH + ' chars]'
    }

    // --- Rate limiting ---
    const now = Date.now()
    if (now - lastRequestTime < RATE_LIMIT_MS) {
      const waitSec = Math.ceil((RATE_LIMIT_MS - (now - lastRequestTime)) / 1000)
      throw new Error(`Rate limited. Wait ${waitSec}s before enhancing again.`)
    }
    lastRequestTime = now

    // --- Resolve detail level ---
    const effectiveLevel = overrideDetailLevel || detailLevel
    const effectiveQuick = effectiveLevel === 'quick'
    const effectiveSystemPrompt = config.systemPrompt || (effectiveQuick ? QUICK_SYSTEM_PROMPT : DEEP_SYSTEM_PROMPT)
    const effectiveIncludeContext = effectiveQuick ? false : (config.includeContext !== false)
    const effectiveMaxContext = config.maxContextMessages || (effectiveQuick ? 3 : 10)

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
      content: [{ type: 'text', text: effectiveSystemPrompt }],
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

    const result = enhanced.trim()
    if (!result) {
      throw new Error('The model returned an empty response.')
    }
    return result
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
        return { kind: 'success', text: result }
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
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

          // Handle CORS preflight
          if (req.method === 'OPTIONS') {
            res.writeHead(204)
            res.end()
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

          const result = await enhanceText(text, agent, undefined, requestDetailLevel)
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
          }
          res.end(JSON.stringify({ enhanced: result }))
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
  }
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

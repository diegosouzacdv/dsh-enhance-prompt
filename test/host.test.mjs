// Host-side tests against a fake Cordis context. Run: node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enhance-prompt-test-'))
process.env.DSH_PROFILE_DIR = tmp
// Monotonic fake clock: lets tests step over the global 3 s enhance rate limit.
let fakeNow = Date.now()
Date.now = () => (fakeNow += 1)
const { apply } = await import('../index.js')

/** Build a fake ctx; returns helpers to drive events and HTTP calls. */
function harness({ planText, sessions = {} } = {}) {
  const listeners = {}
  const cancelled = []
  const interrupted = []
  const llmCalls = []
  let contextProvider = null
  const agentsById = new Map()
  const addAgent = (id, extra = {}) => {
    const agent = {
      id,
      session: { id, header: { cwd: '/proj' }, ...(sessions[id] || {}) },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      cancel: (cause) => cancelled.push([id, cause]),
      ...extra,
    }
    agentsById.set(id, agent)
    return agent
  }
  let handler = null
  const ctx = {
    llm: {
      stream(opts) {
        llmCalls.push(opts)
        const text = planText || 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Create the schema","weight":3,"estimate":10,"dependsOn":[]},{"id":"T2","content":"Write the routes","weight":2,"estimate":20,"dependsOn":["T1"]}]}</task_list>'
        return (async function* () {
          yield { type: 'text-delta', text }
          yield { type: 'finish' }
        })()
      },
    },
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    commands: { register: () => () => {} },
    webServer: { register: (r) => { handler = r.handler; return () => {} } },
    workingDirectory: { get: () => '/proj' },
    subagents: { interrupt: (id, auth) => interrupted.push([id, auth]), namesOf: (a) => ({ self: 'name-' + a.id }) },
    systemPrompt: { context: (c) => { contextProvider = c; return () => {} } },
    on(name, fn) { (listeners[name] ||= []).push(fn); return () => {} },
  }
  const dispose = apply(ctx, {})
  const emit = (name, ...args) => { for (const fn of listeners[name] || []) fn(...args) }
  const sessionEvent = (sid, type, data) => emit('session/event', { id: sid }, { type, data })

  async function http(method, url, body) {
    if (method === 'POST') fakeNow += 4000
    const res = { status: 0, headers: {}, body: '' }
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method, url,
      headers: { 'content-type': 'application/json', 'content-length': String(chunks[0]?.length || 0) },
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    }
    const out = {
      setHeader() {}, headersSent: false,
      writeHead(s) { res.status = s; this.headersSent = true },
      end(b) { res.body = b || '' },
    }
    await handler(req, out)
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
  }
  const get = (sid, extra = '') => http('GET', `/plugin/enhance-prompt?session=${sid}${extra}`)
  return { ctx, dispose, emit, sessionEvent, http, get, addAgent, cancelled, interrupted, llmCalls, getContext: () => contextProvider }
}

const todoWrite = (h, sid, todos) => h.sessionEvent(sid, 'todo/write', { todos })
const T = (content, status = 'pending') => ({ content, status })

test('tool/call todo_write does NOT mirror (only committed todo/write counts)', async () => {
  const h = harness()
  h.sessionEvent('s1', 'tool/call', { callId: 'c1', name: 'todo_write', arguments: JSON.stringify({ todos: [T('Bogus')] }) })
  assert.equal((await h.get('s1')).json.planId, null)
  todoWrite(h, 's1', [T('Real task', 'in_progress')])
  const rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => r.content), ['Real task'])
})

test('cleared list ([]) yields no rows and drops the plan', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal((await h.get('s1')).json.rows.length, 2) // plan only
  todoWrite(h, 's1', [T('Create the schema', 'in_progress'), T('Write the routes')])
  assert.equal((await h.get('s1')).json.rows.length, 2)
  todoWrite(h, 's1', [])
  const g = (await h.get('s1')).json
  assert.equal(g.rows.length, 0)
  assert.deepEqual(g.tasks, [])
  assert.deepEqual(g.todos, [])
})

test('plan metadata sticks to todos, including reworded ones', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  todoWrite(h, 's1', [T('Create the schema', 'in_progress'), T('Write the routes')])
  let rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => [r.id, r.weight, r.dependsOn.join()]), [['T1', 3, ''], ['T2', 2, 'T1']])
  // model rewords task 2 (fuzzy match) and later reorders: link must survive
  todoWrite(h, 's1', [T('Create the schema', 'completed'), T('Write all the routes', 'in_progress')])
  rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => [r.id, r.weight]), [['T1', 3], ['T2', 2]])
  todoWrite(h, 's1', [T('Write all the routes', 'in_progress'), T('Create the schema', 'completed')])
  rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => [r.id, r.weight]), [['T2', 2], ['T1', 3]])
})

test('failures come from tool/result; aborts and todo_write are ignored', async () => {
  const h = harness()
  todoWrite(h, 's1', [T('Work', 'in_progress')])
  h.sessionEvent('s1', 'tool/call', { callId: 'c1', name: 'edit_file', arguments: '{}' })
  h.sessionEvent('s1', 'tool/result', { message: { toolCallId: 'c1', isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } })
  h.sessionEvent('s1', 'tool/call', { callId: 'c2', name: 'bash', arguments: '{}' })
  h.sessionEvent('s1', 'tool/result', { message: { toolCallId: 'c2', isError: true }, error: { name: 'AbortError', code: 'TOOL_ABORTED' } })
  h.sessionEvent('s1', 'tool/call', { callId: 'c3', name: 'todo_write', arguments: '{}' })
  h.sessionEvent('s1', 'tool/result', { message: { toolCallId: 'c3', isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } })
  const rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => r.content), ['Work', 'Debug: fix failing edit_file call'])
  assert.equal(rows[1].auto, true)
  // the auto flag survives the model's next committed list when it keeps the task
  todoWrite(h, 's1', [T('Work', 'completed'), T('Debug: fix failing edit_file call', 'in_progress')])
  assert.equal((await h.get('s1')).json.rows[1].auto, true)
})

test('auto plan ignores injected context; direct prompts plan and reach the model via systemPrompt.context', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  const before = h.llmCalls.length
  h.sessionEvent('s1', 'user/message', { content: [{ type: 'text', text: 'file changed notice here' }], source: { kind: 'file-change' } })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.llmCalls.length, before)
  h.sessionEvent('s1', 'user/message', { content: [{ type: 'text', text: 'please build the whole api' }], source: { kind: 'user' } })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(h.llmCalls.length, before + 1)
  const g = (await h.get('s1')).json
  assert.equal(g.source, 'plan')
  const ctxText = h.getContext().text({ agent: { session: { id: 's1' } } })
  assert.match(ctxText, /Task Management/)
  assert.match(ctxText, /Create the schema/)
  assert.equal(h.getContext().text({ agent: { session: { id: 'other' } } }), '')
  todoWrite(h, 's1', [T('Create the schema', 'in_progress')])
  assert.equal(h.getContext().text({ agent: { session: { id: 's1' } } }), '') // model is tracking now
})

test('manual enhance embeds instructions in the prompt and does not duplicate them as context', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.match(r.json.enhanced, /## Task Management/)
  assert.equal(h.getContext().text({ agent: { session: { id: 's1' } } }), '')
})

test('subagent tasks nest under the parent task, recursively; resume does not re-anchor', async () => {
  const h = harness()
  h.addAgent('root'); h.addAgent('kid'); h.addAgent('grandkid')
  todoWrite(h, 'root', [T('Design', 'completed'), T('Build', 'in_progress'), T('Ship')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  todoWrite(h, 'kid', [T('Kid A', 'in_progress'), T('Kid B')])
  h.emit('subagent/start', { id: 'grandkid', parentSessionId: 'kid', provider: 'spawn' })
  todoWrite(h, 'grandkid', [T('Grand 1', 'in_progress')])
  // moving the parent's active task must not move an already-linked child
  todoWrite(h, 'root', [T('Design', 'completed'), T('Build', 'completed'), T('Ship', 'in_progress')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  const rows = (await h.get('root')).json.rows
  assert.deepEqual(rows.map((r) => [r.content, r.depth]), [
    ['Design', 0], ['Build', 0], ['Kid A', 1], ['Grand 1', 2], ['Kid B', 1], ['Ship', 0],
  ])
  assert.equal(rows[2].agent, 'name-kid')
})

test('deep chains (1500 levels) compose without recursion limits', async () => {
  const h = harness()
  let parent = 'n0'
  todoWrite(h, 'n0', [T('level 0', 'in_progress')])
  for (let i = 1; i <= 1500; i++) {
    h.addAgent('n' + i)
    h.emit('subagent/start', { id: 'n' + i, parentSessionId: parent, provider: 'spawn' })
    todoWrite(h, 'n' + i, [T('level ' + i, 'in_progress')])
    parent = 'n' + i
  }
  const rows = (await h.get('n0')).json.rows
  assert.equal(rows.length, 1501)
  assert.equal(rows[1500].depth, 1500)
})

test('DELETE clears the tree and cancels agent + subagents with documented APIs', async () => {
  const h = harness()
  h.addAgent('root'); h.addAgent('kid')
  todoWrite(h, 'root', [T('Build', 'in_progress')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  todoWrite(h, 'kid', [T('Kid', 'in_progress')])
  const d = await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  assert.equal(d.json.cleared, true)
  assert.equal(d.json.descendants, 1)
  assert.deepEqual(h.interrupted, [['kid', { kind: 'user' }]])
  assert.deepEqual(h.cancelled, [['root', { kind: 'user' }]])
  assert.equal((await h.get('root')).json.planId, null)
  assert.equal((await h.get('kid')).json.planId, null)
})

test('merge remaps dependsOn when ids collide and dedupes within a generation', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'first request goes here', sessionId: 's1' })
  const dupPlan = 'x<task_list>{"tasks":[{"id":"T1","content":"Add auth","weight":2,"dependsOn":[]},{"id":"T2","content":"Add auth","weight":2,"dependsOn":[]},{"id":"T3","content":"Test auth","weight":1,"dependsOn":["T2","T3","T9"]}]}</task_list>'
  const h2 = harness({ planText: dupPlan })
  // same session state as h is not shared; re-create flow on h by swapping the stream
  h.ctx.llm.stream = h2.ctx.llm.stream
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'second request goes here', sessionId: 's1' })
  assert.deepEqual(r.json.tasks.map((t) => [t.id, t.content, t.dependsOn.join()]), [['T1', 'Add auth', ''], ['T3', 'Test auth', 'T1']])
  const g = (await h.get('s1')).json
  assert.deepEqual(g.tasks.map((t) => [t.id, t.dependsOn.join()]), [['T1', ''], ['T2', 'T1'], ['T3', ''], ['T4', 'T3']])
})

test('GET since=<stamp> short-circuits; changes bump the stamp', async () => {
  const h = harness()
  todoWrite(h, 's1', [T('A', 'in_progress')])
  const first = (await h.get('s1')).json
  const same = (await h.get('s1', '&since=' + encodeURIComponent(first.stamp))).json
  assert.equal(same.unchanged, true)
  await new Promise((r) => setTimeout(r, 5))
  todoWrite(h, 's1', [T('A', 'completed')])
  const next = (await h.get('s1', '&since=' + encodeURIComponent(first.stamp))).json
  assert.equal(next.unchanged, undefined)
  assert.equal(next.rows[0].status, 'completed')
})

test('first GET reconciles with the durable session log', async () => {
  const events = [
    { type: 'user/message', data: {} },
    { type: 'todo/write', data: { todos: [T('Old', 'completed')] } },
    { type: 'todo/write', data: { todos: [T('From log', 'in_progress')] } },
  ]
  const h = harness({ sessions: { s1: { snapshotEvents: () => events } } })
  h.addAgent('s1')
  const rows = (await h.get('s1')).json.rows
  assert.deepEqual(rows.map((r) => r.content), ['From log'])
})

test('Deep context uses deriveMessages() and skips injected (non-user) sources', async () => {
  const msgs = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'FIRST QUESTION' }] },
    { role: 'user', source: { kind: 'todo-reminder' }, content: [{ type: 'text', text: 'REMINDER NOISE' }] },
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FIRST ANSWER' }] },
  ]
  const h = harness({ sessions: { s1: { deriveMessages: () => msgs } } })
  h.addAgent('s1')
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'continue please now', sessionId: 's1', detailLevel: 'deep' })
  assert.equal(r.json.context.messages, 2)
  const sent = JSON.stringify(h.llmCalls.at(-1).messages)
  assert.match(sent, /FIRST QUESTION/)
  assert.match(sent, /FIRST ANSWER/)
  assert.doesNotMatch(sent, /REMINDER NOISE/)
})

test('persistence round-trips plans and subagent links', async () => {
  const h = harness()
  h.addAgent('root'); h.addAgent('kid')
  todoWrite(h, 'root', [T('Build', 'in_progress')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  todoWrite(h, 'kid', [T('Kid', 'in_progress')])
  h.dispose() // final flush
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'enhance-prompt-state.json'), 'utf8'))
  assert.equal(saved.subagentLinks.length, 1)
  const h2 = harness()
  const rows = (await h2.get('root')).json.rows
  assert.deepEqual(rows.map((r) => [r.content, r.depth]), [['Build', 0], ['Kid', 1]])
})

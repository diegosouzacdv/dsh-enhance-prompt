// Host-side tests against a fake Cordis context. Run: node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enhance-prompt-test-'))
process.env.DSH_PROFILE_DIR = tmp
// Monotonic fake clock: lets tests step over the global 3 s enhance rate limit.
let fakeNow = Date.now()
Date.now = () => (fakeNow += 1)
const { apply } = await import('../index.js')

const PLAN = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Create the schema","weight":3,"estimate":10,"dependsOn":[]},{"id":"T2","content":"Write the routes","weight":2,"estimate":20,"dependsOn":["T1"]}]}</task_list>'
const LONG = 'please build the whole api with authentication, validation and tests included'

/**
 * Build a fake ctx; returns helpers to drive events and HTTP calls.
 * `tools: false` models a host without `ctx.tools` (the todo_write shim stays off).
 */
function harness({ planText, sessions = {}, config = {}, stream, prepareCall, profile, tools = true } = {}) {
  // Every harness gets its own profile dir (no state leaks between tests) unless one is passed.
  const profileDir = profile || fs.mkdtempSync(path.join(os.tmpdir(), 'ep-profile-'))
  process.env.DSH_PROFILE_DIR = profileDir
  const listeners = {}
  const cancelled = []
  const interrupted = []
  const llmCalls = []
  const prepared = []
  // v1.8.0: tool registry, agent inbox and session appends seen by the plugin.
  const includedRegistries = [] // registries the plugin includes in ctx.tools
  const presetTools = new Map() // agent -> Map(tool name -> definition) its preset registers on the agent's own scope
  const injected = [] // [sessionId, message] delivered through agent.inject
  const appends = new Map() // sessionId -> events appended on the agent's session
  let contextProvider = null
  let commandHandler = null
  const agentsById = new Map()
  const addAgent = (id, extra = {}) => {
    const agent = {
      id,
      session: {
         id,
         header: { cwd: '/proj' },
         append: (type, data) => { (appends.get(id) || appends.set(id, []).get(id)).push({ type, data }) },
         ...(sessions[id] || {}),
       },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      cancel: (cause) => cancelled.push([id, cause]),
      inject: (message) => injected.push([id, message]),
      ...extra,
    }
    agentsById.set(id, agent)
    return agent
  }
  let route = null
  let handler = null
  const defaultStream = (opts) => {
    const text = planText || PLAN
    return (async function* () {
      yield { type: 'text-delta', text }
      yield { type: 'finish' }
    })()
  }
  // `ctx.inject(deps, cb)` like cordis: run cb now when every dep is present, else when they arrive.
  const toolsSvc = {
    include: (registry) => {
      includedRegistries.push(registry)
      return () => { const i = includedRegistries.indexOf(registry); if (i >= 0) includedRegistries.splice(i, 1) }
    },
    // Like DSH: a preset's own registration for the agent shadows an inherited one.
    get: (name, scope) => {
      const own = presetTools.get(scope)?.get(name)
      if (own) return own
      for (const registry of includedRegistries) { const definition = registry.get(name, scope); if (definition) return definition }
      return undefined
    },
  }
  const pendingInjects = []
  const ctx = {
    llm: {
      stream(opts) { llmCalls.push(opts); return (stream || defaultStream)(opts) },
      ...(prepareCall ? { prepareCall: async (cfg, signal, configure) => prepareCall(cfg, signal, configure, prepared, llmCalls, stream || defaultStream) } : {}),
    },
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    commands: { register: (d) => { commandHandler = d.handler; return () => {} } },
    webServer: { register: (r) => { route = r; handler = r.handler; return () => {} } },
    workingDirectory: { get: () => '/proj' },
    subagents: { interrupt: (id, auth) => interrupted.push([id, auth]), namesOf: (a) => ({ self: 'name-' + a.id }) },
    systemPrompt: { context: (c) => { contextProvider = c; return () => {} } },
    ...(tools ? { tools: toolsSvc } : {}),
    on(name, fn) {
      (listeners[name] ||= []).push(fn)
      return () => { const i = listeners[name].indexOf(fn); if (i >= 0) listeners[name].splice(i, 1) }
    },
    inject(deps, cb) {
      const missing = deps.filter((d) => !(d in ctx))
      if (!missing.length) { cb(ctx); return () => {} }
      const rec = { deps, cb }
      pendingInjects.push(rec)
      return () => { const i = pendingInjects.indexOf(rec); if (i >= 0) pendingInjects.splice(i, 1) }
    },
  }
  const provide = (name, value) => {
    ctx[name] = value === undefined && name === 'tools' ? toolsSvc : value
    for (const rec of [...pendingInjects]) {
      if (!rec.deps.every((d) => d in ctx)) continue
      pendingInjects.splice(pendingInjects.indexOf(rec), 1)
      rec.cb(ctx)
    }
  }
  const dispose = apply(ctx, config)
  const emit = (name, ...args) => { for (const fn of listeners[name] || []) fn(...args) }
  const sessionEvent = (sid, type, data) => emit('session/event', { id: sid }, { type, data })
  const listenerCount = (name) => (listeners[name] || []).length

  async function http(method, url, body, { peer = { principal: { kind: 'owner' } }, advance = true, onRes } = {}) {
    if (method === 'POST' && advance) fakeNow += 4000
    const res = { status: 0, headers: {}, body: '' }
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method, url,
      headers: { 'content-type': 'application/json', 'content-length': String(chunks[0]?.length || 0) },
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    }
    const closeListeners = []
    const out = {
      writableEnded: false, headersSent: false,
      setHeader(k, v) { res.headers[k] = v },
      writeHead(s) { res.status = s; this.headersSent = true },
      end(b) { res.body = b || ''; this.writableEnded = true },
      on(ev, fn) { if (ev === 'close') closeListeners.push(fn) },
      off() {},
    }
    if (onRes) onRes(out, () => closeListeners.forEach((fn) => fn()))
    await handler(req, out, peer)
    return { status: res.status, headers: res.headers, json: res.body ? JSON.parse(res.body) : null }
  }
  const get = (sid, extra = '') => http('GET', `/plugin/enhance-prompt?session=${sid}${extra}`)
  return {
    profileDir, ctx, dispose, emit, sessionEvent, http, get, addAgent, cancelled, interrupted, llmCalls, prepared,
    includedRegistries, presetTools, injected, appends, listenerCount,
    getContext: () => contextProvider,
    runCommand: (input, signal) => commandHandler({ agent: agentsById.get('s1'), rawInput: input }, signal),
    hasCommand: () => commandHandler !== null,
    hasRoute: () => handler !== null,
    route: () => route,
    provide,
  }
}

const todoWrite = (h, sid, todos) => h.sessionEvent(sid, 'todo/write', { todos })
const T = (content, status = 'pending') => ({ content, status })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const userMsg = (h, sid, text, kind = 'user') => h.sessionEvent(sid, 'user/message', { content: [{ type: 'text', text }], source: { kind } })

test('tool/call todo_write does NOT mirror (only committed todo/write counts)', async () => {
  const h = harness()
  h.sessionEvent('s1', 'tool/call', { callId: 'c1', name: 'todo_write', arguments: JSON.stringify({ todos: [T('Bogus')] }) })
  assert.equal((await h.get('s1')).json.planId, null)
  // BR-156: every GET answer carries the served UI strings (locale dicts from locale/*.json)
  const ui = (await h.get('s1')).json.ui
  assert.equal(ui.en['spark.tooltip'], 'Enhance prompt (Deep: full context grounding)')
  assert.equal(ui.pt['spark.tooltip'], 'Aprimorar prompt (Deep: contexto completo)')
  assert.equal(ui.en['panel.title'], 'Task Plan')
  assert.equal(ui.pt['panel.title'], 'Plano de Tarefas')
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
  todoWrite(h, 's1', [T('Work', 'completed'), T('Debug: fix failing edit_file call', 'in_progress')])
  assert.equal((await h.get('s1')).json.rows[1].auto, true)
})

test('auto plan: direct long prompt plans with a PLAN-ONLY call; injected context never does', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  const before = h.llmCalls.length
  userMsg(h, 's1', 'file changed notice here that is long enough to pass the length filter', 'file-change')
  await sleep(30)
  assert.equal(h.llmCalls.length, before)
  userMsg(h, 's1', LONG)
  await sleep(50)
  assert.equal(h.llmCalls.length, before + 1)
  const call = h.llmCalls.at(-1)
  assert.match(call.system, /task planner/)
  assert.doesNotMatch(call.system, /expert prompt engineer/)
  assert.match(call.system, /nothing else \(no enhanced prompt/)
  assert.equal(call.messages.length, 1)
  assert.equal(call.messages[0].role, 'user')
  assert.doesNotMatch(call.system, /CONTEXT FOR ENHANCEMENT/) // Quick by default: no context
  const g = (await h.get('s1')).json
  assert.equal(g.source, 'plan')
  const ctxText = h.getContext().text({ agent: { session: { id: 's1' } } })
  assert.match(ctxText, /Task Management/)
  assert.match(ctxText, /Create the schema/)
  assert.match(ctxText, /whenever a task changes status. Before your final answer of every turn/)
  assert.match(ctxText, /never leave finished work in_progress/)
  assert.equal(h.getContext().text({ agent: { session: { id: 'other' } } }), '')
  todoWrite(h, 's1', [T('Create the schema', 'in_progress')])
  assert.equal(h.getContext().text({ agent: { session: { id: 's1' } } }), '')
})

test('smart filter skips short, confirmations, commands, active plans and stacked plans', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  const n0 = h.llmCalls.length
  const send = async (t) => { fakeNow += 6000; userMsg(h, 's1', t); await sleep(25) }
  await send('sim, pode fazer')                                  // short
  await send('ok, pode continuar com o que estava fazendo')       // confirmation (<= 8 words)
  await send('/enhance something that looks like a long slash command line')    // command
  assert.equal(h.llmCalls.length, n0)
  todoWrite(h, 's1', [T('Working', 'in_progress')])
  await send(LONG)                                               // plan active
  assert.equal(h.llmCalls.length, n0)
  todoWrite(h, 's1', [T('Working', 'completed')])
  await send(LONG)                                               // all done -> allowed
  assert.equal(h.llmCalls.length, n0 + 1)
  await send(LONG + ' again')                                    // plan now pending -> skipped
  assert.equal(h.llmCalls.length, n0 + 1)
})

test("autoPlan 'always' ignores the smart filter; 'off' disables; hourly cap applies", async () => {
  const always = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  always.addAgent('s1')
  await always.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(always, 's1', 'ok pode seguir'); await sleep(40)
  assert.equal(always.llmCalls.length, 1)

  const off = harness({ config: { autoPlan: 'off' } })
  off.addAgent('s1')
  await off.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(off, 's1', LONG); await sleep(40)
  assert.equal(off.llmCalls.length, 0)

  const capped = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 2 } })
  capped.addAgent('s1')
  await capped.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  for (let i = 0; i < 4; i++) { fakeNow += 6000; userMsg(capped, 's1', LONG + i); await sleep(40) }
  assert.equal(capped.llmCalls.length, 2)
})

test('BR-85: a 3-char direct message triggers the auto plan (no fixed 8-char floor in the listener)', async () => {
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(h, 's1', 'sim'); await sleep(40)
  assert.equal(h.llmCalls.length, 1)
})

test('auto plan runs one call at a time per session', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 }, stream: () => (async function* () { await gate; yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })() })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(h, 's1', LONG); await sleep(20)
  fakeNow += 6000; userMsg(h, 's1', LONG + ' second'); await sleep(20)
  assert.equal(h.llmCalls.length, 1)
  release(); await sleep(30)
})

test('cost controls: lowest reasoning effort + output cap through prepareCall; fallback to stream', async () => {
  const info = { defaultMaxTokens: 128000, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } }
  const h = harness({
    prepareCall: (cfg, signal, configure, prepared, llmCalls, defaultStream) => {
      const config = { ...cfg, ...configure({}, info) }
      prepared.push(config)
      return { config, stream: (opts) => { llmCalls.push(opts); return defaultStream(opts) } }
    },
  })
  h.addAgent('s1')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(h.prepared[0].reasoningEffort, 'low')
  assert.equal(h.prepared[0].maxTokens, 4096)
  assert.equal(h.llmCalls.at(-1).reasoningEffort, 'low')

  // model without reasoning: no effort is requested; cap never exceeds the model default
  const h2 = harness({
    config: { maxOutputTokens: 999999 },
    prepareCall: (cfg, signal, configure, prepared, llmCalls, defaultStream) => {
      const config = { ...cfg, ...configure({}, { defaultMaxTokens: 8192 }) }
      prepared.push(config)
      return { config, stream: (o) => { llmCalls.push(o); return defaultStream(o) } }
    },
  })
  h2.addAgent('s1')
  await h2.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(h2.prepared[0].reasoningEffort, undefined)
  assert.equal(h2.prepared[0].maxTokens, 8192)

  // prepareCall rejecting the controls falls back to a plain stream
  const h3 = harness({ prepareCall: () => { throw new Error('UNSUPPORTED_REASONING_EFFORT') } })
  h3.addAgent('s1')
  const r = await h3.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(r.status, 200)
  assert.equal(h3.llmCalls.length, 1)

  // explicit 'default' leaves the model's own effort alone
  const h4 = harness({
    config: { reasoningEffort: 'default' },
    prepareCall: (cfg, signal, configure, prepared, llmCalls, defaultStream) => {
      const config = { ...cfg, ...configure({}, info) }
      prepared.push(config)
      return { config, stream: (o) => { llmCalls.push(o); return defaultStream(o) } }
    },
  })
  h4.addAgent('s1')
  await h4.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(h4.prepared[0].reasoningEffort, undefined)
})

test('single documented `system` field; user text is the only message', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1', detailLevel: 'quick' })
  const call = h.llmCalls.at(-1)
  assert.equal(typeof call.system, 'string')
  assert.equal(call.messages.length, 1)
  assert.equal(call.messages[0].role, 'user')
  assert.match(call.system, /3 to 5 MACRO tasks/)
})

test('usage chunk is captured, returned and accumulated per session', async () => {
  const h = harness({ stream: () => (async function* () { yield { type: 'text-delta', text: PLAN }; yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 300, reasoningTokens: 50, cacheReadTokens: 10 } }; yield { type: 'finish' } })() })
  h.addAgent('s1')
  const a = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(a.json.usage.inputTokens, 1200)
  await h.http('POST', '/plugin/enhance-prompt', { text: 'and add pagination as well', sessionId: 's1' })
  const g = (await h.get('s1')).json
  assert.deepEqual([g.usage.calls, g.usage.inputTokens, g.usage.outputTokens, g.usage.reasoningTokens], [2, 2400, 600, 100])
  // adapters without a usage chunk are counted as unreported, never invented
  const h2 = harness()
  h2.addAgent('s1')
  await h2.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  const u = (await h2.get('s1')).json.usage
  assert.deepEqual([u.calls, u.unreported, u.inputTokens], [1, 1, 0])
})

test('[B2] an empty model response still counts the spent call (reported usage or unreported)', async () => {
  const h = harness({ stream: () => (async function* () { yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 0 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() })
  h.addAgent('s1')
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(r.status, 500)
  assert.equal(r.json.error, 'The model returned an empty response.')
  const u = (await h.get('s1')).json.usage
  assert.deepEqual([u.calls, u.inputTokens, u.unreported], [1, 7, 0], 'the call that produced no text was still billed')
  const h2 = harness({ stream: () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })() })
  h2.addAgent('s1')
  assert.equal((await h2.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })).status, 500)
  const u2 = (await h2.get('s1')).json.usage
  assert.deepEqual([u2.calls, u2.unreported], [1, 1], 'no usage chunk: counted as unreported')
})

test('client cancel (response closed) aborts the LLM call and frees the session', async () => {
  let sawAbort = false
  let started
  const startedP = new Promise((r) => { started = r })
  const h = harness({
    stream: (o) => (async function* () {
      started()
      await new Promise((resolve) => { o.signal.addEventListener('abort', () => { sawAbort = true; resolve() }) })
      yield { type: 'finish' }
    })(),
  })
  h.addAgent('s1')
  let close
  const p = h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' }, { onRes: (_res, c) => { close = c } })
  await startedP
  close() // the browser went away
  const r = await p
  assert.equal(sawAbort, true)
  assert.equal(r.status, 500)
  assert.match(r.json.error, /cancelled/i)
  // the session is free again: the in-flight guard was released by the cancellation
  let close2
  const again = h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' }, { onRes: (_r, c) => { close2 = c } })
  await sleep(15)
  close2()
  const r2 = await again
  assert.doesNotMatch(r2.json?.error || '', /already running/)
})

test('one manual enhancement per session at a time', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const h = harness({ stream: () => (async function* () { await gate; yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })() })
  h.addAgent('s1')
  const first = h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  await sleep(15)
  const second = await h.http('POST', '/plugin/enhance-prompt', { text: 'another request here', sessionId: 's1' })
  assert.equal(second.status, 500)
  assert.match(second.json.error, /already running/)
  release()
  assert.equal((await first).status, 200)
})

test('rate limit counts from the last SUCCESS (a failed call does not block the retry)', async () => {
  let fail = true
  const h = harness({ stream: () => (async function* () { if (fail) throw new Error('boom'); yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })() })
  h.addAgent('s1')
  const bad = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(bad.status, 500)
  fail = false
  const ok = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' }, { advance: false })
  assert.equal(ok.status, 200)
  const limited = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' }, { advance: false })
  assert.match(limited.json.error, /Rate limited/)
})

test('/enhance command: caller cancellation stops the call; timeout signal is always applied', async () => {
  let optsSeen
  const h = harness({ stream: (o) => { optsSeen = o; return (async function* () { await new Promise((r) => o.signal.addEventListener('abort', r)); yield { type: 'finish' } })() } })
  h.addAgent('s1')
  const ctl = new AbortController()
  fakeNow += 4000 // step over the global rate limit
  const p = h.runCommand('build the api please', ctl.signal)
  await sleep(15)
  ctl.abort()
  const res = await p
  assert.equal(res.kind, 'error')
  assert.match(res.text, /cancelled/i)
  // the signal handed to the LLM is the combination (caller + 120 s timeout), not the bare caller signal
  assert.notEqual(optsSeen.signal, ctl.signal)
})

test('route is owner-only, explicitly auth-required and sends no CORS headers', async () => {
  const h = harness()
  assert.equal(h.route().auth, 'required', 'the route declares required host route admission explicitly')
  h.addAgent('s1')
  const ok = await h.get('s1')
  assert.equal(ok.status, 200)
  assert.equal(Object.keys(ok.headers).some((k) => k.toLowerCase().startsWith('access-control')), false)
  const guest = await h.http('GET', '/plugin/enhance-prompt?session=s1', undefined, { peer: { principal: { kind: 'guest' } } })
  assert.equal(guest.status, 403)
  const del = await h.http('DELETE', '/plugin/enhance-prompt?session=s1', undefined, { peer: { principal: { kind: 'guest' } } })
  assert.equal(del.status, 403)
  assert.deepEqual(h.cancelled, [])
})

test('panel option is exposed to the client', async () => {
  const h = harness({ config: { panel: 'off' } })
  todoWrite(h, 's1', [T('A', 'in_progress')])
  assert.equal((await h.get('s1')).json.panel, 'off')
  assert.equal((await harness().get('nope')).json.panel, 'on')
})

test('hideNativeTodoCard option is exposed to the client', async () => {
  // The Client shadows DSH's own todo_write card only while this is true; it reads the option from
  // the synced row config and, when that did not reach it, from every full GET answer.
  const h = harness({ config: { hideNativeTodoCard: false } })
  todoWrite(h, 's1', [T('A', 'in_progress')])
  const r = await h.get('s1')
  assert.equal(r.json.hideNativeTodoCard, false)
  assert.equal(r.json.panel, 'on', 'independent of `panel`')
  const other = harness({ config: { hideNativeTodoCard: 'no', panel: 'off' } })
  other.addAgent('s1')
  const r2 = await other.get('s1')
  assert.equal(r2.json.hideNativeTodoCard, true, 'only the boolean false keeps the card')
  assert.equal(r2.json.panel, 'off')
  assert.equal((await harness().get('nope')).json.hideNativeTodoCard, true, 'default')
  // every GET shape carries it, as it carries `panel`
  const stale = harness({ config: { hideNativeTodoCard: false } })
  stale.addAgent('s1')
  todoWrite(stale, 's1', [T('A')])
  await stale.get('s1')
  const again = await stale.http('GET', '/plugin/enhance-prompt?session=s1&since=' + encodeURIComponent((await stale.get('s1')).json.stamp))
  assert.equal(again.json.unchanged, true)
  assert.equal(again.json.hideNativeTodoCard, false, 'the unchanged answer too')
})

test('GET never answers 500: a throwing session/row composition degrades gracefully and is logged with its stack', async () => {
  // Regression (live v1.6.4): right after a host restart the panel's GET answered 500 in a burst
  // (the only catch is the POST one, which hides the stack), the panel froze on a stale snapshot
  // and nothing in the plugin logged the cause. The GET path is read-only bookkeeping: any
  // unexpected throw must be logged (message + stack) and answered with a usable 200.
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => { warns.push(a.map(String).join(' ')) }
  try {
    // 1) the session log read throws (cold / not-yet-loaded session after a restart)
    const cold = harness({ sessions: { s1: { snapshotEvents() { throw new Error('log not opened yet') } } } })
    cold.addAgent('s1')
    todoWrite(cold, 's1', [T('A', 'in_progress')])
    let r = await cold.get('s1')
    assert.equal(r.status, 200, 'a throwing snapshotEvents must not turn into a 500')
    assert.deepEqual(r.json.rows.map((x) => x.content), ['A'], 'the live list is still served')
    assert.ok(warns.some((w) => /enhance-prompt/.test(w) && /log not opened yet/.test(w)), 'cause is logged: ' + JSON.stringify(warns))
    // A non-Error throw from the log read is logged via String(err).
    const coldStr = harness({ sessions: { s1: { snapshotEvents() { throw 'bare string from the log' } } } })
    coldStr.addAgent('s1')
    todoWrite(coldStr, 's1', [T('A')])
    assert.equal((await coldStr.get('s1')).status, 200)
    assert.ok(warns.some((w) => /session log read failed: bare string from the log/.test(w)), 'non-Error cause is logged: ' + JSON.stringify(warns))

    // 2) anything else in the GET path throws: still 200 (empty plan), still logged
    const h = harness()
    h.addAgent('s1')
    todoWrite(h, 's1', [T('A')])
    // Corrupt the in-memory state in a way no real path produces (rows composition blows up).
    const st = (await h.get('s1')).json
    assert.equal(st.rows.length, 1)
    warns.length = 0
    // 2) a corrupt `session` query (not a valid URL query at all) is still answered, never a 500.
    r = await cold.http('GET', '/plugin/enhance-prompt?session=%E0%A4%A')
    assert.equal(r.status, 200, 'a malformed session query must not turn into a 500')
    assert.ok(Array.isArray(r.json.rows))

    // 3) the host socket dies mid-answer: res.end() throws once after the headers were sent.
    //    The route catches it, logs the stack and ends the response instead of throwing out of the handler.
    const h3 = harness()
    h3.addAgent('s1')
    todoWrite(h3, 's1', [T('A', 'in_progress')])
    warns.length = 0
    let ends = 0
    const r3 = await h3.http('GET', '/plugin/enhance-prompt?session=s1', undefined, {
      onRes(out) {
        const realEnd = out.end.bind(out)
        out.end = (b) => { if (ends++ === 0) throw 'plain string throw'; realEnd(b) }
      },
    })
    assert.equal(ends, 2, 'the catch ends the response a second time instead of throwing out')
    assert.equal(r3.status, 200)
    // A non-Error throw has no stack: the message is logged via String(err).
    assert.ok(warns.some((w) => /Task Plan GET failed for session s1: plain string throw/.test(w)), 'cause is logged: ' + JSON.stringify(warns))
    assert.ok(!warns.some((w) => /plain string throw[\s\S]*at /.test(w)), 'no stack for a non-Error throw')

    // 4) the throw happens before any header: the degraded answer (empty plan) is written once.
    const h4 = harness()
    h4.addAgent('s1')
    todoWrite(h4, 's1', [T('A')])
    warns.length = 0
    const r4 = await h4.http('GET', '/plugin/enhance-prompt?session=s1', undefined, {
      onRes(out) {
        const realWriteHead = out.writeHead.bind(out)
        out.writeHead = (s, hdr) => { realWriteHead(s, hdr); throw new Error('writeHead blew up') }
      },
    })
    assert.equal(r4.status, 200)
    assert.deepEqual(r4.json.rows, [], 'an empty plan is served')
    assert.equal(r4.json.planId, null)
    assert.ok(warns.some((w) => /writeHead blew up/.test(w)), 'cause is logged: ' + JSON.stringify(warns))
    assert.ok(warns.some((w) => /writeHead blew up[\s\S]*at /.test(w)), 'an Error throw logs its stack')
  } finally {
    console.warn = origWarn
  }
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
  assert.equal(same.ui.en['spark.tooltip'], 'Enhance prompt (Deep: full context grounding)')
  await sleep(5)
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

test('Deep context uses deriveMessages(), skips injected sources and respects the char budget', async () => {
  const msgs = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'FIRST QUESTION' }] },
    { role: 'user', source: { kind: 'todo-reminder' }, content: [{ type: 'text', text: 'REMINDER NOISE' }] },
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FIRST ANSWER' }] },
  ]
  const h = harness({ sessions: { s1: { deriveMessages: () => msgs } } })
  h.addAgent('s1')
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'continue please now', sessionId: 's1', detailLevel: 'deep' })
  assert.equal(r.json.context.messages, 2)
  const sent = h.llmCalls.at(-1).system
  assert.match(sent, /FIRST QUESTION/)
  assert.match(sent, /FIRST ANSWER/)
  assert.doesNotMatch(sent, /REMINDER NOISE/)

  // budget: 12 long messages -> only the most recent ones fit in 1000 chars
  const many = Array.from({ length: 12 }, (_, i) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `MSG${String(i).padStart(2, '0')} ` + 'y'.repeat(590) }] }))
  const h2 = harness({ config: { maxContextChars: 1000 }, sessions: { s1: { deriveMessages: () => many } } })
  h2.addAgent('s1')
  const r2 = await h2.http('POST', '/plugin/enhance-prompt', { text: 'continue please now', sessionId: 's1', detailLevel: 'deep' })
  assert.equal(r2.json.context.messages, 1)
  assert.match(h2.llmCalls.at(-1).system, /MSG11/)
  assert.doesNotMatch(h2.llmCalls.at(-1).system, /MSG10/)
})

test('persistence round-trips plans, subagent links and usage', async () => {
  const h = harness({ stream: () => (async function* () { yield { type: 'text-delta', text: PLAN }; yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }; yield { type: 'finish' } })() })
  h.addAgent('root'); h.addAgent('kid')
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 'root' })
  todoWrite(h, 'root', [T('Build', 'in_progress')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  todoWrite(h, 'kid', [T('Kid', 'in_progress')])
  h.dispose()
  const saved = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8'))
  assert.equal(saved.subagentLinks.length, 1)
  assert.equal(saved.usageStats.length, 1)
  const h2 = harness({ profile: h.profileDir })
  const g = (await h2.get('root')).json
  assert.deepEqual(g.rows.map((r) => [r.content, r.depth]), [['Build', 0], ['Kid', 1]])
  assert.equal(g.usage.inputTokens, 10)
})

test('a long instruction that merely starts with "ok" is not treated as a confirmation', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(h, 's1', 'ok, vamos implementar o endpoint de login com JWT e testes de integração completos'); await sleep(40)
  assert.equal(h.llmCalls.length, 1)
})

test('⌫ clear is not resurrected from the session log on the next poll', async () => {
  const events = [{ type: 'todo/write', data: { todos: [T('From log', 'in_progress')] } }]
  const h = harness({ sessions: { root: { snapshotEvents: () => events } } })
  h.addAgent('root')
  assert.equal((await h.get('root')).json.rows.length, 1)          // reconciled from the log
  await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  assert.equal((await h.get('root')).json.planId, null)            // stays cleared
  todoWrite(h, 'root', [T('New work', 'in_progress')])             // a new model write still shows
  assert.deepEqual((await h.get('root')).json.rows.map((r) => r.content), ['New work'])
})

test('⌫ clear is durable: a restart does not resurrect the old log (root and subagent)', async () => {
  const rootEvents = [{ type: 'todo/write', data: { todos: [T('From log', 'in_progress')] } }]
  const kidEvents = [{ type: 'todo/write', data: { todos: [T('Kid from log', 'pending')] } }]
  const h = harness({ sessions: { root: { snapshotEvents: () => rootEvents }, kid: { snapshotEvents: () => kidEvents } } })
  h.addAgent('root'); h.addAgent('kid')
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root' })
  todoWrite(h, 'root', [T('From log', 'in_progress')])
  todoWrite(h, 'kid', [T('Kid from log', 'pending')])
  assert.equal((await h.get('root')).json.rows.length, 2)
  const del = await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  assert.equal(del.status, 200)
  h.dispose()
  const saved = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8'))
  assert.deepEqual(saved.clearedLogs.map(([sid]) => sid).sort(), ['kid', 'root'], 'the watermark is persisted for the root and its subagents')
  const h2 = harness({ profile: h.profileDir, sessions: { root: { snapshotEvents: () => rootEvents }, kid: { snapshotEvents: () => kidEvents } } })
  h2.addAgent('root'); h2.addAgent('kid')
  assert.equal((await h2.get('root')).json.planId, null, 'root stays cleared after the restart')
  assert.equal((await h2.get('kid')).json.planId, null, 'the subagent cleared with its root stays cleared too')
})

test('a todo/write logged after a clear is accepted after a restart (watermark boundary)', async () => {
  const events = [{ type: 'todo/write', data: { todos: [T('Before clear', 'in_progress')] } }]
  const h = harness({ sessions: { root: { snapshotEvents: () => events } } })
  h.addAgent('root')
  await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  events.push({ type: 'todo/write', data: { todos: [T('After clear', 'in_progress')] } })
  h.dispose()
  const h2 = harness({ profile: h.profileDir, sessions: { root: { snapshotEvents: () => events } } })
  h2.addAgent('root')
  assert.deepEqual((await h2.get('root')).json.rows.map((r) => r.content), ['After clear'])
  const saved = JSON.parse(fs.readFileSync(path.join(h2.profileDir, 'enhance-prompt-state.json'), 'utf8'))
  assert.equal(saved.clearedLogs.some(([sid]) => sid === 'root'), false, 'the watermark is consumed by the newer write')
})

test('clear persists even when snapshotEvents throws; a null watermark fails closed after a restart', async () => {
  const events = [{ type: 'todo/write', data: { todos: [T('From log', 'in_progress')] } }]
  let reads = 0
  const session = { snapshotEvents: () => { reads++; if (reads === 1) throw new Error('cold log'); return events } }
  const h = harness({ sessions: { root: session } })
  h.addAgent('root')
  const warns = []
  const realWarn = console.warn
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    assert.equal((await h.http('DELETE', '/plugin/enhance-prompt?session=root')).status, 200)
  } finally {
    console.warn = realWarn
  }
  assert.ok(warns.some((w) => w.includes('clear watermark read failed')), 'the unreadable watermark is logged')
  h.dispose()
  const h2 = harness({ profile: h.profileDir, sessions: { root: { snapshotEvents: () => events } } })
  h2.addAgent('root')
  assert.equal((await h2.get('root')).json.planId, null, 'a missing watermark blocks the stale log')
  todoWrite(h2, 'root', [T('New work', 'in_progress')])
  assert.deepEqual((await h2.get('root')).json.rows.map((r) => r.content), ['New work'], 'a live write still clears the tombstone')
})

test('loadState drops a stale todoState covered by a clear watermark, but keeps a newer state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-clear-load-'))
  const now = Date.now()
  const entry = (content, updatedAt) => ({ planId: 1, rev: 1, mode: 'deep', tasks: [], todos: [T(content)], source: 'live', updatedAt })
  fs.writeFileSync(path.join(dir, 'enhance-prompt-state.json'), JSON.stringify({
    version: 1,
    todoState: [['stale', entry('Stale', now - 50)], ['fresh', entry('Fresh', now + 50)]],
    clearedLogs: [
      ['stale', { at: now, watermark: 0 }], ['fresh', { at: now, watermark: 0 }],
      ['bad', { watermark: 3 }], ['old', { at: now - 8 * 24 * 3600 * 1000, watermark: 0 }],
      ['nullish', null], ['str', 'x'],
    ],
    taskPlanPrefs: [], subagentLinks: [], usageStats: [],
  }))
  const h = harness({ profile: dir })
  h.addAgent('stale'); h.addAgent('fresh')
  assert.deepEqual((await h.get('stale')).json.rows, [], 'a state older than its clear is ignored on load')
  assert.deepEqual((await h.get('fresh')).json.rows.map((r) => r.content), ['Fresh'], 'a state newer than its clear is kept')
  h.dispose()
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'enhance-prompt-state.json'), 'utf8'))
  assert.deepEqual(saved.clearedLogs.map(([sid]) => sid).sort(), ['fresh', 'stale'], 'invalid/expired marks are dropped on save')
})

test('a plan appended after the first plan finished still reaches the model (dueTasks)', async () => {
  const PLAN2 = '<task_list>{"tasks":[{"id":"T1","content":"Add pagination to the list","weight":2,"dependsOn":[]},{"id":"T2","content":"Document the new endpoint","weight":1,"dependsOn":["T1"]}]}</task_list>'
  let n = 0
  const h = harness({ stream: () => (async function* () { yield { type: 'text-delta', text: n++ === 0 ? PLAN : PLAN2 }; yield { type: 'finish', reason: { kind: 'stop' } } })() })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000; userMsg(h, 's1', LONG); await sleep(40)
  assert.match(h.getContext().text({ agent: { session: { id: 's1' } } }), /Create the schema/)
  todoWrite(h, 's1', [T('Create the schema', 'completed'), T('Write the routes', 'completed')])   // first plan done
  assert.equal(h.getContext().text({ agent: { session: { id: 's1' } } }), '')
  fakeNow += 6000; userMsg(h, 's1', LONG + ' and then paginate the results'); await sleep(40)
  const text = h.getContext().text({ agent: { session: { id: 's1' } } })
  assert.match(text, /Add pagination to the list/)
  assert.match(text, /Document the new endpoint/)
  assert.doesNotMatch(text, /Create the schema/)
})

test('DSH 44 finish chunk: the failure in reason.failure is reported (not "empty response")', async () => {
  const h = harness({ stream: () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: '401 invalid api key' } } } })() })
  h.addAgent('s1')
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(r.status, 500)
  assert.equal(r.json.error, '401 invalid api key')
  assert.equal((await h.get('s1')).json.usage.calls, 1)          // the call is counted even though it failed
  // legacy shape (failure on the chunk) still works
  const h2 = harness({ stream: () => (async function* () { yield { type: 'finish', failure: { message: 'legacy failure' } } })() })
  h2.addAgent('s1')
  assert.equal((await h2.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })).json.error, 'legacy failure')
})

test('max-tokens: truncation is flagged and a dangling <task_list> never leaks into the prompt', async () => {
  const cut = 'Enhanced prompt text.\n<task_list>{"tasks":[{"id":"T1","content":"Create the sch'
  const h = harness({ stream: () => (async function* () { yield { type: 'text-delta', text: cut }; yield { type: 'finish', reason: { kind: 'max-tokens' } } })() })
  h.addAgent('s1')
  const r = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(r.status, 200)
  assert.equal(r.json.truncated, true)
  assert.equal(r.json.enhanced, 'Enhanced prompt text.')
  assert.doesNotMatch(r.json.enhanced, /task_list/)
  assert.deepEqual(r.json.tasks, [])
})

test('auto-injected Debug items do not block auto plans; a stale unstarted plan does not either', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  todoWrite(h, 's1', [T('Work', 'completed')])
  h.sessionEvent('s1', 'tool/call', { callId: 'c1', name: 'edit_file', arguments: '{}' })
  h.sessionEvent('s1', 'tool/result', { message: { toolCallId: 'c1', isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } })
  const n0 = h.llmCalls.length
  fakeNow += 6000; userMsg(h, 's1', LONG); await sleep(40)       // only a pending auto Debug task remains
  assert.equal(h.llmCalls.length, n0 + 1)

  const h2 = harness()
  h2.addAgent('s1')
  await h2.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  await h2.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' }) // plan pending, never started
  const m0 = h2.llmCalls.length
  fakeNow += 6000; userMsg(h2, 's1', LONG); await sleep(40)
  assert.equal(h2.llmCalls.length, m0)                            // fresh pending plan: skipped
  fakeNow += 31 * 60 * 1000; userMsg(h2, 's1', LONG + ' again later'); await sleep(40)
  assert.equal(h2.llmCalls.length, m0 + 1)                        // 30 min later: allowed
})

test('usage changes bump the stamp (the ⚡ counter never goes stale behind `unchanged`)', async () => {
  const h = harness({ stream: () => (async function* () { yield { type: 'text-delta', text: PLAN }; yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() })
  h.addAgent('s1')
  todoWrite(h, 's1', [T('A', 'in_progress')])
  const first = (await h.get('s1')).json
  await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  const next = (await h.get('s1', '&since=' + encodeURIComponent(first.stamp))).json
  assert.equal(next.unchanged, undefined)
  assert.equal(next.usage.calls, 1)
})

test('malformed bodies are rejected with 400/413, never a confusing 500', async () => {
  const h = harness()
  h.addAgent('s1')
  for (const body of ['null', '[]', '5', '{"text":5}', '{"text":""}']) {
    const r = await h.http('POST', '/plugin/enhance-prompt', body)
    assert.equal(r.status, 400, body)
  }
  const big = await h.http('PATCH', '/plugin/enhance-prompt', JSON.stringify({ sessionId: 's1', pad: 'x'.repeat(120 * 1024) }))
  assert.equal(big.status, 413)
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', JSON.stringify({ sessionId: 5, taskPlan: true }))).status, 200)
})

test('[A2] POST requires an explicit, live sessionId (never falls back to the most recent agent)', async () => {
  const h = harness()
  h.addAgent('s1')
  const before = h.llmCalls.length
  const missing = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please' })
  assert.equal(missing.status, 400)
  assert.match(missing.json.error, /sessionId/)
  const blank = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: '   ' })
  assert.equal(blank.status, 400)
  const wrongType = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 7 })
  assert.equal(wrongType.status, 400)
  const unknown = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 'ghost' })
  assert.equal(unknown.status, 404)
  assert.match(unknown.json.error, /not found/i)
  assert.equal(h.llmCalls.length, before, 'no LLM call for a rejected session id')
  const ok = await h.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1' })
  assert.equal(ok.status, 200)
  fakeNow += 4000 // leave the shared global rate-limit window clean for the next test
})


// --- system-test cycle 1 additions (skill system-test, uncommitted version; gate approved 2026-12-13) ---

test('[S-08] /enhance success returns Task Management text but does NOT create or update the plan', async () => {
  const h = harness({ planText: PLAN })
  h.addAgent('s1')
  const r = await h.runCommand('build the api please')
  assert.equal(r.kind, 'success')
  assert.match(r.text, /## Task Management/)
  assert.match(r.text, /Create the schema/)
  const g = (await h.get('s1')).json
  assert.equal(g.planId, null)
  assert.ok(!g.tasks || g.tasks.length === 0)
})

test('[S-21/S-22] auto plan bypasses the manual rate limiter; the manual limit stays global', async () => {
  const h = harness()
  h.addAgent('s1'); h.addAgent('s2')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's2', taskPlan: true })
  // a successful manual enhancement opens the global 3 s window
  const ok = await h.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's1' })
  assert.equal(ok.status, 200)
  // S-22: within the window another session's manual call is still limited (global limit)
  const other = await h.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's2' }, { advance: false })
  assert.equal(other.status, 500)
  assert.match(other.json.error, /Rate limited/)
  // S-21: an auto plan right after the manual success bypasses the limiter
  const before = h.llmCalls.length
  userMsg(h, 's2', LONG)
  await sleep(50)
  assert.equal(h.llmCalls.length, before + 1)
  const g = (await h.get('s2')).json
  assert.equal(g.source, 'plan')
})

test('[S-12] input cap boundary: exactly 10000 chars intact, 10001 truncated with a marker', async () => {
  const h = harness()
  h.addAgent('s1')
  const exact = 'x'.repeat(10000)
  await h.http('POST', '/plugin/enhance-prompt', { text: exact, sessionId: 's1' })
  assert.equal(h.llmCalls.at(-1).messages[0].content[0].text.length, exact.length)
  assert.doesNotMatch(h.llmCalls.at(-1).messages[0].content[0].text, /truncated — prompt exceeded/)
  const over = 'y'.repeat(10001)
  await h.http('POST', '/plugin/enhance-prompt', { text: over, sessionId: 's1' })
  assert.match(h.llmCalls.at(-1).messages[0].content[0].text, /truncated — prompt exceeded/)
})

// ---------------------------------------------------------------------------
// v1.8.0: Task Plan tracking in any preset
// A `minimal`-style preset mounts no dsh-tool-todo, and a `complete: true`
// persona drops every prompt context: the plugin then ships a todo_write shim
// and delivers the plan through agent.inject instead.
// ---------------------------------------------------------------------------

const PLAN_B = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Write the tests","weight":1,"estimate":10,"dependsOn":[]}]}</task_list>'
const shimOf = (h) => h.includedRegistries[0]
const sysMsg = (h, sid, complete) => h.sessionEvent(sid, 'system/message', {
  message: { role: 'system', content: [{ type: 'text', text: 'P' }], source: { kind: 'system-prompt', ...(complete ? { complete: true } : {}) } },
})
const textOf = (message) => message.content.map((b) => b.text).join('')

test('[v1.8.0] the todo_write shim is included once and shown only to agents whose preset lacks the tool', () => {
  const h = harness()
  assert.equal(h.includedRegistries.length, 1)
  const def = shimOf(h).get('todo_write')
  assert.equal(def.name, 'todo_write')
  assert.equal(def.host, 'independent')
  assert.deepEqual(Object.keys(def.parameters), ['todos'])
  assert.match(def.description, /todo/)
  const agent = h.addAgent('s1')
  assert.equal(h.ctx.tools.get('todo_write', agent), undefined) // hidden until the plugin adds it for the agent
  h.emit('agent/created', { agent, source: 'startup' })
  assert.equal(h.ctx.tools.get('todo_write', agent), def)
  // A standard session: its preset registers todo_write on the agent's own scope, which shadows ours.
  const native = { name: 'todo_write', description: 'the preset tool' }
  const standard = h.addAgent('s2')
  h.presetTools.set(standard, new Map([['todo_write', native]]))
  h.emit('agent/created', { agent: standard, source: 'resume' })
  assert.equal(h.ctx.tools.get('todo_write', standard), native)
  assert.equal(shimOf(h).get('todo_write', standard), undefined, 'the shim stays out of a standard session')
  // Nothing was told to the model by the shim itself.
  assert.equal(h.injected.length, 0)
})

test('[v1.8.0] a preset switch on a blank session re-evaluates the shim at turn/start, in both directions', () => {
  const h = harness()
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent, source: 'startup' })
  assert.equal(shimOf(h).get('todo_write', agent), shimOf(h).get('todo_write'))
  const native = { name: 'todo_write', description: 'the preset tool' }
  h.presetTools.set(agent, new Map([['todo_write', native]]))
  h.sessionEvent('s1', 'turn/start', { turn: 1 })
  assert.equal(shimOf(h).get('todo_write', agent), undefined, 'hidden: the preset provides the tool now')
  h.presetTools.delete(agent)
  h.sessionEvent('s1', 'turn/start', { turn: 2 })
  assert.equal(shimOf(h).get('todo_write', agent), shimOf(h).get('todo_write'), 'back once the preset stops providing it')
  // An unknown session (no live agent) is ignored.
  h.sessionEvent('s404', 'turn/start', { turn: 1 })
})

test('[v1.8.0] the shim executes like dsh-tool-todo: todo/write lands on the session and the panel folds it', async () => {
  const h = harness()
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent, source: 'startup' })
  const def = h.ctx.tools.get('todo_write', agent)
  const todos = [T(' Create the schema ', 'in_progress'), T('Write the routes'), T('Ship', 'completed')]
  const result = await def.execute({ todos }, { agent })
  assert.deepEqual(h.appends.get('s1'), [{ type: 'todo/write', data: { todos: [T('Create the schema', 'in_progress'), T('Write the routes'), T('Ship', 'completed')] } }])
  assert.deepEqual(result, {
    todos: [T('Create the schema', 'in_progress'), T('Write the routes'), T('Ship', 'completed')],
    counts: { pending: 1, inProgress: 1, completed: 1 },
  })
  assert.deepEqual(def.output.render({ todos }, result), [{ type: 'text', text: 'Updated todo list: 1 pending, 1 in progress, 1 completed.' }])
  assert.deepEqual(def.presentCall({ todos: [T('a')] }), { card: 'generic', title: 'Update todo list', kind: 'other', rawInput: [T('a')] })
  // The plugin's own listener consumes the committed snapshot: a minimal session is tracked.
  todoWrite(h, 's1', result.todos)
  assert.deepEqual((await h.get('s1')).json.rows.map((r) => [r.content, r.status]), [
    ['Create the schema', 'in_progress'], ['Write the routes', 'pending'], ['Ship', 'completed'],
  ])
})

test('[v1.8.0] the shim rejects an invalid list before writing anything; no owning agent is a context error', async () => {
  const h = harness()
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent, source: 'startup' })
  const def = h.ctx.tools.get('todo_write', agent)
  await assert.rejects(def.execute({ todos: [T('   ')] }, { agent }), (err) => err.name === 'ToolArgsError' && /todos\[0\]\.content/.test(err.message))
  await assert.rejects(def.execute({ todos: [T('a'), T(' a ')] }, { agent }), (err) => err.name === 'ToolArgsError' && /todos\[1\]\.content duplicates/.test(err.message))
  await assert.rejects(def.execute({ todos: [{ content: 'a', status: 'done' }] }, { agent }), (err) => err.name === 'ToolArgsError' && /todos\[0\]\.status/.test(err.message))
  await assert.rejects(def.execute({ todos: [T('a')] }, {}), (err) => err.name === 'ToolContextUnavailableError')
  assert.equal(h.appends.get('s1'), undefined)
  // Presentation validates softly: obsolete logged arguments fall back to the generic card.
  assert.equal(def.presentCall({ todos: 'x' }), undefined)
})

test('[v1.8.0] complete persona (prompt context suppressed): the auto plan reaches the model through agent.inject', async () => {
  const texts = [PLAN, PLAN_B]
  let n = 0
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    stream: () => (async function* () { yield { type: 'text-delta', text: texts[n++] }; yield { type: 'finish' } })(),
  })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  sysMsg(h, 's1', true)
  userMsg(h, 's1', LONG)
  await sleep(60)
  assert.equal(h.llmCalls.length, 1)
  assert.equal(h.injected.length, 1)
  const [sid, message] = h.injected[0]
  assert.equal(sid, 's1')
  assert.equal(message.role, 'user')
  assert.match(message.id, /^[0-9a-f-]{36}$/)
  assert.equal(message.source.kind, 'enhance-prompt:task-plan')
  assert.equal(message.source.form, 'notice')
  assert.match(message.source.summary, /2 tasks/)
  assert.match(textOf(message), /^## Task Management\n/)
  assert.match(textOf(message), /Create the schema/)
  assert.match(textOf(message), /Write the routes/)
  // Once per plan revision: a repeated system/message delivers nothing again.
  sysMsg(h, 's1', true)
  assert.equal(h.injected.length, 1)
  // The injected message is not a direct user message: it never starts another plan.
  h.sessionEvent('s1', 'user/message', { content: message.content, source: message.source })
  await sleep(30)
  assert.equal(h.llmCalls.length, 1)
  // The model tracks the plan, finishes it, and the next plan is delivered again.
  todoWrite(h, 's1', [T('Create the schema', 'in_progress'), T('Write the routes')])
  todoWrite(h, 's1', [T('Create the schema', 'completed'), T('Write the routes', 'completed')])
  fakeNow += 6000
  userMsg(h, 's1', LONG + ' and the tests')
  await sleep(60)
  assert.equal(h.llmCalls.length, 2)
  assert.equal(h.injected.length, 2)
  assert.match(textOf(h.injected[1][1]), /Write the tests/)
})

test('[v1.8.0] standard persona keeps using the prompt context: nothing is injected', async () => {
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  const agent = h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  sysMsg(h, 's1', false)
  userMsg(h, 's1', LONG)
  await sleep(60)
  assert.equal(h.injected.length, 0)
  assert.match(h.getContext().text({ agent }), /^## Task Management\n/)
  // Leaving complete mode (a new system/message without the flag) stops the injections.
  sysMsg(h, 's1', true)
  assert.equal(h.injected.length, 1)
  sysMsg(h, 's1', false)
  fakeNow += 6000
  todoWrite(h, 's1', [])
  userMsg(h, 's1', LONG + ' again')
  await sleep(60)
  assert.equal(h.injected.length, 1)
})

test('[v1.8.0] after a host restart the complete mode is read once from the session log', async () => {
  const log = [{ type: 'system/message', data: { message: { source: { kind: 'system-prompt', complete: true } } } }, { type: 'todo/write', data: { todos: [] } }]
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    sessions: { s1: { snapshotEvents: () => log } },
  })
  const agent = h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  userMsg(h, 's1', LONG)
  await sleep(60)
  assert.equal(h.injected.length, 1)
  assert.equal(h.injected[0][0], 's1')
  // A standard session's log (no complete flag) injects nothing.
  const g = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    sessions: { s2: { snapshotEvents: () => [{ type: 'system/message', data: { message: { source: { kind: 'system-prompt' } } } }] } },
  })
  g.addAgent('s2')
  await g.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's2', taskPlan: true })
  fakeNow += 6000
  userMsg(g, 's2', LONG)
  await sleep(60)
  assert.equal(g.injected.length, 0)
})

test('[v1.8.0] plan stored before step 1 logs its system/message: the injection follows the message', async () => {
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  userMsg(h, 's1', LONG)
  await sleep(60)
  assert.equal(h.injected.length, 0) // mode unknown yet: the log read found no system/message
  sysMsg(h, 's1', true)
  assert.equal(h.injected.length, 1)
})

test('[v1.8.0] agents that already exist when the plugin loads get the shim at once', () => {
  const h = harness()
  const agent = h.addAgent('s1')
  h.dispose()
  // A second apply on the same ctx sees the live agent through agents.list().
  const dispose2 = apply(h.ctx, {})
  try {
    assert.equal(h.ctx.tools.get('todo_write', agent), shimOf(h).get('todo_write'))
    assert.equal(h.includedRegistries.length, 1)
    assert.equal(h.listenerCount('agent/created'), 1)
  } finally {
    dispose2()
  }
  assert.equal(h.includedRegistries.length, 0, 'dispose removes the included registry')
  assert.equal(h.listenerCount('agent/created'), 0, 'dispose removes the agent/created listener')
})

test('[v1.8.0] without ctx.tools (older host) the plugin loads and tracks committed todo/write as before', async () => {
  const h = harness({ tools: false })
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent, source: 'startup' })
  h.sessionEvent('s1', 'turn/start', { turn: 1 })
  todoWrite(h, 's1', [T('x', 'in_progress')])
  assert.deepEqual((await h.get('s1')).json.rows.map((r) => [r.content, r.status]), [['x', 'in_progress']])
})

test('[v1.8.1] apply writes shim diagnostics next to the state file: peer, service, registration, reach', () => {
  const h = harness()
  const diag = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-shim-diag.json'), 'utf8'))
  // The test run resolves the DSH tool peer through test/shims/register.mjs.
  assert.equal(diag.peer, true)
  assert.equal(diag.peerError, null)
  assert.equal(diag.peerSource, 'bare', 'the shims answer the bare specifier, not the app bundle')
  assert.equal(diag.toolsService, 'present')
  assert.equal(diag.hasInclude, 'function')
  assert.equal(diag.hasGet, 'function')
  assert.equal(diag.registered, true)
  // Apply-time snapshot: no sessions exist at boot, so nothing is shown yet.
  assert.equal(diag.knownAgents, 0)
  assert.equal(diag.shown, 0)
})

test('[v1.8.1] without ctx.tools the diagnostics record the shim as off and the reason is visible', () => {
  const h = harness({ tools: false })
  const diag = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-shim-diag.json'), 'utf8'))
  assert.equal(diag.peer, true, 'the peer itself resolved')
  assert.equal(diag.toolsService, 'absent')
  assert.equal(diag.hasInclude, 'undefined')
  assert.equal(diag.hasGet, 'undefined')
  assert.equal(diag.registered, false)
  assert.equal(diag.shown, 0)
  assert.equal(diag.knownAgents, 0)
})

test('[v1.8.1] an unwritable profile dir only warns about the diagnostics file', () => {
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => { warns.push(a.map(String).join(' ')) }
  try {
    // A PID-based path is not unique enough on Windows: PIDs are reused, and an
    // earlier run's dispose() already created the dir, so the write succeeded.
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ep-diag-')), 'does-not-exist')
    const h = harness({ profile: path.join(missing, 'nested') })
    h.dispose()
    assert.ok(warns.some((w) => /shim diagnostics write failed/.test(w)), 'cause is logged: ' + JSON.stringify(warns))
  } finally {
    console.warn = origWarn
  }
})

test('[v1.8.1] shimOnly preset instance mounts only the todo_write shim: no commands, route or listeners', () => {
  const h = harness({ config: { shimOnly: true } })
  assert.equal(h.hasCommand(), false, 'no /enhance command from the shim instance')
  assert.equal(h.hasRoute(), false, 'no web route from the shim instance')
  assert.equal(h.listenerCount('session/event'), 1, 'only the shim turn/start listener')
  assert.equal(h.includedRegistries.length, 1, 'the shim registry is included in ctx.tools')
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent, source: 'startup' })
  assert.equal(shimOf(h).get('todo_write', agent)?.name, 'todo_write', 'the new agent sees the shim')
  h.sessionEvent('s1', 'turn/start', { turn: 1 }) // the shim instance owns this re-sync now
  const diag = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-shim-diag-preset.json'), 'utf8'))
  assert.equal(diag.peer, true)
  assert.equal(diag.toolsService, 'present')
  assert.equal(diag.registered, true)
  h.dispose()
  assert.equal(h.includedRegistries.length, 0, 'dispose removes the registry from ctx.tools')
  assert.equal(h.listenerCount('session/event'), 0, 'dispose removes the shim listener too')
})

test('[v1.8.1] shimOnly without ctx.tools waits: no diagnostics until the service arrives', () => {
  const h = harness({ config: { shimOnly: true }, tools: false })
  assert.equal(h.includedRegistries.length, 0, 'nothing to include')
  assert.equal(fs.existsSync(path.join(h.profileDir, 'enhance-prompt-shim-diag-preset.json')), false, 'the snapshot is written when the shim mounts')
  h.dispose() // disposing with a pending wait must not throw
})

test('[v1.8.1] shimOnly waits for ctx.tools and mounts the shim when the service arrives', () => {
  const h = harness({ tools: false, config: { shimOnly: true } })
  assert.equal(h.includedRegistries.length, 0, 'nothing mounted while the service is absent')
  const agent = h.addAgent('s1')
  h.provide('tools')
  assert.equal(h.includedRegistries.length, 1, 'the shim mounts once ctx.tools arrives')
  assert.equal(shimOf(h).get('todo_write', agent)?.name, 'todo_write', 'the agent that existed before the arrival is synced')
  const diag = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-shim-diag-preset.json'), 'utf8'))
  assert.equal(diag.toolsService, 'present')
  assert.equal(diag.registered, true)
  h.dispose()
  assert.equal(h.includedRegistries.length, 0, 'dispose removes the registry')
})

test('[v1.8.1] shimOnly disposal cancels the pending ctx.tools wait', () => {
  const h = harness({ tools: false, config: { shimOnly: true } })
  h.dispose()
  h.provide('tools')
  assert.equal(h.includedRegistries.length, 0, 'a disposed shim instance never mounts')
})

// --- v1.8.2: a manual enhance whose predecessor was never sent supersedes it ----------------
const REPLAN = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Recover the four pending items","weight":2,"dependsOn":[]},{"id":"T2","content":"Present the per-item plan","weight":1,"dependsOn":["T1"]}]}</task_list>'
const REROLL = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Third enhancement task","weight":1,"dependsOn":[]}]}</task_list>'
const plans = (...texts) => {
  let n = 0
  return () => (async function* () {
    yield { type: 'text-delta', text: texts[Math.min(n++, texts.length - 1)] }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}
const loggedUserMsg = (text, kind = 'user') => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind } } })
const contents = (list) => list.map((t) => t.content)
const enhance = (h, text) => h.http('POST', '/plugin/enhance-prompt', { text, sessionId: 's1' })

test('[v1.8.2] a second ✨ on a prompt that was never sent replaces the first plan instead of stacking a second one', async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN, REPLAN) })
  h.addAgent('s1')
  const first = await enhance(h, 'do items 1 to 4')
  assert.deepEqual(contents((await h.get('s1')).json.tasks), ['Create the schema', 'Write the routes'])
  // The user clicks ✨ again on the untouched result: no prompt was sent in between.
  const second = await enhance(h, first.json.enhanced)
  assert.equal(second.status, 200)
  const g = (await h.get('s1')).json
  assert.deepEqual(g.tasks.map((t) => [t.id, t.content, t.dependsOn.join()]), [['T1', 'Recover the four pending items', ''], ['T2', 'Present the per-item plan', 'T1']])
  assert.equal(g.planId, first.json.rev, 'the same plan, re-rolled: its identity is kept')
})

test('[B1] non-user events interleaved between two ✨ do not make an unsent plan look sent', async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN, REPLAN) })
  h.addAgent('s1')
  const first = await enhance(h, 'do items 1 to 4')
  // Session-feed events that are not direct user prompts (and have no source.kind).
  log.push(
    { type: 'todo/write', data: { todos: [T('Model task')] } },
    { type: 'tool/call', data: { callId: 'c1', name: 'read' } },
    { type: 'turn/start', data: { turn: 2 } },
  )
  const second = await enhance(h, first.json.enhanced)
  assert.equal(second.status, 200)
  const g = (await h.get('s1')).json
  assert.equal(g.planId, first.json.rev, 'the unsent plan is still re-rolled')
  assert.deepEqual(contents(g.tasks), ['Recover the four pending items', 'Present the per-item plan'], 'not merged with the superseded plan')
})

test('[v1.8.2] once the enhanced prompt is sent, the next ✨ merges into the plan in play', async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN, REPLAN) })
  h.addAgent('s1')
  await enhance(h, 'do items 1 to 4')
  log.push(loggedUserMsg('Enhanced prompt for doing items 1 to 4')) // sent: the model is working on plan 1
  await enhance(h, 'and also the report')
  const g = (await h.get('s1')).json.tasks
  assert.deepEqual(contents(g), ['Create the schema', 'Write the routes', 'Recover the four pending items', 'Present the per-item plan'])
  assert.deepEqual(g.map((t) => t.dependsOn.join()), ['', 'T1', '', 'T3'])
})

test('[v1.8.2] only prompts the user typed count as sending: notices and the plan inbox do not keep an unsent plan', async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN, REPLAN) })
  h.addAgent('s1')
  await enhance(h, 'do items 1 to 4')
  log.push(loggedUserMsg('reminder', 'notice'), loggedUserMsg('plan', 'enhance-prompt:task-plan'))
  await enhance(h, 'do items 1 to 4')
  assert.deepEqual(contents((await h.get('s1')).json.tasks), ['Recover the four pending items', 'Present the per-item plan'])
})

test("[v1.8.2] superseding drops only the unsent plan: earlier plans, the model's todos and their links stay", async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN, REPLAN, REROLL) })
  h.addAgent('s1')
  todoWrite(h, 's1', [T('Model task', 'in_progress')])
  await enhance(h, 'do items 1 to 4')
  log.push(loggedUserMsg('Enhanced prompt for doing items 1 to 4'))
  await enhance(h, 'and also the report') // merged into the plan in play
  assert.deepEqual(contents((await h.get('s1')).json.todos), ['Model task', 'Create the schema', 'Write the routes', 'Recover the four pending items', 'Present the per-item plan'])
  await enhance(h, 'and also the report') // never sent: supersedes the previous ✨ only
  const g = (await h.get('s1')).json
  assert.deepEqual(contents(g.tasks), ['Create the schema', 'Write the routes', 'Third enhancement task'])
  assert.deepEqual(contents(g.todos), ['Model task', 'Create the schema', 'Write the routes', 'Third enhancement task'])
  assert.equal(g.todos[1].planTaskId, 'T1')
})

test('[v1.8.2] the decision is read from the durable log: it survives a host restart and degrades to merge without one', async () => {
  const log = []
  const h = harness({ sessions: { s1: { snapshotEvents: () => log } }, stream: plans(PLAN) })
  h.addAgent('s1')
  await enhance(h, 'do items 1 to 4')
  h.dispose()
  const h2 = harness({ profile: h.profileDir, sessions: { s1: { snapshotEvents: () => log } }, planText: REPLAN })
  h2.addAgent('s1')
  await enhance(h2, 'do items 1 to 4')
  assert.deepEqual(contents((await h2.get('s1')).json.tasks), ['Recover the four pending items', 'Present the per-item plan'])
  // An older host without session.snapshotEvents: the merge stays (never a wrong replacement).
  const old = harness({ stream: plans(PLAN, REPLAN) })
  old.addAgent('s1')
  await enhance(old, 'do items 1 to 4')
  await enhance(old, 'do items 1 to 4')
  assert.deepEqual(contents((await old.get('s1')).json.tasks), ['Create the schema', 'Write the routes', 'Recover the four pending items', 'Present the per-item plan'])
})

test('[B5] package.json declares the supported DSH and Node ranges', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.3', 'the tested 0.3.0-rc.3 line; excludes DSH versions that ignore route auth')
  assert.equal(pkg.engines.node, '>=20.3', 'AbortSignal.any is used by the host')
  assert.equal(pkg.repository.url, 'git+https://github.com/diegosouzacdv/dsh-enhance-prompt.git',
    'the npm-normalized repository URL, so npm publish --dry-run no longer rewrites it ("npm pkg fix")')
})

test('[v1.8.2] market-index.json follows the format-1 rules the DSH market validates before listing anything', () => {
  // Mirrors the "Index format reference" of dsh-plugin-market-index (format 1): the market
  // rejects the whole index on the first violated rule, so every rule is asserted here offline.
  const index = JSON.parse(fs.readFileSync(new URL('../market-index.json', import.meta.url), 'utf8'))
  const localized = (v) => typeof v === 'string' || (!!v && typeof v === 'object' && typeof v.en === 'string')
  assert.equal(index.format, 1, 'format is 1')
  assert.ok(localized(index.title), 'index title is a LocalizedText')
  const root = index.metadata || {}
  for (const [id, def] of Object.entries(root.sortKeys || {})) {
    assert.ok(localized(def.title), 'sort key ' + id + ' has a LocalizedText title')
    assert.ok(def.order === 'asc' || def.order === 'desc', 'sort key ' + id + ' declares its initial direction (asc | desc)')
  }
  const names = new Set()
  for (const p of index.plugins) {
    assert.ok(typeof p.name === 'string' && !names.has(p.name), 'plugin name is a unique npm package name')
    names.add(p.name)
    if (p.title !== undefined) assert.ok(localized(p.title), p.name + ': title is a LocalizedText')
    if (p.description !== undefined) assert.ok(localized(p.description), p.name + ': description is a LocalizedText')
    if (p.homepage !== undefined) assert.ok(/^https?:\/\//.test(p.homepage), p.name + ': homepage is an absolute http(s) URL')
    if (p.repository !== undefined) assert.equal(typeof p.repository.url, 'string', p.name + ': repository.url is a string')
    assert.ok(Array.isArray(p.versions) && p.versions.length >= 1, p.name + ': at least one version')
    const m = p.metadata || {}
    if (m.category !== undefined) assert.ok(root.categories && root.categories[m.category], p.name + ': category is declared')
    for (const l of m.labels || []) assert.ok(root.labels && root.labels[l], p.name + ': label ' + l + ' is declared')
    for (const [k, v] of Object.entries(m.sortKeys || {})) {
      assert.ok(root.sortKeys && root.sortKeys[k], p.name + ': sort key ' + k + ' is declared')
      assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v)), p.name + ': sort value of ' + k + ' is finite or null')
    }
  }
})

test('[B6] swallowed bookkeeping failures leave an actionable console.warn', async () => {
  const warns = []
  const realWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    // session/event handler: a getter throws while the event is being folded
    const feed = harness()
    feed.addAgent('s1')
    feed.sessionEvent('s1', 'todo/write', { get todos() { throw new Error('feed boom') } })
    assert.ok(warns.some((w) => w.includes('session event handler failed') && w.includes('todo/write') && w.includes('feed boom')))

    // workspace context builder
    const ws = harness()
    ws.addAgent('s1')
    ws.ctx.workingDirectory.get = () => { throw new Error('cwd boom') }
    assert.equal((await ws.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1', detailLevel: 'deep' })).status, 200)
    assert.ok(warns.some((w) => w.includes('workspace context build failed') && w.includes('cwd boom')))

    // conversation context builder
    const conv = harness({ sessions: { s1: { deriveMessages: () => { throw new Error('conv boom') } } } })
    conv.addAgent('s1')
    assert.equal((await conv.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 's1', detailLevel: 'deep' })).status, 200)
    assert.ok(warns.some((w) => w.includes('conversation context build failed') && w.includes('conv boom')))

    // auto-plan inner async catch
    const auto = harness({ stream: () => (async function* () { throw new Error('auto boom') })() })
    auto.addAgent('s1')
    await auto.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
    fakeNow += 6000
    userMsg(auto, 's1', LONG + ' with extra context for the automatic plan')
    await sleep(30)
    assert.ok(warns.some((w) => w.includes('auto plan failed') && w.includes('auto boom')))
  } finally {
    console.warn = realWarn
  }
})

test('[B3-multiprocess] overlapping writers on one profile keep the clear mark and discard stale state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-mp-clear-'))
  const writerA = harness({ profile: dir })
  writerA.addAgent('s1')
  todoWrite(writerA, 's1', [T('Old', 'in_progress')])   // flushes immediately
  const writerB = harness({ profile: dir })              // loads the same file with s1
  writerB.addAgent('s1'); writerB.addAgent('s2')
  await writerA.http('DELETE', '/plugin/enhance-prompt?session=s1') // mark pending in the 500ms debounce
  todoWrite(writerB, 's2', [T('B task')])                // second writer saves immediately, still holding stale s1
  await sleep(650)                                        // writerA's debounced save now merges over writerB's file
  const merged = JSON.parse(fs.readFileSync(path.join(dir, 'enhance-prompt-state.json'), 'utf8'))
  assert.ok(merged.clearedLogs.some(([sid]) => sid === 's1'), 'the mark from writerA survives writerB save')
  assert.equal(merged.todoState.some(([sid]) => sid === 's1'), false, 'writerA did not re-import the stale state from disk')
  writerA.dispose(); writerB.dispose()
  const reader = harness({ profile: dir })
  reader.addAgent('s1'); reader.addAgent('s2')
  assert.equal((await reader.get('s1')).json.planId, null, 'restart drops the stale state covered by the mark')
  assert.deepEqual((await reader.get('s2')).json.rows.map((r) => r.content), ['B task'])
  reader.dispose()
})

test('[B3-multiprocess] a real second OS process writes the same profile and its entry survives the parent merge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-mp-os-'))
  const writer = harness({ profile: dir })
  writer.addAgent('s1')
  todoWrite(writer, 's1', [T('Parent task', 'in_progress')]) // immediate flush
  const helper = fileURLToPath(new URL('./helpers/state-child.mjs', import.meta.url))
  const root = fileURLToPath(new URL('..', import.meta.url))
  const child = spawnSync(process.execPath, ['--import', './test/shims/register.mjs', helper, dir, 's2', 'Child task'], { cwd: root, encoding: 'utf8', timeout: 60000 })
  assert.equal(child.status, 0, 'child exit: ' + child.status + '\n' + child.stderr)
  const out = JSON.parse(child.stdout.trim().split(/\r?\n/).pop())
  assert.notEqual(out.childPid, process.pid, 'the write came from a different OS process')
  assert.equal(out.session, 's2')
  assert.deepEqual(out.rows, ['Child task'], 'the child process saved its own session')
  // The child's write is on disk; the still-running parent has not restarted and
  // still holds only its own in-memory map until its next GET reads the file.
  const live = await writer.get('s2')
  assert.deepEqual(live.json.rows.map((r) => r.content), ['Child task'],
    'the parent sees the child OS process write on its next GET, in memory, with no restart')
  let saved = JSON.parse(fs.readFileSync(path.join(dir, 'enhance-prompt-state.json'), 'utf8'))
  assert.ok(saved.todoState.some(([sid]) => sid === 's2'), 'child state is on disk before the parent saves again')
  todoWrite(writer, 's1', [T('Parent task', 'completed')]) // parent saves: must merge the child's entry, not drop it
  saved = JSON.parse(fs.readFileSync(path.join(dir, 'enhance-prompt-state.json'), 'utf8'))
  assert.deepEqual(saved.todoState.map(([sid]) => sid).sort(), ['s1', 's2'], 'cross-process merge kept both sessions')
  writer.dispose()
  const reader = harness({ profile: dir })
  reader.addAgent('s1'); reader.addAgent('s2')
  assert.deepEqual((await reader.get('s1')).json.rows.map((r) => [r.content, r.status]), [['Parent task', 'completed']])
  assert.deepEqual((await reader.get('s2')).json.rows.map((r) => r.content), ['Child task'])
  reader.dispose()
})

test('[B3-guard] a rewritten session log invalidates the clear watermark (fail closed) and a live write recovers', async () => {
  const events = [{ type: 'todo/write', data: { todos: [T('Old', 'in_progress')] } }]
  const h = harness({ sessions: { root: { snapshotEvents: () => events } } })
  h.addAgent('root')
  await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  h.dispose()
  events[0] = { type: 'todo/write', data: { todos: [T('Rewritten', 'in_progress')] } }
  const h2 = harness({ profile: h.profileDir, sessions: { root: { snapshotEvents: () => events } } })
  h2.addAgent('root')
  const realWarn = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    assert.equal((await h2.get('root')).json.planId, null, 'a compacted/rewritten log is not trusted')
    assert.ok(warns.some((w) => w.includes('clear watermark invalidated by a rewritten session log')))
    todoWrite(h2, 'root', [T('Fresh', 'in_progress')])
    assert.deepEqual((await h2.get('root')).json.rows.map((r) => r.content), ['Fresh'], 'a live write still recovers')
  } finally {
    console.warn = realWarn
  }
})

test('[B3-guard] a pre-digest clear mark fails closed with the documented warning and a live write recovers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-clear-nodigest-'))
  const now = Date.now()
  fs.writeFileSync(path.join(dir, 'enhance-prompt-state.json'), JSON.stringify({
    version: 1, todoState: [], taskPlanPrefs: [], subagentLinks: [], usageStats: [],
    clearedLogs: [['root', { at: now, watermark: 1 }]], // old mark: no digest
  }))
  const events = [{ type: 'todo/write', data: { todos: [T('Old', 'in_progress')] } }]
  const h = harness({ profile: dir, sessions: { root: { snapshotEvents: () => events } } })
  h.addAgent('root')
  const realWarn = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    assert.equal((await h.get('root')).json.planId, null, 'an old mark without a digest is not trusted')
    assert.ok(warns.some((w) => w.includes('clear watermark invalidated by a rewritten session log')), 'the documented warning is emitted')
    todoWrite(h, 'root', [T('Fresh', 'in_progress')])
    assert.deepEqual((await h.get('root')).json.rows.map((r) => r.content), ['Fresh'], 'a live todo/write still recovers')
  } finally {
    console.warn = realWarn
  }
})

test('[B3-live-sync] a GET adopts a newer write from another instance on the same profile without a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-live-sync-'))
  const a = harness({ profile: dir })
  a.addAgent('s1')
  todoWrite(a, 's1', [T('From A', 'in_progress')])       // immediate flush
  const b = harness({ profile: dir })
  b.addAgent('s1')                                        // loads the file at apply time
  todoWrite(b, 's1', [T('From B', 'completed')])          // newer stamp, saved to the shared file
  const seen = await a.get('s1')
  assert.deepEqual(seen.json.rows.map((r) => [r.content, r.status]), [['From B', 'completed']],
    'A sees the B write on its next GET, in memory, with no restart')
  a.dispose()
  b.dispose()
})

test('[B3-live-sync] another instance\'s Clear is seen on the next GET, and a newer write from it ends the clear', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-live-clear-'))
  const a = harness({ profile: dir })
  a.addAgent('s1')
  todoWrite(a, 's1', [T('Before', 'in_progress')])
  const b = harness({ profile: dir })
  b.addAgent('s1')                                        // has the Before rows in memory
  await a.http('DELETE', '/plugin/enhance-prompt?session=s1')
  await sleep(650)                                        // A's debounced save lands
  const cleared = await b.get('s1')
  assert.equal(cleared.json.planId, null, 'B drops its stale rows after the other instance cleared the session')
  assert.deepEqual(cleared.json.rows, [])
  todoWrite(b, 's1', [T('Reborn', 'in_progress')])       // newer than the clear mark: consumes it, flushes
  const seen = await a.get('s1')
  assert.deepEqual(seen.json.rows.map((r) => r.content), ['Reborn'],
    'A adopts a write newer than its own clear mark instead of staying empty')
  a.dispose()
  b.dispose()
})

test('[B3-guard] a DSH-style compaction appends surface replacements and keeps the raw clear watermark valid', async () => {
  // Shape taken from DSH 0.3.0-rc.3 dsh-compaction-basic: compaction/start, a log-only
  // compaction/summary, a user/message checkpoint with surfaceOp replace, compaction/end.
  // The raw events stay in the log; the prefix the digest covers is never rewritten.
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { content: 'hi' } },
    { type: 'todo/write', seq: 1, time: 2, data: { todos: [T('Old', 'in_progress')] } },
  ]
  const h = harness({ sessions: { root: { snapshotEvents: () => events } } })
  h.addAgent('root')
  await h.http('DELETE', '/plugin/enhance-prompt?session=root')
  h.dispose()
  events.push(
    { type: 'compaction/start', seq: 2, time: 3, data: {} },
    { type: 'compaction/summary', seq: 3, time: 4, data: {} },
    { type: 'user/message', seq: 4, time: 5, data: { content: [{ type: 'text', text: 'summary' }] }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
    { type: 'compaction/end', seq: 5, time: 6, data: {} },
  )
  const h2 = harness({ profile: h.profileDir, sessions: { root: { snapshotEvents: () => events } } })
  h2.addAgent('root')
  assert.equal((await h2.get('root')).json.planId, null,
    'the cleared todo/write is still below the watermark after DSH compaction appended to the log')
  events.push({ type: 'todo/write', seq: 6, time: 7, data: { todos: [T('Fresh', 'in_progress')] } })
  assert.deepEqual((await h2.get('root')).json.rows.map((r) => r.content), ['Fresh'])
  h2.dispose()
})

test('[C3] an auto plan still in flight at dispose does not write a plan after unload', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = harness({ stream: () => (async function* () {
    await gate
    yield { type: 'text-delta', text: PLAN }
    yield { type: 'finish' }
  })() })
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  fakeNow += 6000
  userMsg(h, 's1', LONG + ' with extra context for the automatic plan')
  await sleep(10)
  h.dispose()
  release()
  await sleep(20)
  const saved = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8'))
  assert.equal(saved.todoState.some(([sid]) => sid === 's1'), false, 'no plan was persisted after dispose')
})

test('[C2] a transient session-log failure is retried on the next GET', async () => {
  const events = [{ type: 'todo/write', data: { todos: [T('Recovered', 'in_progress')] } }]
  let reads = 0
  const h = harness({ sessions: { s1: { snapshotEvents: () => { reads++; if (reads === 1) throw new Error('cold log'); return events } } } })
  h.addAgent('s1')
  const realWarn = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    assert.equal((await h.get('s1')).json.planId, null, 'first GET: the log is not readable yet')
    assert.ok(warns.some((w) => w.includes('session log read failed')))
    const second = await h.get('s1')
    assert.deepEqual(second.json.rows.map((r) => r.content), ['Recovered'], 'the next GET retries and reconciles')
    assert.equal(reads, 2)
  } finally {
    console.warn = realWarn
  }
})

test('turn/end (completed) marks an unfinished Task Plan stale; a new todo_write clears it', async () => {
  const h = harness()
  h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  assert.equal((await h.get('s1')).json.stale, false, 'no state: fresh')
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })

  // Plan-only state (todos === null) and completed-only lists are never "stale".
  const planOnly = harness()
  planOnly.addAgent('p1')
  await planOnly.http('POST', '/plugin/enhance-prompt', { text: 'build the api please', sessionId: 'p1' })
  planOnly.sessionEvent('p1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal((await planOnly.get('p1')).json.stale, false)
  todoWrite(h, 's1', [T('Done', 'completed')])
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal((await h.get('s1')).json.stale, false, 'completed-only list stays fresh')

  // Other reasons (error, abort, timeout, missing reason) are not proof of a stale list.
  todoWrite(h, 's1', [T('Open', 'in_progress'), T('Later')])
  const fresh = (await h.get('s1')).json
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'error' } })
  h.sessionEvent('s1', 'turn/end', {})
  assert.equal((await h.get('s1')).json.stale, false, 'only completed turns mark stale')

  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  const stale = (await h.get('s1')).json
  assert.equal(stale.stale, true)
  assert.ok(stale.staleAt > 0)
  assert.notEqual(stale.stamp, fresh.stamp, 'staleAt changes the tree stamp')
  const saved = new Map(JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8')).todoState).get('s1')
  assert.equal(saved.staleWriteAt, fresh.updatedAt, 'staleWriteAt references the last todo/write stamp')
  assert.equal(saved.staleNudgedAt, 0)
  assert.equal(saved.todoRev, 2, 'todoRev increments once per todo/write')
  const unchanged = await h.get('s1', '&since=' + encodeURIComponent(stale.stamp))
  assert.equal(unchanged.json.unchanged, true)
  assert.equal(unchanged.json.stale, true, 'unchanged answers still carry stale')

  todoWrite(h, 's1', [T('Open', 'completed'), T('Later', 'completed')])
  const cleared = (await h.get('s1')).json
  assert.equal(cleared.stale, false, 'a new committed todo/write clears stale')
  assert.equal(cleared.staleAt, 0)
  const saved2 = new Map(JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8')).todoState).get('s1')
  assert.equal(saved2.staleAt, 0)
  assert.equal(saved2.staleWriteAt, 0)
  assert.equal(saved2.staleNudgedAt, 0)
  assert.equal(saved2.todoRev, 3)
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal((await h.get('s1')).json.stale, false, 'completed list after clear stays fresh')
})

test('the stale reminder in systemPrompt.context is injected once per stale state and re-armed by a new completed turn', async () => {
  const h = harness()
  h.addAgent('s1')
  const text = () => h.getContext().text({ agent: { session: { id: 's1' } } })
  todoWrite(h, 's1', [T('Open', 'in_progress')])
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(text(), '', 'Task Plan toggle OFF: no context reminder')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })

  assert.match(text(), /^The Task Plan still has unfinished items after the last turn — reconcile with todo_write before continuing\.$/)
  assert.equal(text(), '', 'second assembly in the same stale state does not repeat')
  assert.equal((await h.get('s1')).json.stale, true, 'the nudge does not clear stale')

  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.match(text(), /still has unfinished items/, 'a new completed turn re-arms the nudge once')
  assert.equal(text(), '')

  todoWrite(h, 's1', [T('Open', 'completed')])
  assert.equal((await h.get('s1')).json.stale, false)
  assert.equal(text(), '', 'a new todo/write clears both stale and its nudge flag')
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(text(), '', 'finished list: no reminder')
})

test('complete persona receives the stale reminder via agent.inject once per stale state', async () => {
  const h = harness()
  h.addAgent('s1')
  sysMsg(h, 's1', true)
  todoWrite(h, 's1', [T('Open', 'in_progress')])
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(h.injected.length, 0, 'Task Plan toggle OFF: complete persona gets no injection')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })

  sysMsg(h, 's1', true)
  assert.equal(h.injected.length, 1)
  assert.equal(h.injected[0][0], 's1')
  assert.match(textOf(h.injected[0][1]), /still has unfinished items/)
  assert.equal(h.injected[0][1].role, 'user')
  assert.equal(h.injected[0][1].source.kind, 'enhance-prompt:task-plan')
  assert.equal(h.injected[0][1].source.form, 'notice')
  sysMsg(h, 's1', true)
  assert.equal(h.injected.length, 1, 'one injection per stale state')

  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(h.injected.length, 2, 'a new completed turn re-arms the complete-persona nudge')
  todoWrite(h, 's1', [T('Open', 'completed')])
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(h.injected.length, 2, 'finished list: no injection')
  todoWrite(h, 's1', [T('Open 2', 'in_progress')])
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal(h.injected.length, 3)
})

test('complete-persona stale nudge tolerates missing/throwing inbox and does not mark it as delivered', async () => {
  const h = harness()
  const agent = h.addAgent('s1')
  await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 's1', taskPlan: true })
  sysMsg(h, 's1', true)
  const realInject = agent.inject
  const realWarn = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    todoWrite(h, 's1', [T('Open', 'in_progress')])
    agent.inject = undefined
    h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
    assert.equal(h.injected.length, 0, 'no inject function: no crash, not marked as delivered')
    agent.inject = () => { throw new Error('inbox boom') }
    sysMsg(h, 's1', true)
    assert.match(warns.join('\n'), /stale reminder injection failed: inbox boom/)
    assert.equal(h.injected.length, 0)
    agent.inject = realInject
    sysMsg(h, 's1', true)
    assert.equal(h.injected.length, 1, 'the still-unmarked stale state retries successfully')
  } finally {
    console.warn = realWarn
    agent.inject = realInject
  }
})

test('treeStamp carries a child staleAt/todoRev forward to the root panel', async () => {
  const h = harness()
  h.addAgent('root'); h.addAgent('kid')
  todoWrite(h, 'root', [T('Root', 'completed')])
  h.emit('subagent/start', { id: 'kid', parentSessionId: 'root', provider: 'spawn' })
  const before = (await h.get('root')).json
  todoWrite(h, 'kid', [T('Kid open', 'in_progress')])
  todoWrite(h, 'kid', [T('Kid open', 'in_progress'), T('Kid later')])
  h.sessionEvent('kid', 'turn/end', { reason: { kind: 'completed' } })
  const after = (await h.get('root')).json
  assert.equal(after.stale, false, 'the stale flag is for the session that received turn/end')
  assert.notEqual(after.stamp, before.stamp, 'a stale child changes the root tree stamp')
})

test('staleWriteAt falls back to 0 for a legacy in-memory state without updatedAt', async () => {
  const h = harness()
  h.addAgent('s1')
  const savedNow = Date.now
  try {
    Date.now = () => 0
    todoWrite(h, 's1', [T('Legacy open', 'in_progress')])
  } finally {
    Date.now = savedNow
  }
  h.sessionEvent('s1', 'turn/end', { reason: { kind: 'completed' } })
  assert.equal((await h.get('s1')).json.stale, true)
  const saved = new Map(JSON.parse(fs.readFileSync(path.join(h.profileDir, 'enhance-prompt-state.json'), 'utf8')).todoState).get('s1')
  assert.equal(saved.staleWriteAt, 0)
  assert.ok(saved.staleAt > 0)
})

test('GET running follows agent.status and the tree stamp changes when it flips', async () => {
  const h = harness()
  const agent = h.addAgent('s1')
  agent.status = 'idle'
  todoWrite(h, 's1', [T('Work', 'in_progress')])
  const idle = (await h.get('s1')).json
  assert.equal(idle.running, false)

  agent.status = 'running'
  const active = (await h.get('s1', '&since=' + encodeURIComponent(idle.stamp))).json
  assert.equal(active.unchanged, undefined, 'running flips the stamp even without a todo/write')
  assert.equal(active.running, true)
  const unchanged = (await h.get('s1', '&since=' + encodeURIComponent(active.stamp))).json
  assert.equal(unchanged.unchanged, true)
  assert.equal(unchanged.running, true, 'unchanged answers keep the running flag')

  agent.status = 'idle'
  const back = (await h.get('s1', '&since=' + encodeURIComponent(active.stamp))).json
  assert.equal(back.unchanged, undefined)
  assert.equal(back.running, false)
})

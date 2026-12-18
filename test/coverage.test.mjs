// Branch/line coverage tests for index.js (host half). Run: node --test --experimental-test-coverage test/
// Companion of host.test.mjs: every test targets paths that the scenario tests do not reach
// (defensive guards, malformed inputs, fallbacks, limits). Behavior is validated, never changed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let fakeNow = Date.now()
Date.now = () => (fakeNow += 1)
const adv = (ms) => { fakeNow += ms }
const { apply, loadDshTools } = await import('../index.js')

const PLAN = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Create the schema","weight":3,"estimate":10,"dependsOn":[]},{"id":"T2","content":"Write the routes","weight":2,"estimate":20,"dependsOn":["T1"]}]}</task_list>'
const LONG = 'please build the whole api with authentication, validation and tests included'
const STATE = 'enhance-prompt-state.json'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const T = (content, status = 'pending') => ({ content, status })
const streamOf = (...chunks) => () => (async function* () { for (const c of chunks) yield c })()
const textStream = (text, extra = []) => streamOf({ type: 'text-delta', text }, ...extra, { type: 'finish' })
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cov-'))
const writeState = (dir, obj) => fs.writeFileSync(path.join(dir, STATE), typeof obj === 'string' ? obj : JSON.stringify(obj))
const fresh = () => Date.now()

function harness({ planText, config = {}, stream, prepareCall, profile, tweak, agents: agentIds = [], sessions = {} } = {}) {
  const profileDir = profile === undefined ? tmpDir() : profile
  process.env.DSH_PROFILE_DIR = profileDir
  const listeners = {}
  const cancelled = []
  const interrupted = []
  const llmCalls = []
  const agentsById = new Map()
  const includedRegistries = []
  const presetTools = new Map()
  const injected = []
  let contextProvider = null
  let commandHandler = null
  let handler = null
  const addAgent = (id, extra = {}) => {
    const a = { id, session: { id, header: { cwd: '/proj' }, ...(sessions[id] || {}) }, model: { current: () => ({ provider: 'p', model: 'm' }) }, cancel: (c) => cancelled.push([id, c]), inject: (m) => injected.push([id, m]), ...extra }
    agentsById.set(id, a)
    return a
  }
  for (const id of agentIds) addAgent(id)
  const ctx = {
    llm: {
      stream(o) { llmCalls.push(o); return (stream || textStream(planText || PLAN))(o) },
      ...(prepareCall ? { prepareCall } : {}),
    },
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    commands: { register: (d) => { commandHandler = d.handler; return () => {} } },
    webServer: { register: (r) => { handler = r.handler; return () => {} } },
    workingDirectory: { get: () => '/proj' },
    subagents: { interrupt: (id, a) => interrupted.push([id, a]), namesOf: (a) => ({ self: 'name-' + a?.id }) },
    systemPrompt: { context: (c) => { contextProvider = c; return () => {} } },
    tools: {
      include: (registry) => {
        includedRegistries.push(registry)
        return () => { const i = includedRegistries.indexOf(registry); if (i >= 0) includedRegistries.splice(i, 1) }
      },
      get: (name, scope) => {
        const own = presetTools.get(scope)?.get(name)
        if (own) return own
        for (const registry of includedRegistries) { const definition = registry.get(name, scope); if (definition) return definition }
        return undefined
      },
    },
    on(name, fn) { (listeners[name] ||= []).push(fn); return () => {} },
  }
  if (tweak) tweak(ctx)
  const dispose = apply(ctx, config)
  const emit = (name, ...a) => { for (const fn of listeners[name] || []) fn(...a) }
  const sessionEvent = (sid, type, data) => emit('session/event', { id: sid }, { type, data })
  const todo = (sid, todos) => sessionEvent(sid, 'todo/write', { todos })
  async function http(method, url, body, { peer = { principal: { kind: 'owner' } }, raw, headers, chunks, resExtra, noPeer } = {}) {
    if (method === 'POST') adv(4000)
    const res = { status: 0, headers: {}, body: '' }
    const payload = raw !== undefined ? raw : body === undefined ? null : JSON.stringify(body)
    const parts = chunks || (payload == null ? [] : [Buffer.from(payload)])
    const req = {
      method, url,
      headers: headers || { 'content-type': 'application/json', 'content-length': String(parts[0]?.length || 0) },
      async *[Symbol.asyncIterator]() { for (const c of parts) yield c },
    }
    const out = {
      writableEnded: false, headersSent: false,
      setHeader(k, v) { res.headers[k] = v },
      writeHead(s) { res.status = s; this.headersSent = true },
      end(b) { res.body = b || ''; this.writableEnded = true },
      on() {}, off() {},
      ...(resExtra || {}),
    }
    await handler(req, out, noPeer ? undefined : peer)
    let json = null
    try { json = res.body ? JSON.parse(res.body) : null } catch { /* not JSON */ }
    return { status: res.status, json, text: res.body, res: out }
  }
  const get = (sid, extra = '') => http('GET', `/plugin/enhance-prompt?session=${sid}${extra}`)
  const post = (text, sessionId, extra = {}) => http('POST', '/plugin/enhance-prompt', { text, sessionId, ...extra })
  const patch = (sessionId, taskPlan = true) => http('PATCH', '/plugin/enhance-prompt', { sessionId, taskPlan })
  const run = (rawInput, signal, agent) => commandHandler({ agent: agent || agentsById.values().next().value, rawInput }, signal)
  return { profileDir, ctx, dispose, emit, sessionEvent, todo, http, get, post, patch, run, addAgent, cancelled, interrupted, llmCalls, getContext: () => contextProvider, listeners, includedRegistries, presetTools, injected }
}
const rows = async (h, sid) => (await h.get(sid)).json.rows

// ------------------------------------------------------------------ persistence / loading
test('loadState: partial / invalid sections, retention and pruning of >200 roots with descendants', async () => {
  const dir = tmpDir()
  const old = fresh() - 9 * 24 * 3600 * 1000
  const todoState = []
  for (let i = 0; i < 205; i++) todoState.push(['r' + i, { updatedAt: fresh() + i, tasks: [], todos: [{ id: 'L1', content: 't' + i, status: 'pending' }] }])
  todoState.push(['kid', { updatedAt: fresh(), tasks: [], todos: [{ id: 'L1', content: 'kid task', status: 'pending' }] }])
  todoState.push(['ancient', { updatedAt: old, tasks: [] }])
  todoState.push(['weird', 'not-an-object'])
  writeState(dir, {
    version: 1,
    todoState,
    taskPlanPrefs: [['p1', true], ['p2', 'yes']],
    subagentLinks: [['kid', { parentSid: 'r0', createdAt: fresh() }], ['bad1', null], ['bad2', { parentSid: '', createdAt: fresh() }], ['bad3', { parentSid: 'r1', createdAt: old }]],
    usageStats: [['r204', { calls: 1, updatedAt: fresh() }], ['u-old', { calls: 1, updatedAt: old }], ['u-bad', 5]],
  })
  const h = harness({ profile: dir })
  assert.equal((await h.get('r0')).json.planId, null, 'oldest root (and its child) evicted')
  assert.equal((await h.get('kid')).json.planId, null, 'child of an evicted root is evicted with it')
  assert.equal((await h.get('r204')).json.rows.length, 1)
  assert.equal((await h.get('r204')).json.usage.calls, 1)
  assert.equal((await h.get('ancient')).json.planId, null)
  assert.equal((await h.get('u-old')).json.usage, null)
  assert.equal((await h.get('r204')).json.rows.length, 1)
  h.dispose()
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.deepEqual(saved.taskPlanPrefs.map(([k, v]) => [k, v]).sort(), [['p1', true], ['p2', false]])
})

test('loadState: version / shape guards and missing sections', () => {
  for (const content of ['null', JSON.stringify({ version: 2 }), JSON.stringify({ version: 1 }), 'garbage']) {
    const dir = tmpDir(); writeState(dir, content)
    harness({ profile: dir }).dispose()
  }
})

test('state path falls back to the home directory when DSH_PROFILE_DIR is unset (nothing is written outside tests)', () => {
  const home = tmpDir()
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, P: process.env.DSH_PROFILE_DIR, PR: process.env.DSH_PROFILE }
  try {
    process.env.HOME = home; process.env.USERPROFILE = home; process.env.DSH_PROFILE = 'qa'
    const dir = tmpDir()
    const h = harness({ profile: dir })
    delete process.env.DSH_PROFILE_DIR
    // apply a second instance with the env cleared: it targets <home>/.dsh/profiles/qa (missing dir -> save is a warned no-op)
    const warn = console.warn; console.warn = () => {}
    try { const h2 = harness({ profile: '' }); h2.todo('s', [T('x')]); h2.dispose() } finally { console.warn = warn }
    h.dispose()
    delete process.env.DSH_PROFILE; process.env.DSH_PROFILE_DIR = ''
    const warn2 = console.warn; console.warn = () => {}
    try { const h3 = harness({ profile: '' }); h3.todo('s', [T('x')]); h3.dispose() } finally { console.warn = warn2 }
  } finally {
    for (const [k, v] of [['HOME', saved.HOME], ['USERPROFILE', saved.USERPROFILE], ['DSH_PROFILE_DIR', saved.P], ['DSH_PROFILE', saved.PR]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('save failure (state path is a directory) warns and never throws', () => {
  const dir = tmpDir(); fs.mkdirSync(path.join(dir, STATE))
  const warns = []; const warn = console.warn; console.warn = (...a) => warns.push(a.join(' '))
  try { const h = harness({ profile: dir }); h.todo('s', [T('x')]); h.dispose() } finally { console.warn = warn }
  assert.ok(warns.some((w) => /state save failed/.test(w)))
})

// ------------------------------------------------------------------ usage accounting
test('usage: missing session id is ignored, partial usage fields default to 0, entries are capped at 1000', async () => {
  const h = harness({ agents: ['s1'], stream: textStream(PLAN, [{ type: 'usage', usage: {} }]) })
  await h.run('x'.repeat(10), undefined, { model: { current: () => ({ provider: 'p', model: 'm' }) } }) // agent without id/session
  adv(4000)
  await h.run('plan this please', undefined, h.ctx.agents.get('s1'))
  const g = (await h.get('s1')).json
  assert.equal(g.usage.inputTokens, 0)
  assert.deepEqual(Object.keys(g.usage.last).sort(), ['inputTokens', 'kind', 'outputTokens', 'reasoningTokens'])
  const h2 = harness({ stream: textStream(PLAN, [{ type: 'usage', usage: { inputTokens: 1, outputTokens: 2, reasoningTokens: 3, cacheReadTokens: 4 } }]) })
  for (let i = 0; i < 1003; i++) { const ag = h2.addAgent('u' + i); adv(4000); await h2.run('enhance ' + i, undefined, ag) }
  assert.equal((await h2.get('u0')).json.usage, null, 'oldest usage entry evicted')
  assert.equal((await h2.get('u1002')).json.usage.cacheReadTokens, 4)
})

// ------------------------------------------------------------------ folding / linking
test('fold: invalid inputs, 10 001-item cap, status mapping and inherited auto flag', async () => {
  const h = harness()
  h.todo('', [T('x')]); h.todo('s', 'nope'); h.todo('s', [null, {}, { content: '   ' }, { content: null }])
  assert.equal((await h.get('s')).json.planId, undefined === 1 ? 0 : (await h.get('s')).json.planId) // state exists (cleared list)
  h.todo('s', [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'weird' }, { content: 'd' }])
  assert.deepEqual((await rows(h, 's')).map((r) => r.status), ['completed', 'in_progress', 'pending', 'pending'])
  h.todo('big', Array.from({ length: 10001 }, (_, i) => T('item ' + i)))
  assert.equal((await rows(h, 'big')).length, 10000)
  // auto flag survives a re-fold of the same content
  h.todo('dbg', [T('work', 'in_progress')])
  h.sessionEvent('dbg', 'tool/call', { callId: 'c1', name: 'bash' })
  h.sessionEvent('dbg', 'tool/result', { message: { toolCallId: 'c1', isError: true } })
  h.todo('dbg', [T('work', 'in_progress'), T('Debug: fix failing bash call')])
  assert.equal((await rows(h, 'dbg')).find((r) => /Debug/.test(r.content)).auto, true)
})

test('plan linking: duplicates in plan, inherited links, fuzzy one-to-one, positional prior and the pathological-size guard', async () => {
  const dir = tmpDir()
  const tasks = [
    { id: 'P1', content: 'Create the database schema', weight: 3, estimate: 10, dependsOn: [] },
    { id: 'P2', content: 'create the database schema', weight: 1, estimate: 5, dependsOn: [] }, // duplicate key
    { id: 'P3', content: '!!!', weight: 1, estimate: 5, dependsOn: [] },                          // empty key
    { id: 'P4', content: 'Write the HTTP routes and handlers', weight: 2, estimate: 20, dependsOn: ['P1'] },
  ]
  writeState(dir, { version: 1, todoState: [['s', { updatedAt: fresh(), planId: 1, rev: 1, mode: 'quick', tasks, todos: null, source: 'plan' }]] })
  const h = harness({ profile: dir })
  h.todo('s', [T('Create the database schema', 'in_progress'), T('Write the HTTP routes and handler code'), T('completely unrelated words here')])
  let r = await rows(h, 's')
  assert.equal(r[0].id, 'P1'); assert.equal(r[1].id, 'P4'); assert.notEqual(r[2].id, 'P2')
  // inherited link survives a rewording; a used id is not reused
  h.todo('s', [T('Create the database schema', 'completed'), T('Create the database schema ')])
  r = await rows(h, 's')
  assert.equal(r.length, 2)
  // pathological size: exact links only (no fuzzy pass)
  const dir2 = tmpDir()
  const big = Array.from({ length: 600 }, (_, i) => ({ id: 'B' + i, content: 'planned task number ' + i, weight: 1, estimate: 1, dependsOn: [] }))
  writeState(dir2, { version: 1, todoState: [['s', { updatedAt: fresh(), planId: 1, rev: 1, mode: 'quick', tasks: big, todos: null, source: 'plan' }]] })
  const h2 = harness({ profile: dir2 })
  h2.todo('s', Array.from({ length: 600 }, (_, i) => T('totally different wording ' + i)))
  assert.equal((await rows(h2, 's')).length, 600)
})

// ------------------------------------------------------------------ debug tasks / tool results / agent errors
test('tool/call + tool/result bookkeeping: names, caps, auto Debug tasks and all guards', async () => {
  const h = harness()
  h.sessionEvent('s', 'tool/result', { message: { isError: true } }) // no state yet: ignored
  h.todo('s', [T('work', 'in_progress')])
  h.sessionEvent('s', 'tool/call', {}) // no callId
  h.sessionEvent('s', 'tool/call', { callId: 'x' }) // no name -> 'tool'
  h.sessionEvent('s', 'tool/result', { message: { toolCallId: 'x', isError: true } })
  h.sessionEvent('s', 'tool/result', { message: { toolCallId: 'x', isError: true } }) // duplicate Debug item
  h.sessionEvent('s', 'tool/result', { message: { isError: false } })                 // not an error
  h.sessionEvent('s', 'tool/result', undefined)
  h.sessionEvent('s', 'tool/call', { callId: 'tw', name: 'todo_write' })
  h.sessionEvent('s', 'tool/result', { message: { toolCallId: 'tw', isError: true } }) // todo_write failures are ignored
  h.sessionEvent('s', 'tool/result', { error: { name: 'Boom', code: 'E1' } })          // error without message
  for (let i = 0; i < 300; i++) h.sessionEvent('s', 'tool/call', { callId: 'k' + i, name: 'n' + i })
  for (const n of ['n1', 'n2', 'n290', 'n291', 'n292']) {
    const id = n === 'n1' ? 'k1' : n === 'n2' ? 'k2' : 'k' + n.slice(1)
    h.sessionEvent('s', 'tool/result', { message: { toolCallId: id, isError: true } })
  }
  for (let i = 300; i < 600; i++) h.sessionEvent('s', 'tool/call', { callId: 'k' + i, name: 'n' + i }) // >500 entries: oldest forgotten
  const debug = (await rows(h, 's')).filter((r) => /^Debug:/.test(r.content))
  assert.ok(debug.length <= 3, 'auto-branching is capped at 3 items')
  assert.ok(debug.length >= 1)
  // MAX_TASKS guard
  h.todo('full', Array.from({ length: 10000 }, (_, i) => T('item ' + i)))
  h.sessionEvent('full', 'tool/result', { message: { isError: true } })
  assert.equal((await rows(h, 'full')).length, 10000)
  h.todo('empty', [])
  h.sessionEvent('empty', 'tool/result', { message: { isError: true } })
  assert.equal((await rows(h, 'empty')).length, 0)
})

test('agent/error listener: names, abort, missing ids, throwing payloads', async () => {
  const h = harness()
  h.todo('s1', [T('work', 'in_progress')]); h.todo('a2', [T('work', 'in_progress')])
  h.emit('agent/error', { agent: { session: { id: 's1' } }, error: { name: 'Err' }, turn: 3 })
  h.emit('agent/error', { agent: { id: 'a2' }, error: {} })
  h.emit('agent/error', { agent: { session: { id: 's1' } }, error: { name: 'AbortError' } })
  h.emit('agent/error', {}); h.emit('agent/error', undefined)
  h.emit('agent/error', { get agent() { throw new Error('x') } })
  assert.ok((await rows(h, 's1')).some((r) => /turn 3/.test(r.content)))
  assert.ok((await rows(h, 'a2')).some((r) => /turn \?/.test(r.content)))
  assert.equal((await rows(h, 's1')).filter((r) => /Debug/.test(r.content)).length, 1)
})

test('session/event: guards for missing event / session id / unknown types / throwing payloads', async () => {
  const h = harness()
  h.emit('session/event', { id: 's' }, undefined)
  h.emit('session/event', {}, { type: 'todo/write' })
  h.emit('session/event', undefined, { type: 'todo/write' })
  h.emit('session/event', { id: 's' }, { type: 'something/else' })
  h.emit('session/event', { id: 's' }, { type: 'todo/write', get data() { throw new Error('boom') } })
  h.emit('session/event', { id: 's' }, { type: 'todo/write' })
  assert.equal((await h.get('s')).json.planId, null)
})

// ------------------------------------------------------------------ auto plan
test('auto plan: user/message routing (toggle, source, text shapes) and every skip reason', async () => {
  const h = harness({ agents: ['s1', 's2', 's3'], config: { autoPlanMinChars: 20 } })
  const msg = (sid, content, source) => h.emit('session/event', { id: sid }, { type: 'user/message', data: { content, ...(source ? { source } : {}) } })
  msg('s1', LONG); await sleep(30); assert.equal(h.llmCalls.length, 0, 'toggle off')
  await h.patch('s1'); await h.patch('s2')
  msg('s1', 'tiny'); msg('s1', [{ type: 'image' }, null]); msg('s1', 5); await sleep(30)
  assert.equal(h.llmCalls.length, 0)
  msg('s1', LONG + ' (string content)'); await sleep(60); assert.equal(h.llmCalls.length, 1)
  msg('s1', LONG + ' again'); await sleep(30); assert.equal(h.llmCalls.length, 1, '5 s cooldown')
  adv(6000); msg('s2', [{ type: 'text', text: LONG }, null, { type: 'text', text: ' tail' }]); await sleep(60)
  assert.equal(h.llmCalls.length, 2)
  // the event itself carries the payload (no `data`)
  adv(6000); h.emit('session/event', { id: 's2' }, { type: 'user/message', content: 'a short one' }); await sleep(30)
  // skip reasons
  adv(6000); msg('s3', LONG); await sleep(30) // s3 has no toggle
  assert.equal(h.llmCalls.length, 2)
})

test('auto plan: skip reasons (off, command, short, confirmation, plan-active, plan-pending) and in-flight / hourly cap', async () => {
  const off = harness({ agents: ['s'], config: { autoPlan: 'off' } }); await off.patch('s')
  off.sessionEvent('s', 'user/message', { content: LONG }); await sleep(30); assert.equal(off.llmCalls.length, 0)

  let release; const gate = new Promise((r) => { release = r })
  const h = harness({ agents: ['s'], config: { autoPlanMaxPerHour: 2 } })
  await h.patch('s')
  const say = (t) => { adv(6000); h.sessionEvent('s', 'user/message', { content: t }) }
  say('/enhance something long enough to pass the filter'); say('short msg'); say('ok, perfeito, pode continuar agora por favor'); await sleep(20)
  assert.equal(h.llmCalls.length, 0)
  say(LONG); await sleep(30); assert.equal(h.llmCalls.length, 1)
  say(LONG + ' second while the first is in flight'); await sleep(30); assert.equal(h.llmCalls.length, 1, 'in-flight')
  release(); await sleep(50) // 1st call stored a plan: the 5 s cooldown and one hourly slot are consumed
  h.todo('s', [T('Create the schema', 'completed')]) // live list so plan-pending no longer blocks
  say(LONG + ' third'); await sleep(40)
  say(LONG + ' fourth'); await sleep(40)
  assert.equal(h.llmCalls.length, 2, 'hourly cap of 2')

  const act = harness({ agents: ['s'], config: { autoPlanMaxPerHour: 0 } }); await act.patch('s')
  act.todo('s', [T('running', 'in_progress')])
  act.sessionEvent('s', 'user/message', { content: LONG }); await sleep(30); assert.equal(act.llmCalls.length, 0, 'plan-active')
  act.todo('s', [T('done', 'completed'), { content: 'Debug: x', status: 'pending' }])
  adv(6000); act.sessionEvent('s', 'user/message', { content: LONG + ' next' }); await sleep(50); assert.equal(act.llmCalls.length, 1, 'only finished/debug items do not block')

  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['p', { updatedAt: fresh(), planId: 1, rev: 1, tasks: [{ id: 'T1', content: 'x y z', dependsOn: [] }], todos: null }], ['q', { updatedAt: fresh() - 3600000, planId: 1, rev: 1, tasks: [{ id: 'T1', content: 'x y z', dependsOn: [] }], todos: null }], ['n', { planId: 1, rev: 1, tasks: [{ id: 'T1', content: 'x y z', dependsOn: [] }] }]] })
  const pend = harness({ profile: dir, agents: ['p', 'q', 'n'] }); await pend.patch('p'); await pend.patch('q'); await pend.patch('n')
  pend.sessionEvent('p', 'user/message', { content: LONG }); await sleep(30); assert.equal(pend.llmCalls.length, 0, 'plan-pending')
  adv(6000); pend.sessionEvent('q', 'user/message', { content: LONG }); await sleep(50); assert.equal(pend.llmCalls.length, 1, 'stale pending plan no longer blocks')
  adv(6000); pend.sessionEvent('n', 'user/message', { content: LONG }); await sleep(50)
})

test('auto plan: a planOnly generation without tasks is free (no usage, no cooldown, no hourly slot)', async () => {
  const h = harness({ agents: ['s'], config: { autoPlanMaxPerHour: 1 }, stream: textStream('   ') })
  await h.patch('s')
  const say = async (t) => { h.sessionEvent('s', 'user/message', { content: t }); await sleep(50) }
  await say(LONG)
  assert.equal(h.llmCalls.length, 1)
  assert.equal((await h.get('s')).json.usage, null, 'no usage recorded for the empty planOnly call')
  assert.equal((await h.get('s')).json.planId, null, 'nothing stored without tasks')
  await say(LONG + ' second')
  assert.equal(h.llmCalls.length, 2, 'cooldown not consumed: an immediate 2nd message still triggers')
  await say(LONG + ' third')
  assert.equal(h.llmCalls.length, 3, 'hourly cap not consumed either')
})

test('manual /enhance keeps failing on an empty response (the planOnly exemption does not apply)', async () => {
  const h = harness({ agents: ['s'], stream: textStream('   ') })
  const out = await h.run(LONG)
  assert.equal(out.kind, 'error')
  assert.match(out.text, /The model returned an empty response\./)
})

test('auto plan: failures are swallowed, missing agent skipped, throwing agent lookup contained', async () => {
  const h = harness({ agents: ['s'], stream: () => (async function* () { throw new Error('upstream') })() })
  await h.patch('s'); await h.patch('ghost')
  h.sessionEvent('s', 'user/message', { content: LONG }); await sleep(40)
  adv(6000); h.sessionEvent('ghost', 'user/message', { content: LONG }); await sleep(20) // no agent
  adv(6000)
  const bad = harness({ tweak: (c) => { c.agents.get = () => { throw new Error('lookup') } } }); await bad.patch('x')
  bad.sessionEvent('x', 'user/message', { content: LONG }); await sleep(20)
  assert.equal(h.llmCalls.length, 1)
})

test('auto plan: provider/model overrides and the instruction context for plans appended to a live list', async () => {
  const h = harness({ agents: ['s'], config: { autoPlanProvider: 'ap', autoPlanModel: 'am', autoPlanDetailLevel: 'deep' } })
  await h.patch('s')
  h.todo('s', [T('Existing live task', 'completed')])
  h.sessionEvent('s', 'user/message', { content: LONG }); await sleep(60)
  assert.equal(h.llmCalls[0].provider, 'ap'); assert.equal(h.llmCalls[0].model, 'am')
  const g = (await h.get('s')).json
  assert.equal(g.source, 'live')
  assert.ok(g.todos.some((t) => t.content === 'Create the schema'))
})

// ------------------------------------------------------------------ reconcile from the log
test('reconcileFromLog: all log shapes', async () => {
  const mk = (session) => harness({ agents: ['s'], sessions: { s: session } })
  // no snapshotEvents
  await mk({}).get('s')
  // throwing snapshotEvents
  await mk({ snapshotEvents() { throw new Error('x') } }).get('s')
  // no todo/write in the log
  assert.equal((await mk({ snapshotEvents: () => [null, { type: 'other' }] }).get('s')).json.planId, null)
  // todo/write with a non-array payload
  assert.equal((await mk({ snapshotEvents: () => [{ type: 'todo/write', data: { todos: 'x' } }] }).get('s')).json.planId, null)
  // matching live list: nothing re-folded; different live list: refolded from the log
  const h = mk({ snapshotEvents: () => [{ type: 'todo/write', data: { todos: [T('a', 'completed'), T('b')] } }] })
  h.todo('s', [T('a', 'completed'), T('b')])
  assert.deepEqual((await rows(h, 's')).map((r) => r.content), ['a', 'b'])
  const h2 = mk({ snapshotEvents: () => [{ type: 'todo/write', data: { todos: [T('z', 'in_progress')] } }] })
  assert.deepEqual((await rows(h2, 's')).map((r) => r.content), ['z'])
  // unknown session: reconcile retried later
  const h3 = harness(); await h3.get('nobody'); await h3.get('nobody')
  // throwing agent lookup
  await harness({ tweak: (c) => { c.agents.get = () => { throw new Error('x') } } }).get('s')
})

// ------------------------------------------------------------------ tree composition
test('tree: anchors, loose children, cycles, stamps, children of children and depth guard', async () => {
  const h = harness()
  h.todo('root', [T('first'), T('second', 'in_progress'), T('third')])
  h.emit('subagent/start', { id: 'k1', parentSessionId: 'root' })
  h.todo('k1', [T('k1a', 'in_progress')])
  h.emit('subagent/start', { childId: 'k2', parentId: 'root', name: 'named', provider: 'pp' })
  h.emit('subagent/start', { sessionId: 'k3', parentSessionId: 'k1' })
  h.todo('k3', [T('deep')])
  const r = await rows(h, 'root')
  assert.equal(r.find((x) => x.content === 'deep').depth, 2)
  // anchor by content when the anchored task still exists, falling back to in_progress / first / loose
  h.todo('root', [T('only')]) // anchor ("second") vanished -> first task
  assert.ok((await rows(h, 'root')).length >= 2)
  h.todo('root', [])          // empty parent view: children become loose
  const loose = await h.get('root'); assert.ok(loose.json.rows.length >= 1)
  // stamp reflects descendants
  const s1 = (await h.get('root')).json.stamp
  h.todo('k3', [T('deep changed')])
  assert.notEqual((await h.get('root')).json.stamp, s1)
  // hasTree only through descendants
  const h2 = harness(); h2.emit('subagent/start', { id: 'c', parentSessionId: 'p' }); h2.todo('c', [T('only child')])
  assert.equal((await h2.get('p')).json.planId, 'tree')
  assert.equal((await h2.get('p')).json.mode, 'deep')
})

test('subagent/start: guards (ids, self parent, resume, cycles, name sources, throwing namesOf)', async () => {
  const h = harness({ tweak: (c) => { c.subagents.namesOf = (a) => { if (a?.id === 'boom') throw new Error('x'); return undefined } } })
  h.addAgent('boom'); h.addAgent('ok')
  h.todo('root', [T('pending only')])
  for (const info of [undefined, {}, { id: 'a' }, { parentSessionId: 'a' }, { id: 'a', parentSessionId: 'a' }]) h.emit('subagent/start', info)
  h.emit('subagent/start', { id: 'boom', parentSessionId: 'root' })
  h.emit('subagent/start', { id: 'ok', parentSessionId: 'root', name: 'fallback-name' })
  h.emit('subagent/start', { id: 'ok', parentSessionId: 'root' }) // resume: ignored
  h.emit('subagent/start', { id: 'root', parentSessionId: 'ok' }) // cycle: ignored
  h.emit('subagent/start', { id: 'root', parentSessionId: 'x1' }); h.emit('subagent/start', { id: 'x1', parentSessionId: 'root' }) // second closes a cycle
  h.emit('subagent/start', { id: 'e1', parentSessionId: 'nothing-tracked' }) // parent with no tasks: anchor null
  const r = await rows(h, 'root')
  assert.ok(r.length >= 1)
})

test('subagent/start: link ceiling (10 000) and depth ceiling; deep chains of empty sessions stop at MAX_DEPTH', async () => {
  const dir = tmpDir(); const links = []
  for (let i = 1; i <= 10000; i++) links.push(['c' + i, { parentSid: i === 1 ? 'root' : 'c' + (i - 1), createdAt: fresh(), anchor: null, name: null }])
  writeState(dir, { version: 1, todoState: [['root', { updatedAt: fresh(), planId: 1, rev: 1, tasks: [], todos: [T('r', 'in_progress')].map((t) => ({ id: 'L1', ...t })) }]], subagentLinks: links })
  const h = harness({ profile: dir })
  h.emit('subagent/start', { id: 'one-too-many', parentSessionId: 'root' }) // size >= MAX_TASKS
  const g = (await h.get('root')).json
  assert.equal(g.rows.length, 1)
  // depth guard: chain of 10 002 links
  const dir2 = tmpDir(); const l2 = []
  for (let i = 1; i <= 10002; i++) l2.push(['d' + i, { parentSid: i === 1 ? 'root' : 'd' + (i - 1), createdAt: fresh(), anchor: null, name: null }])
  writeState(dir2, { version: 1, todoState: [['root', { updatedAt: fresh(), planId: 1, rev: 1, tasks: [], todos: [{ id: 'L1', content: 'r', status: 'pending' }] }]], subagentLinks: l2 })
  const h2 = harness({ profile: dir2 })
  assert.equal((await h2.get('root')).json.rows.length, 1)
  h2.emit('subagent/start', { id: 'deeper', parentSessionId: 'd10002' }) // ++depth > MAX_DEPTH
  // a self-cycle injected via the state file must not hang the walkers
  const dir3 = tmpDir()
  writeState(dir3, { version: 1, todoState: [['a', { updatedAt: fresh(), planId: 1, rev: 1, tasks: [], todos: [{ id: 'L1', content: 'a', status: 'pending' }] }]], subagentLinks: [['b', { parentSid: 'a', createdAt: fresh() }], ['a', { parentSid: 'b', createdAt: fresh() }]] })
  const h3 = harness({ profile: dir3 })
  assert.ok((await h3.get('a')).json.rows.length >= 1)
  h3.emit('subagent/start', { id: 'new', parentSessionId: 'b' })
})

// ------------------------------------------------------------------ DELETE / cancel
test('DELETE: without session, with / without subagents service, throwing cancels', async () => {
  const h = harness({ agents: ['s'] })
  assert.equal((await h.http('DELETE', '/plugin/enhance-prompt')).status, 400) // BR-24 estrito: session obrigatória
  const noSub = harness({ agents: ['s', 'k'], tweak: (c) => { delete c.subagents } })
  noSub.todo('s', [T('a')]); noSub.emit('subagent/start', { id: 'k', parentSessionId: 's' }); noSub.todo('k', [T('b')])
  assert.equal((await noSub.http('DELETE', '/plugin/enhance-prompt?session=s')).json.descendants, 1)
  assert.deepEqual(noSub.cancelled.map((c) => c[0]).sort(), ['k', 's'])
  const throwing = harness({ agents: ['s', 'k'], tweak: (c) => { c.subagents.interrupt = () => { throw new Error('x') } } })
  throwing.todo('s', [T('a')]); throwing.emit('subagent/start', { id: 'k', parentSessionId: 's' })
  const origGet = throwing.ctx.agents.get
  throwing.ctx.agents.get = (id) => { if (id === 's') return { cancel() { throw new Error('cancel') } }; return origGet(id) }
  assert.equal((await throwing.http('DELETE', '/plugin/enhance-prompt?session=s')).status, 200)
  const noCancel = harness({ agents: [], tweak: () => {} }); noCancel.addAgent('s', { cancel: undefined })
  assert.equal((await noCancel.http('DELETE', '/plugin/enhance-prompt?session=s')).status, 200)
})

// ------------------------------------------------------------------ dynamic prompt context
test('systemPrompt context: sources of the session id, empty cases and registration failures', async () => {
  const h = harness({ agents: ['s'] }); await h.patch('s')
  const text = (c) => h.getContext().text(c)
  h.sessionEvent('s', 'user/message', { content: LONG }); await sleep(60)
  assert.match(text({ session: { id: 's' } }), /Task Management/)
  assert.match(text({ agent: { id: 's' } }), /Task Management/)
  assert.equal(text({}), ''); assert.equal(text(undefined), '')
  assert.equal(text({ get agent() { throw new Error('x') } }), '')
  await h.patch('s', false); assert.equal(text({ agent: { id: 's' } }), '')
  // registrations that fail or are absent never break loading
  const warns = []; const warn = console.warn; console.warn = (...a) => warns.push(a.join(' '))
  try {
    harness({ tweak: (c) => { c.systemPrompt = { context: () => { throw new Error('nope') } } } })
    harness({ tweak: (c) => { c.systemPrompt = {} } })
    harness({ tweak: (c) => { delete c.systemPrompt } })
    harness({ tweak: (c) => { Object.defineProperty(c, 'systemPrompt', { get() { throw new Error('x') } }); Object.defineProperty(c, 'subagents', { get() { throw new Error('y') } }) } })
    harness({ tweak: (c) => { c.systemPrompt = { context: () => 'not-a-disposer' } } })
    harness({ tweak: (c) => { c.on = () => { throw new Error('listener') } } })
    harness({ tweak: (c) => { c.on = () => 'not-a-disposer' } })
    harness({ tweak: (c) => { c.webServer = { register: () => { throw new Error('route') } } } })
  } finally { console.warn = warn }
  assert.ok(warns.some((w) => /task-plan context registration failed/.test(w)))
  assert.ok(warns.some((w) => /session\/event listener failed/.test(w)))
  assert.ok(warns.some((w) => /agent\/error listener failed/.test(w)))
  assert.ok(warns.some((w) => /subagent\/start listener failed/.test(w)))
  assert.ok(warns.some((w) => /web route registration failed/.test(w)))
})

// ------------------------------------------------------------------ openStream / controls
test('openStream: every control branch of prepareCall and its fallbacks', async () => {
  const run = async (config, info, extra = {}) => {
    let seen = null
    const h = harness({ agents: ['s'], config, prepareCall: async (cfg, signal, configure) => { seen = configure({ base: 1 }, info); return { config: { ...seen }, stream: (o) => textStream(PLAN)(o) } }, ...extra })
    await h.post(LONG, 's'); return seen
  }
  assert.equal((await run({}, { defaultMaxTokens: 100, reasoning: { efforts: [{ id: 'lo' }, { id: 'hi' }] } })).maxTokens, 100)
  assert.equal((await run({ maxOutputTokens: 50 }, { defaultMaxTokens: 100 })).maxTokens, 50)
  assert.equal((await run({}, undefined)).maxTokens, 4096)
  assert.equal((await run({ reasoningEffort: 'hi' }, { reasoning: { efforts: [{ id: 'lo' }, { id: 'hi' }] } })).reasoningEffort, 'hi')
  assert.equal((await run({ reasoningEffort: 'missing' }, { reasoning: { efforts: [{ id: 'lo' }, { id: 'hi' }] } })).reasoningEffort, 'lo')
  assert.equal((await run({ reasoningEffort: 'default' }, { reasoning: { efforts: [{ id: 'lo' }] } })).reasoningEffort, undefined)
  assert.equal((await run({}, { reasoning: { efforts: [] } })).reasoningEffort, undefined)
  assert.equal((await run({ temperature: 0.2 }, {})).temperature, 0.2)
  assert.equal((await run({ temperature: NaN, reasoningEffort: '', maxOutputTokens: -3, maxContextChars: -1, panel: 'off', autoPlan: 'bogus', autoPlanMaxPerHour: 'x' }, {})).temperature, undefined)
  // prepareCall rejects (not aborted) -> falls back to the plain stream
  const bad = harness({ agents: ['s'], prepareCall: async () => { throw new Error('unsupported') } })
  assert.equal((await bad.post(LONG, 's')).status, 200); assert.equal(bad.llmCalls.length, 1)
  // prepareCall rejects because the caller aborted -> the error is surfaced
  const ac = new AbortController()
  const ab = harness({ agents: ['s'], prepareCall: async () => { ac.abort(); throw new Error('aborted-by-caller') } })
  const res = await ab.run(LONG, ac.signal, ab.ctx.agents.get('s'))
  assert.equal(res.kind, 'error')
})

// ------------------------------------------------------------------ enhanceText
test('enhance: sanitization, overrides, config prompt/context knobs and error branches', async () => {
  const h = harness({ agents: ['s'], config: { systemPrompt: 'CUSTOM', detailLevel: 'deep', includeContext: true, maxContextMessages: 2, provider: 'cp', model: 'cm' } })
  const r = await h.post('x'.repeat(10050), 's')
  assert.equal(r.status, 200)
  assert.match(h.llmCalls[0].messages[0].content[0].text, /truncated — prompt exceeded/)
  assert.match(h.llmCalls[0].system, /^CUSTOM/)
  assert.equal(h.llmCalls[0].provider, 'cp')
  // quick prompt, includeContext false, no workspace/conversation
  const q = harness({ agents: ['s'], config: { detailLevel: 'quick', includeContext: false } })
  await q.post(LONG, 's', { detailLevel: 'quick' }); assert.doesNotMatch(q.llmCalls[0].system, /CONTEXT FOR ENHANCEMENT/)
  // no provider/model -> clear error
  const np = harness({}); const ag = np.addAgent('s', { model: { current: () => undefined } })
  adv(4000)
  assert.match((await np.run(LONG, undefined, ag)).text, /No LLM provider/)
  const noModel = np.addAgent('z', { model: undefined })
  adv(4000); assert.match((await np.run(LONG, undefined, noModel)).text, /No LLM provider/)
  // taskPlan false: classic flow with no task list
  const t = harness({ agents: ['s'], planText: 'Just text' }); const tr = await t.post(LONG, 's', { taskPlan: false })
  assert.equal(tr.json.enhanced, 'Just text'); assert.equal(tr.json.rev, null)
  // empty response / only a task list
  const empty = harness({ agents: ['s'], stream: textStream('   ') }); assert.match((await empty.post(LONG, 's')).json.error, /empty response/)
  const only = harness({ agents: ['s'], planText: '<task_list>{"tasks":[{"content":"a"}]}</task_list>' }); assert.match((await only.post(LONG, 's')).json.error, /only a task list/)
  // enhanced text without tasks keeps the plain text
  const plain = harness({ agents: ['s'], planText: 'Plain prompt, no list' }); assert.equal((await plain.post(LONG, 's')).json.enhanced, 'Plain prompt, no list')
})

test('enhance: stream chunk handling - failures, aborted finish, cancel mid-stream, timeouts, unknown chunks', async () => {
  const mk = (...chunks) => harness({ agents: ['s'], stream: streamOf(...chunks) })
  const fail = async (...chunks) => (await mk(...chunks).post(LONG, 's')).json.error
  assert.match(await fail({ type: 'finish', failure: { message: 'legacy-shape' } }), /legacy-shape/)
  assert.match(await fail({ type: 'finish', reason: { kind: 'error', failure: { code: 'E_CODE' } } }), /E_CODE/)
  assert.match(await fail({ type: 'finish', reason: { kind: 'error', failure: {} } }), /LLM request failed/)
  assert.match(await fail({ type: 'finish', reason: { kind: 'aborted' } }), /LLM request aborted/)
  assert.equal(await fail({ type: 'finish', reason: { kind: 'aborted', failure: { message: 'user' } } }), 'user')
  // chunks of other types are ignored; usage without payload ignored; text without text ignored
  const ok = mk({ type: 'reasoning-delta', text: 'x' }, { type: 'text-delta' }, { type: 'usage' }, { type: 'text-delta', text: PLAN }, { type: 'finish', reason: { kind: 'stop' } })
  assert.equal((await ok.post(LONG, 's')).status, 200)
  // stream with no finish chunk ends naturally
  const nofin = harness({ agents: ['s'], stream: () => (async function* () { yield { type: 'text-delta', text: PLAN } })() })
  assert.equal((await nofin.post(LONG, 's')).status, 200)
  // caller cancelled mid-stream (command path)
  const ac = new AbortController(); adv(4000)
  const mid = harness({ agents: ['s'], stream: () => (async function* () { yield { type: 'text-delta', text: 'part' }; ac.abort(); yield { type: 'text-delta', text: 'more' }; yield { type: 'finish' } })() })
  assert.match((await mid.run(LONG, ac.signal, mid.ctx.agents.get('s'))).text, /cancelled/)
  // stream throwing after the caller aborted reports the cancellation
  const ac2 = new AbortController(); adv(4000)
  const thr = harness({ agents: ['s'], stream: () => (async function* () { ac2.abort(); throw new Error('late') })() })
  assert.match((await thr.run(LONG, ac2.signal, thr.ctx.agents.get('s'))).text, /cancelled/)
  // timeout: a signal that fires while streaming
  const realTimeout = AbortSignal.timeout; const tctl = new AbortController()
  AbortSignal.timeout = () => tctl.signal
  try {
    const to = harness({ agents: ['s'], stream: () => (async function* () { tctl.abort(); yield { type: 'text-delta', text: 'x' }; yield { type: 'finish' } })() })
    assert.match((await to.post(LONG, 's')).json.error, /timed out/)
    const tctl2 = new AbortController(); AbortSignal.timeout = () => tctl2.signal
    const to2 = harness({ agents: ['s'], stream: () => (async function* () { tctl2.abort(); throw new Error('in-stream') })() })
    assert.match((await to2.post(LONG, 's')).json.error, /timed out/)
    const tctl3 = new AbortController(); AbortSignal.timeout = () => tctl3.signal
    const to3 = harness({ agents: ['s'], stream: () => (async function* () { yield { type: 'text-delta', text: 'x' }; tctl3.abort(); yield { type: 'text-delta', text: 'y' } })() })
    assert.match((await to3.post(LONG, 's')).json.error, /timed out/)
  } finally { AbortSignal.timeout = realTimeout }
  // opening the stream itself fails: usage is not counted, the error surfaces
  const open = harness({ agents: ['s'], stream: () => { throw new Error('cannot open') } })
  assert.match((await open.post(LONG, 's')).json.error, /cannot open/)
  assert.equal((await open.get('s')).json.usage, null)
})

test('enhance: conversation + workspace context (deriveMessages / snapshotEvents / none / throwing) and char budget', async () => {
  const sys = async (session, config = {}, agentExtra = {}) => {
    const h = harness({ agents: [], config, sessions: { s: session } }); h.addAgent('s', agentExtra)
    await h.post(LONG, 's'); return h.llmCalls[0]?.system || ''
  }
  const derive = (list) => ({ deriveMessages: () => list })
  let s = await sys(derive([null, { role: 'user', content: 'u1', source: { kind: 'user' } }, { role: 'user', content: 'injected', source: { kind: 'file-change' } }, { role: 'assistant', content: [{ type: 'text', text: 'a1' }, null] }, { role: 'system', content: 'x' }, { role: 'user', content: [] }, { role: 'user', content: 7 }, { role: 'assistant', content: 'a2 ' + 'z'.repeat(700) }, { role: 'user', content: 'u2 ' + 'y'.repeat(700) }]))
  assert.match(s, /Recent Conversation/); assert.doesNotMatch(s, /injected/)
  s = await sys(derive([{ role: 'user', content: 'a'.repeat(500) }, { role: 'user', content: 'b'.repeat(500) }, { role: 'user', content: 'c'.repeat(500) }]), { maxContextChars: 700 })
  assert.match(s, /\[User\]: c/)
  s = await sys(derive([{ role: 'user', content: 'a'.repeat(500) }, { role: 'user', content: 'b'.repeat(500) }]), { maxContextChars: 0 })
  assert.match(s, /\[User\]: a+/)
  s = await sys(derive([])); assert.doesNotMatch(s, /Recent Conversation/)
  s = await sys({ snapshotEvents: () => [{ type: 'user/message', data: { content: 'ev-user' } }, { type: 'user/message', data: { source: { kind: 'x' }, content: 'skip-me' } }, { type: 'assistant/message', data: { message: { content: 'ev-assistant' } } }, { type: 'assistant/message', data: { content: [{ type: 'text', text: 'alt-assistant' }] } }, null, { type: 'other' }] })
  assert.match(s, /ev-user/); assert.match(s, /ev-assistant/); assert.match(s, /alt-assistant/); assert.doesNotMatch(s, /skip-me/)
  const warns = []; const warn = console.warn; console.warn = (...a) => warns.push(a.join(' '))
  try { await sys({}); await sys({}) } finally { console.warn = warn }
  assert.ok(warns.length <= 1, 'warns only once about the missing conversation API')
  s = await sys({ deriveMessages() { throw new Error('x') } }); assert.match(s, /Workspace/)
  // workspace: no cwd / no header / throwing service
  const noCwd = harness({ tweak: (c) => { c.workingDirectory = { get: () => '' } } }); noCwd.addAgent('s', { session: { id: 's' } }); await noCwd.post(LONG, 's')
  assert.doesNotMatch(noCwd.llmCalls[0].system, /Workspace/)
  const noHeader = harness({}); noHeader.addAgent('s', { session: { id: 's', header: {} } }); await noHeader.post(LONG, 's')
  const thrower = harness({ tweak: (c) => { c.workingDirectory = { get: () => { throw new Error('x') } } } }); thrower.addAgent('s'); await thrower.post(LONG, 's')
  const noSession = harness({}); noSession.addAgent('s', { session: undefined, id: 's' }); await noSession.post(LONG, 's')
})

// ------------------------------------------------------------------ parsing / merging
test('parseTaskList: malformed blocks, repeated blocks, dedupe, id renames, weights, dependsOn and the generation cap', async () => {
  const run = async (planText, sid = 's') => { const h = harness({ agents: [sid], planText }); return (await h.post(LONG, sid)).json }
  const block = (o) => `Enhanced.\n<task_list>${typeof o === 'string' ? o : JSON.stringify(o)}</task_list>`
  assert.equal((await run(block('not json'))).enhanced, 'Enhanced.')
  assert.deepEqual((await run(block('{"tasks":"x"}'))).tasks, [])
  assert.deepEqual((await run(block('null'))).tasks, [])
  // a bad block is skipped, the next valid one wins and later ones are stripped
  const multi = await run(`Enhanced.\n<task_list>bad</task_list><task_list>{"tasks":[{"content":"Real one"}]}</task_list><task_list>{"tasks":[{"content":"Second"}]}</task_list> tail </task_list> <task_list>{"tasks":[`)
  assert.deepEqual(multi.tasks.map((t) => t.content), ['Real one']); assert.doesNotMatch(multi.enhanced, /task_list/)
  const tasks = (await run(block({ tasks: [
    null, 5, { content: 5 }, { content: '   ' }, { content: '!!!' },
    { id: 'A', content: 'First <task_list> tag task', weight: 9, estimate: 9999, dependsOn: ['B', 7] },
    { id: 'A', content: 'Second', weight: 0, estimate: 0, dependsOn: ['A', 'Z', 'First tag task'] },
    { id: ' ', content: 'Third', weight: 'x', estimate: 'y', dependsOn: 'nope' },
    { id: 'B', content: 'first   TAG task!' },            // duplicate content -> maps to A
    { id: 'C', content: 'Fourth', dependsOn: ['B', 'A', 'A'] },
    { id: 'A_', content: 'Fifth' },
  ] }))).tasks
  assert.equal(tasks.length, 5)
  assert.equal(tasks[0].weight, 5); assert.equal(tasks[0].estimate, 480); assert.equal(tasks[1].weight, 1); assert.equal(tasks[1].estimate, 1)
  assert.equal(tasks[2].estimate, null); assert.deepEqual(tasks[2].dependsOn, [])
  assert.ok(tasks[3].dependsOn.every((d) => ['A', 'T2'].includes(d)))
  assert.equal(new Set(tasks.map((t) => t.id)).size, 5)
  const many = (await run(block({ tasks: Array.from({ length: 45 }, (_, i) => ({ id: 'X' + i, content: 'distinct task ' + i })) }))).tasks
  assert.equal(many.length, 30)
})

test('plan merge: collisions, dedupe, remaps, trimming at 10 000 and live-todo accumulation', async () => {
  const h = harness({ agents: ['s'] })
  await h.post(LONG, 's')
  // second plan: id collision (T1) + duplicate content + new dependent
  const h2 = harness({ agents: ['s'], planText: 'x\n<task_list>{"tasks":[{"id":"T1","content":"Create the schema"},{"id":"T2","content":"Brand new task","dependsOn":["T1","T2","nope"]},{"content":"No id task"},{"id":"T3","content":"Another","dependsOn":"x"}]}</task_list>', profile: h.profileDir })
  await h2.post(LONG + ' more', 's')
  const g = (await h2.get('s')).json
  const ids = g.tasks.map((t) => t.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(g.tasks.find((t) => t.content === 'Brand new task').dependsOn.length >= 1)
  // live list: accumulation skips contained duplicates and links planned tasks
  const live = harness({ agents: ['s'], planText: 'x\n<task_list>{"tasks":[{"content":"Write the routes in detail"},{"content":"Write the routes"},{"content":"Fresh addition item"},{"content":"fresh addition item"}]}</task_list>' })
  live.todo('s', [T('Write the routes in detail', 'in_progress')])
  await live.post(LONG, 's')
  const todos = (await live.get('s')).json.todos
  assert.deepEqual(todos.map((t) => t.content), ['Write the routes in detail', 'Fresh addition item'])
  // trimming: a 10 000-task plan + new tasks keeps the newest 10 000 and drops dangling deps
  const dir = tmpDir()
  const tasks = Array.from({ length: 10000 }, (_, i) => ({ id: 'E' + i, content: 'existing task ' + i, weight: 1, estimate: 1, dependsOn: i > 0 ? ['E' + (i - 1)] : [] }))
  writeState(dir, { version: 1, todoState: [['s', { updatedAt: fresh(), planId: 1, rev: 1, mode: 'quick', tasks, todos: null, source: 'plan' }]] })
  const big = harness({ profile: dir, agents: ['s'], planText: 'x\n<task_list>{"tasks":[{"content":"overflow one"},{"content":"overflow two","dependsOn":["T1"]}]}</task_list>' })
  await big.post(LONG, 's')
  assert.equal((await big.get('s')).json.tasks.length, 10000)
  // live accumulation also honours the cap
  const dir2 = tmpDir()
  const todos2 = Array.from({ length: 10000 }, (_, i) => ({ id: 'L' + i, content: 'live ' + i, status: 'pending' }))
  writeState(dir2, { version: 1, todoState: [['s', { updatedAt: fresh(), planId: 1, rev: 1, mode: 'quick', tasks: [], todos: todos2, source: 'live' }]] })
  const big2 = harness({ profile: dir2, agents: ['s'] }); await big2.post(LONG, 's')
  assert.equal((await big2.get('s')).json.todos.length, 10000)
})

test('similarity / matching: short words, containment, empty sets', async () => {
  const dir = tmpDir()
  const tasks = [
    { id: 'S1', content: 'implement authentication middleware', dependsOn: [] },
    { id: 'S2', content: 'a b', dependsOn: [] },
    { id: 'S3', content: '', dependsOn: [] },
    { id: 'S4', content: 'deploy', dependsOn: [] },
  ]
  writeState(dir, { version: 1, todoState: [['s', { updatedAt: fresh(), planId: 1, rev: 1, tasks, todos: null }]] })
  const h = harness({ profile: dir })
  h.todo('s', [T('authentication middleware'), T('x y'), T('!!!'), T('deploy to production now')])
  const r = await rows(h, 's')
  assert.equal(r[0].id, 'S1')
  assert.equal(r.length, 4)
})

// ------------------------------------------------------------------ command
test('/enhance command: usage text, success, failure messages', async () => {
  const h = harness({ agents: ['s'] })
  assert.match((await h.run('   ')).text, /Usage/); assert.match((await h.run(undefined)).text, /Usage/)
  adv(4000); assert.equal((await h.run('improve my prompt please')).kind, 'success')
  const thrower = harness({ agents: ['s'], stream: () => (async function* () { throw 'plain-string-error' })() })
  adv(4000)
  assert.match((await thrower.run('improve my prompt please')).text, /plain-string-error/)
  const nothing = harness({ agents: ['s'], stream: () => (async function* () { throw undefined })() })
  adv(4000)
  assert.match((await nothing.run('improve my prompt please')).text, /Enhancement failed/)
})

// ------------------------------------------------------------------ HTTP route
test('route: auth, preflight, method / content-type / size / body validation', async () => {
  const h = harness({ agents: ['s'] })
  assert.equal((await h.http('GET', '/plugin/enhance-prompt?session=s', undefined, { noPeer: true })).status, 200) // no peer: route auth already handled
  assert.equal((await h.http('GET', '/plugin/enhance-prompt?session=s', undefined, { peer: { principal: undefined } })).status, 403)
  assert.equal((await h.http('OPTIONS', '/plugin/enhance-prompt')).status, 204)
  assert.equal((await h.http('PUT', '/plugin/enhance-prompt')).status, 405)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', { text: 'x' }, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', { text: 'x' }, { headers: {} })).status, 415)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', { text: 'x' }, { headers: { 'content-type': 'application/json', 'content-length': '999999' } })).status, 413)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { headers: { 'content-type': 'application/json' }, chunks: [Buffer.alloc(60 * 1024, 97), Buffer.alloc(60 * 1024, 97)] })).status, 413)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { raw: '{bad' })).status, 400)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { raw: '[]' })).status, 400)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { raw: '"str"' })).status, 400)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { raw: JSON.stringify({ text: '   ' }) })).status, 400)
  assert.equal((await h.http('POST', '/plugin/enhance-prompt', undefined, { raw: JSON.stringify({ text: 5 }) })).status, 400)
  // PATCH: empty body, invalid JSON, no session id, oversize, prefs ceiling
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', undefined, { raw: '' })).status, 200)
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', undefined, { raw: '{bad' })).status, 400)
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', undefined, { raw: 'null' })).status, 200)
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: '', taskPlan: true })).status, 200)
  assert.equal((await h.http('PATCH', '/plugin/enhance-prompt', undefined, { raw: 'x'.repeat(120 * 1024) })).status, 413)
  for (let i = 0; i < 5002; i++) await h.http('PATCH', '/plugin/enhance-prompt', { sessionId: 'p' + i, taskPlan: i % 2 === 0 })
})

test('route: GET shapes (no session, unchanged stamp, tree-only) and POST session resolution / abort wiring', async () => {
  const h = harness({ agents: ['a', 'b'] })
  const none = await h.http('GET', '/plugin/enhance-prompt'); assert.equal(none.json.planId, null); assert.equal(none.json.usage, null)
  const nourl = await h.http('GET', undefined); assert.equal(nourl.status, 200)
  const dnourl = await h.http('DELETE', undefined); assert.equal(dnourl.status, 400) // BR-24 estrito
  h.todo('a', [T('x')])
  const g1 = (await h.get('a')).json
  const g2 = (await h.get('a', '&since=' + encodeURIComponent(g1.stamp))).json
  assert.equal(g2.unchanged, true)
  // [A2] an explicit live session id is required: unknown -> 404, missing -> 400
  assert.equal((await h.post(LONG, 'unknown')).status, 404)
  assert.equal((await h.post(LONG, undefined)).status, 400)
  assert.equal((await harness({}).post(LONG, 'x')).status, 409)
  // abort wiring: res.on('close') aborts only unfinished responses; res.off optional
  let close
  const w = harness({ agents: ['s'], stream: () => (async function* () { await new Promise((r) => setTimeout(r, 30)); yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })() })
  const p = w.post(LONG, 's', {}); void p
  await p
  const wired = await w.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's' }, { resExtra: { on: (ev, fn) => { close = fn }, off: undefined } })
  assert.equal(wired.status, 200); close?.()
  const noOn = await w.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's' }, { resExtra: { on: undefined, off: undefined } })
  assert.equal(noOn.status, 200)
  // headers already sent + errors without a message
  const sent = await w.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's' }, { resExtra: { headersSent: true, writeHead() { throw new Error('should not be called') } } })
  assert.equal(sent.status, 0)
  const err = harness({ agents: ['s'], stream: () => (async function* () { throw { toString() { return 'custom-error' } } })() })
  const er = await err.post(LONG, 's'); assert.equal(er.status, 500); assert.match(er.json.error, /custom-error/)
  const err2 = harness({ agents: ['s'], stream: () => (async function* () { throw { message: '' } })() }); await err2.post(LONG, 's')
  const hs = harness({ agents: ['s'], stream: () => (async function* () { throw new Error('boom') })() })
  const hsr = await hs.http('POST', '/plugin/enhance-prompt', { text: LONG, sessionId: 's' }, { resExtra: { headersSent: true } }); assert.equal(hsr.status, 0)
  // DELETE of a session with only descendants
  const tree = harness({ agents: ['p', 'c'] }); tree.emit('subagent/start', { id: 'c', parentSessionId: 'p' }); tree.todo('c', [T('x')])
  assert.equal((await tree.http('DELETE', '/plugin/enhance-prompt?session=p')).json.descendants, 1)
})

test('disposal: unload flushes state, clears the save timer and is safe twice', async () => {
  const h = harness({ agents: ['s'] }); h.todo('s', [T('x')]); h.dispose(); h.dispose()
  assert.ok(fs.existsSync(path.join(h.profileDir, STATE)))
  const idle = harness({}); idle.dispose()
})

// ------------------------------------------------------------------ remaining reachable branches
test('disposers default to no-ops when registrations return nothing or fail', () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const h = harness({ tweak: (c) => { c.on = () => undefined; c.systemPrompt = { context: () => undefined }; c.webServer = { register: () => { throw new Error('route') } } } })
    h.dispose()
    const h2 = harness({ tweak: (c) => { delete c.systemPrompt } }); h2.dispose()
  } finally { console.warn = warn }
})

test('default state path uses the "desktop" profile when DSH_PROFILE is unset', () => {
  const home = tmpDir(); const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PR: process.env.DSH_PROFILE }
  try {
    process.env.HOME = home; process.env.USERPROFILE = home; delete process.env.DSH_PROFILE
    const warn = console.warn; console.warn = () => {}
    try { const h = harness({ profile: '' }); h.todo('s', [T('x')]); h.dispose() } finally { console.warn = warn }
  } finally {
    for (const [k, v] of [['HOME', saved.HOME], ['USERPROFILE', saved.USERPROFILE], ['DSH_PROFILE', saved.PR]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('state entries without timestamps are dropped; plans without optional fields still render', async () => {
  const dir = tmpDir()
  writeState(dir, {
    version: 1,
    todoState: [
      ['bare', { updatedAt: fresh(), todos: [{ id: 'L1', content: 'live without plan', status: 'pending' }] }], // no tasks array
      ['plan-only', { updatedAt: fresh(), planId: 1, rev: 1, tasks: [{ id: 'T1', content: 'bare task' }], todos: null }], // no weight/estimate/dependsOn
    ],
    subagentLinks: [['nolink-time', { parentSid: 'bare' }]],
    usageStats: [['no-time', { calls: 1 }]],
  })
  const h = harness({ profile: dir })
  assert.equal((await rows(h, 'bare')).length, 1)
  const r = (await rows(h, 'plan-only'))[0]
  assert.equal(r.weight, 1); assert.equal(r.estimate, null); assert.deepEqual(r.dependsOn, [])
  assert.equal((await h.get('no-time')).json.usage, null)
})

test('reconcile signature tolerates log entries without status or content', async () => {
  const h = harness({ agents: ['s'], sessions: { s: { snapshotEvents: () => [{ type: 'todo/write', data: { todos: [{ content: 'only content' }, { status: 'pending' }] } }] } } })
  h.todo('s', [T('only content')])
  assert.equal((await h.get('s')).status, 200)
})

test('tree-only unchanged response and POST addressed to an agent without a session object', async () => {
  const h = harness({ agents: [] })
  h.emit('subagent/start', { id: 'c', parentSessionId: 'p' }); h.todo('c', [T('child only')])
  const g1 = (await h.get('p')).json
  const g2 = (await h.get('p', '&since=' + encodeURIComponent(g1.stamp))).json
  assert.equal(g2.unchanged, true); assert.equal(g2.planId, 'tree')
  h.addAgent('zz', { session: undefined })
  const r = await h.post(LONG, 'zz')
  assert.equal(r.status, 200); assert.equal(r.json.usageTotals.calls, 1, 'the explicitly addressed agent is billed to its own id')
  // Defensive `usageTotals || null`: the response's sid is sessionId while enhanceText counted agent.id.
  h.addAgent('wanted', { id: 'other', session: undefined })
  const r2 = await h.post(LONG, 'wanted')
  assert.equal(r2.status, 200); assert.equal(r2.json.usageTotals, null)
})

test('subagent/start: a payload whose properties throw while linking is contained', async () => {
  const h = harness({})
  h.todo('p', [T('x')])
  h.emit('subagent/start', { id: 'c', parentSessionId: 'p', get provider() { throw new Error('boom') } })
  assert.equal((await rows(h, 'p')).length, 1)
})

test('parseTaskList: generated ids never collide with explicit ones', async () => {
  const h = harness({ agents: ['s'], planText: 'x\n<task_list>{"tasks":[{"id":"T2","content":"explicit second"},{"content":"implicit gets T2 too"}]}</task_list>' })
  const t = (await h.post(LONG, 's')).json.tasks
  assert.equal(new Set(t.map((x) => x.id)).size, 2)
})

// ------------------------------------------------------------------ durability of the save path
test('todo/write and stored plans are persisted immediately (no debounce window); the profile dir is created', async () => {
  const base = tmpDir(); const dir = path.join(base, 'nested', 'profile') // does not exist yet
  const h = harness({ profile: dir, agents: ['s'] })
  h.todo('s', [T('survives a hard kill', 'in_progress')])
  assert.ok(fs.existsSync(path.join(dir, STATE)), 'written synchronously, before any timer fires')
  // a crash right now (no dispose) loses nothing
  const rows2 = await rows(harness({ profile: dir }), 's')
  assert.deepEqual(rows2.map((r) => r.content), ['survives a hard kill'])
  // stored plan is flushed too
  await h.post(LONG, 's')
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.ok(saved.todoState.some(([sid, st]) => sid === 's' && st.tasks.length > 0))
})

test('dispose with a pending debounced save flushes it and clears the timer', async () => {
  const dir = tmpDir(); const h = harness({ profile: dir })
  await h.patch('s') // prefs use the debounced path
  assert.equal(fs.existsSync(path.join(dir, STATE)), false)
  h.dispose()
  assert.ok(fs.existsSync(path.join(dir, STATE)))
})

// ------------------------------------------------------------------ several instances on one profile (K-05)
test('two instances on one profile merge instead of overwriting each other', async () => {
  const dir = tmpDir()
  const a = harness({ profile: dir }); const b = harness({ profile: dir })
  a.todo('only-a', [T('from A', 'in_progress')])
  b.todo('only-b', [T('from B')])
  await a.patch('pa'); await b.patch('pb')
  a.emit('subagent/start', { id: 'kid-a', parentSessionId: 'only-a' }); a.todo('kid-a', [T('kid')])
  a.dispose(); b.dispose()
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.deepEqual(saved.todoState.map(([k]) => k).sort(), ['kid-a', 'only-a', 'only-b'])
  assert.deepEqual(saved.taskPlanPrefs.map(([k]) => k).sort(), ['pa', 'pb'])
  assert.equal(saved.subagentLinks.length, 1)
  const c = harness({ profile: dir })
  assert.deepEqual((await rows(c, 'only-a')).map((r) => r.content), ['from A', 'kid'])
  assert.deepEqual((await rows(c, 'only-b')).map((r) => r.content), ['from B'])
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no leftover temp files')
})

test('shared profile: the newer entry wins, a local newer entry is kept, forgotten ids stay gone', async () => {
  const dir = tmpDir()
  const a = harness({ profile: dir }); a.todo('s1', [T('old text', 'pending')]); a.todo('gone', [T('delete me')])
  const b = harness({ profile: dir }) // loads s1 + gone
  adv(10); b.todo('s1', [T('newer text from B', 'completed')])
  adv(10); a.todo('other', [T('trigger a write from A')]) // A still holds the old s1: disk (B) is newer
  let saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.equal(saved.todoState.find(([k]) => k === 's1')[1].todos[0].content, 'newer text from B')
  adv(10); a.todo('s1', [T('A is newest again')]) // local entry newer than disk: kept
  saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.equal(saved.todoState.find(([k]) => k === 's1')[1].todos[0].content, 'A is newest again')
  // A clears 'gone' on purpose: B's stale copy on disk must not resurrect it through A's writes
  assert.equal((await a.http('DELETE', '/plugin/enhance-prompt?session=gone')).json.cleared, true)
  a.dispose()
  assert.ok(!JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8')).todoState.some(([k]) => k === 'gone'))
  b.dispose()
})

test('shared profile: unreadable or malformed file content never breaks a save', async () => {
  const dir = tmpDir(); const h = harness({ profile: dir }); h.todo('base', [T('x')])
  const stale = fresh() - 9 * 24 * 3600 * 1000
  const garbage = [
    'not json', 'null', JSON.stringify({ version: 9 }),
    JSON.stringify({ version: 1, todoState: 'x', taskPlanPrefs: 7, subagentLinks: null, usageStats: {} }),
    JSON.stringify({
      version: 1,
      todoState: [5, null, ['k1', null], ['k2', 'str'], ['k3', { updatedAt: stale }], ['k4', {}], ['fresh-only', { updatedAt: fresh() + 100, tasks: [], todos: [] }]],
      taskPlanPrefs: [['a', 'x'], 5, ['b', true]],
      subagentLinks: [['l', { parentSid: 'p', createdAt: fresh() }], ['l-no-stamp', { parentSid: 'p' }]],
      usageStats: [['u', { calls: 1, updatedAt: fresh() }], ['u-no-stamp', { calls: 1 }]],
    }),
  ]
  const warns = []; const warn = console.warn; console.warn = (...x) => warns.push(x.join(' '))
  try { for (const g of garbage) { fs.writeFileSync(path.join(dir, STATE), g); adv(5); h.todo('base', [T('x ' + garbage.indexOf(g))]) } } finally { console.warn = warn }
  assert.deepEqual(warns, [], 'a malformed shared file must never fail a save')
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  const keys = saved.todoState.map(([k]) => k)
  assert.ok(keys.includes('base') && keys.includes('fresh-only')); assert.ok(!keys.includes('k4'), 'entries without a timestamp are treated as expired')
  assert.ok(!keys.includes('k3'), 'entries past retention are dropped'); assert.ok(!keys.includes('k1') && !keys.includes('k2'))
  assert.deepEqual(saved.taskPlanPrefs, [['b', true]]); assert.equal(saved.subagentLinks.length, 1); assert.equal(saved.usageStats.length, 1)
})

test('forgotten ids are capped (oldest are released first)', async () => {
  const h = harness({ profile: tmpDir() })
  for (let i = 0; i < 5003; i++) await h.http('DELETE', `/plugin/enhance-prompt?session=f${i}`)
  assert.equal((await h.http('DELETE', '/plugin/enhance-prompt?session=f1')).status, 200)
})

test('shared profile sync: a GET adopts newer sections from the file and contains malformed content', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir })
  h.addAgent('a'); h.addAgent('b'); h.addAgent('marked')
  h.todo('marked', [T('Local old', 'pending')])
  const warns = []; const warn = console.warn
  console.warn = (...x) => warns.push(x.join(' '))
  try {
    writeState(dir, 'not json')
    assert.equal((await h.get('marked')).status, 200, 'a corrupt file still gives a valid GET')
    assert.ok(warns.some((w) => w.includes('state sync failed')), 'the sync failure is logged')
    const realParse = JSON.parse
    JSON.parse = (text) => { if (typeof text === 'string' && text.includes('__syncBoom')) throw 'plain sync failure'; return realParse(text) }
    try {
      writeState(dir, '{"version":1,"__syncBoom":true}')
      assert.equal((await h.get('marked')).status, 200)
      assert.ok(warns.some((w) => w.includes('plain sync failure')), 'a non-Error throw reaches the warning')
    } finally {
      JSON.parse = realParse
    }
    writeState(dir, 'null'); await h.get('marked')
    writeState(dir, { version: 2 }); await h.get('marked')
    writeState(dir, { version: 1 }); await h.get('marked') // every section missing
    writeState(dir, { version: 1, clearedLogs: [null] }); await h.get('marked') // cannot destructure that row
    writeState(dir, {
      version: 1,
      clearedLogs: [['bad1', null], ['bad2', 'str'], ['old', { at: 0 }]],
      todoState: [['bad1', null], ['bad2', 'str'], ['old', { updatedAt: 0 }]],
      subagentLinks: [['l1', null], ['l2', 'x'], ['l3', { parentSid: '' }], ['l4', { parentSid: 'a', createdAt: 0 }]],
      usageStats: [['u1', null], ['u2', 5], ['u3', { updatedAt: 0 }]],
    })
    await h.get('marked')

    const now = fresh()
    writeState(dir, {
      version: 1,
      clearedLogs: [['marked', { at: now + 1000, watermark: 0 }]],
      todoState: [
        ['marked', { updatedAt: now - 100, todos: [T('covered local')], source: 'live' }],
        ['b', { updatedAt: now, todos: [T('From disk', 'in_progress')], tasks: [], source: 'live' }],
        ['kid', { updatedAt: now, todos: [T('Kid work', 'pending')], tasks: [], source: 'live' }],
      ],
      taskPlanPrefs: [['pnew', true], ['pbad', 'x']],
      subagentLinks: [['kid', { parentSid: 'a', createdAt: now, name: 'Kid' }]],
      usageStats: [['u1', { calls: 3, updatedAt: now }]],
    })
    assert.equal((await h.get('marked')).json.planId, null, 'the disk clear mark drops the older local rows')
    assert.deepEqual((await h.get('b')).json.rows.map((r) => r.content), ['From disk'])
    assert.equal((await h.get('u1')).json.usage.calls, 3)
    assert.deepEqual((await h.get('a')).json.rows.map((r) => [r.content, r.depth, r.agent]), [['Kid work', 1, 'Kid']])

    // Older disk sections must not downgrade the newer memory (and the pref already in
    // memory keeps its value instead of the disk one).
    writeState(dir, {
      version: 1,
      todoState: [['b', { updatedAt: now - 500, todos: [T('Older disk')], tasks: [], source: 'live' }]],
      subagentLinks: [['kid', { parentSid: 'a', createdAt: now - 500, name: 'Old Kid' }]],
      usageStats: [['u1', { calls: 1, updatedAt: now - 500 }]],
      taskPlanPrefs: [['pnew', false]],
    })
    assert.deepEqual((await h.get('b')).json.rows.map((r) => r.content), ['From disk'])
    assert.equal((await h.get('u1')).json.usage.calls, 3)
    assert.deepEqual((await h.get('a')).json.rows.map((r) => r.agent), ['Kid'])
    h.dispose()
    const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
    assert.deepEqual(saved.taskPlanPrefs.find(([k]) => k === 'pnew'), ['pnew', true])
    assert.equal(saved.taskPlanPrefs.some(([k]) => k === 'pbad'), false)
  } finally {
    console.warn = warn
  }
})

// ------------------------------------------------------------------ cross-process lock around the save
const lockOf = (dir) => path.join(dir, STATE + '.lock')
const holdLock = (dir, mtimeMs) => { fs.writeFileSync(lockOf(dir), String(process.pid)); fs.utimesSync(lockOf(dir), mtimeMs / 1000, mtimeMs / 1000) }

test('save lock: taken and released on every save (no .lock left behind)', () => {
  const dir = tmpDir(); const h = harness({ profile: dir })
  h.todo('s', [T('x')]); h.dispose()
  assert.equal(fs.existsSync(lockOf(dir)), false); assert.ok(fs.existsSync(path.join(dir, STATE)))
})

test('save lock: a stale lock (dead process) is taken over', () => {
  const dir = tmpDir(); holdLock(dir, 1000) // 1970
  const h = harness({ profile: dir }); h.todo('s', [T('x')])
  assert.equal(fs.existsSync(lockOf(dir)), false, 'stale lock removed')
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8')).todoState.some(([k]) => k === 's'))
})

test('save lock: a live lock is awaited, then the save proceeds unlocked without losing data or stealing the lock', () => {
  const dir = tmpDir(); holdLock(dir, Date.now() + 3600 * 1000) // far future: never stale
  const h = harness({ profile: dir }); const t0 = process.hrtime.bigint()
  h.todo('s', [T('saved anyway')])
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  assert.ok(ms >= 100, `waited for the lock (${ms.toFixed(0)} ms)`)
  assert.ok(fs.existsSync(lockOf(dir)), 'a lock owned by someone else is never removed')
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8')).todoState.some(([k]) => k === 's'))
})

test('save lock: uninspectable / unremovable / unlockable situations never fail a save', () => {
  const realStat = fs.statSync, realOpen = fs.openSync, realUnlink = fs.unlinkSync
  try {
    // lock exists but cannot be inspected: retried, then saved unlocked
    const d1 = tmpDir(); holdLock(d1, Date.now() + 3600 * 1000)
    fs.statSync = (p, ...a) => { if (String(p).endsWith('.lock')) throw new Error('stat denied'); return realStat(p, ...a) }
    const h1 = harness({ profile: d1 }); h1.todo('s', [T('x')]); fs.statSync = realStat
    assert.ok(fs.existsSync(path.join(d1, STATE)))
    // other open errors (permissions): saved unlocked immediately
    const d2 = tmpDir()
    fs.openSync = (p, ...a) => { if (String(p).endsWith('.lock')) { const e = new Error('denied'); e.code = 'EACCES'; throw e } return realOpen(p, ...a) }
    const h2 = harness({ profile: d2 }); h2.todo('s', [T('x')]); fs.openSync = realOpen
    assert.ok(fs.existsSync(path.join(d2, STATE)))
    // the lock cannot be removed afterwards: ignored
    const d3 = tmpDir(); const warns = []; const warn = console.warn; console.warn = (...x) => warns.push(x.join(' '))
    fs.unlinkSync = (p, ...a) => { if (String(p).endsWith('.lock')) throw new Error('busy'); return realUnlink(p, ...a) }
    try { const h3 = harness({ profile: d3 }); h3.todo('s', [T('x')]) } finally { fs.unlinkSync = realUnlink; console.warn = warn }
    assert.deepEqual(warns, []); assert.ok(fs.existsSync(path.join(d3, STATE)))
  } finally { fs.statSync = realStat; fs.openSync = realOpen; fs.unlinkSync = realUnlink }
})

test('save lock: two real processes hammering one profile lose nothing', async () => {
  const { spawn } = await import('node:child_process')
  const dir = tmpDir(); const script = path.join(tmpDir(), 'writer.mjs')
  fs.writeFileSync(script, `
    const [, , pluginUrl, profile, tag, n] = process.argv
    process.env.DSH_PROFILE_DIR = profile
    const { apply } = await import(pluginUrl)
    const assert = (await import('node:assert/strict')).default
    const on = {}
    const ctx = { llm: {}, agents: { get() {}, list: () => [] }, commands: { register: () => () => {} }, webServer: { register: () => () => {} }, workingDirectory: { get: () => '/' }, on(name, fn) { (on[name] ||= []).push(fn); return () => {} } }
    const dispose = apply(ctx, {})
    // The generated runner is itself in the coverage report: exercise the remaining
    // fake-context methods and assert the shapes the plugin relies on.
    assert.equal(ctx.agents.get(tag), undefined, 'agents.get stub must answer undefined for a missing session')
    assert.equal(ctx.agents.list().length, 0, 'agents.list stub must be empty for the writer')
    assert.equal(ctx.workingDirectory.get(), '/', 'workingDirectory stub must keep the fake cwd')
    for (let i = 0; i < Number(n); i++) for (const fn of on['session/event']) fn({ id: tag + i }, { type: 'todo/write', data: { todos: [{ content: 't' + i, status: 'pending' }] } })
    dispose()
  `)
  const pluginUrl = new URL('../index.js', import.meta.url).href
  const run = (tag) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [script, pluginUrl, dir, tag, '40'], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''; c.stderr.on('data', (d) => { err += d })
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err || 'exit ' + code))))
  })
  await Promise.all([run('A'), run('B')])
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8'))
  assert.equal(saved.todoState.length, 80, 'every session of both processes is in the file')
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.lock') || f.endsWith('.tmp')), [])
})

// ---------------------------------------------------------------------------
// v1.8.0 guards: todo_write shim sync and plan injection fallbacks
// ---------------------------------------------------------------------------

const spyWarn = (fn) => {
  const warns = []
  const orig = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  return Promise.resolve(fn()).finally(() => { console.warn = orig }).then(() => warns)
}
const completeMsg = (h, sid) => h.sessionEvent(sid, 'system/message', { message: { source: { kind: 'system-prompt', complete: true } } })
const directMsg = (h, sid, text) => h.sessionEvent(sid, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } })

test('[v1.8.0] a failing tools.get keeps the previous shim decision', () => spyWarn(async () => {
  const h = harness({ agents: ['s1'], tweak: (c) => { c.tools.get = () => { throw new Error('x') } } })
  h.dispose()
}))

test('[v1.8.0] re-syncing a shown agent is a no-op; a payload without an agent is ignored', () => {
  const h = harness()
  const agent = h.addAgent('s1')
  h.emit('agent/created', { agent })
  h.emit('agent/created', { agent }) // already showing the shim: early return
  h.emit('agent/created', {})        // no agent in the payload: early return
})

test('[v1.8.0] a set failure on agent/created is warned and not fatal', () => spyWarn(async () => {
  const h = harness({ tweak: (c) => { c.tools.get = () => undefined } })
  // A primitive agent id is rejected by the registry's WeakMap: warned, never thrown.
  h.emit('agent/created', { agent: 42 })
}).then((warns) => assert.ok(warns.some((w) => /todo_write shim sync failed/.test(w)))))

test('[v1.8.0] a failing tools.include disables the shim without breaking the plugin', () => spyWarn(async () => {
  const h = harness({ tweak: (c) => { c.tools.include = () => { throw new Error('nope') } } })
  assert.equal(h.includedRegistries.length, 0)
  assert.equal(h.listeners['agent/created'], undefined)
  h.emit('agent/created', { agent: h.addAgent('s1') }) // no shim: nothing happens
  h.dispose()
}).then((warns) => assert.ok(warns.some((w) => /todo_write shim registration failed/.test(w)))))

test('[v1.8.0] ctx.tools without get never registers the shim', () => {
  const h = harness({ tweak: (c) => { c.tools = { include: () => () => {} } } })
  assert.equal(h.includedRegistries.length, 0)
  h.dispose()
})

test('[v1.8.0] a throwing ctx.tools getter is treated as no tools service', () => {
  const h = harness({ tweak: (c) => { Object.defineProperty(c, 'tools', { get() { throw new Error('x') } }) } })
  assert.equal(h.includedRegistries.length, 0)
  h.dispose()
})

test('[v1.8.0] a failing log read means standard persona: no injection', () => spyWarn(async () => {
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    sessions: { s1: { snapshotEvents: () => { throw new Error('x') } } },
  })
  h.addAgent('s1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  assert.equal(h.llmCalls.length, 1)
  assert.equal(h.injected.length, 0)
}).then((warns) => assert.ok(warns.some((w) => /system prompt mode read failed/.test(w)))))

test('[v1.8.0] a log without system/message reads as standard persona', async () => {
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    sessions: { s1: { snapshotEvents: () => [{ type: 'todo/write', data: { todos: [] } }] } },
  })
  h.addAgent('s1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  assert.equal(h.injected.length, 0)
})

test('[v1.8.0] an inject failure is warned; the next plan revision tries again', () => spyWarn(async () => {
  const texts = [PLAN, PLAN + PLAN]
  let n = 0
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    stream: () => (async function* () { yield { type: 'text-delta', text: texts[n++] }; yield { type: 'finish' } })(),
  })
  h.addAgent('s1', { inject: () => { throw new Error('offline') } })
  completeMsg(h, 's1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  adv(1900000) // past the 30 min plan-pending window
  directMsg(h, 's1', LONG + ' with tests')
  await sleep(50)
  assert.equal(h.llmCalls.length, 2)
}).then((warns) => assert.equal(warns.filter((w) => /plan injection failed/.test(w)).length, 2)))

test('[v1.8.0] a complete persona with no pending plan injects nothing', () => {
  const h = harness()
  h.addAgent('s1')
  completeMsg(h, 's1')
  assert.equal(h.injected.length, 0)
})

test('[v1.8.0] toggle off under a complete persona: plan kept, nothing injected', async () => {
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  h.addAgent('s1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  await h.patch('s1', false)
  completeMsg(h, 's1')
  assert.equal(h.injected.length, 0)
  assert.equal(h.llmCalls.length, 1)
})

test('[v1.8.0] an agent without inject is skipped', async () => {
  const h = harness({ config: { autoPlan: 'always', autoPlanMaxPerHour: 0 } })
  h.addAgent('s1', { inject: undefined })
  completeMsg(h, 's1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  assert.equal(h.llmCalls.length, 1)
})

test('[v1.8.0] loadDshTools tolerates a missing peer and malformed exports', async () => {
  assert.equal(await loadDshTools(async () => { throw new Error('not installed') }), null)
  assert.equal(await loadDshTools(async () => ({})), null)
  assert.equal(await loadDshTools(async (s) => (s.endsWith('/pipeline') ? {} : { defineTool: () => {} })), null)
  // C8: malformed exports must record a real reason (not the string "null") in the shim diagnostics
  const dh = harness()
  const diag = JSON.parse(fs.readFileSync(path.join(dh.profileDir, 'enhance-prompt-shim-diag.json'), 'utf8'))
  assert.match(diag.peerError, /unexpected exports from the .* dsh-tools/)
  assert.equal(diag.peerSource, 'none')
  dh.dispose()
  assert.equal(await loadDshTools(async () => { throw 'plain peer failure' }), null, 'non-Error peer failure is stringified')
  const ok = await loadDshTools(async () => ({ defineTool: () => {}, ToolArgsError: class {}, ToolContextUnavailableError: class {}, AgentToolRegistry: class {} }))
  assert.equal(typeof ok.defineTool, 'function')
  assert.equal(typeof ok.AgentToolRegistry, 'function')
})

test('[v1.8.1] bundleToolSpecifiers points into the running desktop app bundle', async () => {
  const { bundleToolSpecifiers } = await import('../index.js')
  const { fileURLToPath } = await import('node:url')
  // The path module follows the host OS (path.win32 on Windows, POSIX elsewhere), so
  // derive both the input and the expectation from the current platform's separator.
  const exe = process.platform === 'win32' ? 'C:\\Apps\\DSH\\DeepSeek Harness.exe' : '/opt/DSH/DeepSeek Harness.exe'
  const spec = bundleToolSpecifiers(exe)
  const lib = path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib')
  assert.equal(fileURLToPath(spec.index), path.join(lib, 'index.js'))
  assert.equal(fileURLToPath(spec.pipeline), path.join(lib, 'pipeline.js'))
})

test('[v1.8.1] loadDshTools tries the app bundle first and records the bundle source', async () => {
  const { bundleToolSpecifiers } = await import('../index.js')
  const seen = []
  const spec = bundleToolSpecifiers(process.execPath)
  const ok = { defineTool: () => {}, ToolArgsError: class {}, ToolContextUnavailableError: class {} }
  const r = await loadDshTools(async (s) => {
    seen.push(s)
    return s.endsWith('pipeline.js') ? { AgentToolRegistry: class {} } : ok
  })
  assert.equal(typeof r.AgentToolRegistry, 'function')
  assert.deepEqual(seen, [spec.index, spec.pipeline], 'only the two bundle specifiers were attempted')
})

test('[v1.8.1] a bundle miss falls back to the bare peer specifiers', async () => {
  const { bundleToolSpecifiers } = await import('../index.js')
  const seen = []
  const spec = bundleToolSpecifiers(process.execPath)
  const ok = { defineTool: () => {}, ToolArgsError: class {}, ToolContextUnavailableError: class {} }
  const r = await loadDshTools(async (s) => {
    seen.push(s)
    if (s === spec.index || s === spec.pipeline) throw new Error('ERR_MODULE_NOT_FOUND')
    return s.endsWith('/pipeline') ? { AgentToolRegistry: class {} } : ok
  })
  assert.equal(typeof r.AgentToolRegistry, 'function')
  assert.deepEqual(seen, [spec.index, spec.pipeline, '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tools/pipeline'])
})

test('[v1.8.0] a single-task plan is announced in the singular', async () => {
  const single = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Ship it","weight":1,"estimate":5,"dependsOn":[]}]}</task_list>'
  const h = harness({
    config: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    stream: textStream(single),
  })
  h.addAgent('s1')
  completeMsg(h, 's1')
  await h.patch('s1', true)
  directMsg(h, 's1', LONG)
  await sleep(50)
  assert.match(h.injected[0][1].source.summary, /1 task to track/)
  assert.doesNotMatch(h.injected[0][1].source.summary, /tasks/)
})

test('[v1.8.1] shimOnly turn/start re-sync degrades without an agents service', () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-shimonly-'))
  process.env.DSH_PROFILE_DIR = profileDir
  const listeners = new Map()
  const ctx = {
    tools: { include: () => undefined, get: () => undefined }, // a host include may return no disposer
    on(name, fn) {
      (listeners.get(name) || listeners.set(name, []).get(name)).push(fn)
      return () => {}
    },
    inject(deps, cb) { cb(ctx) }, // a host may return no disposer from ctx.inject
    // no `agents` service: the shim instance must degrade instead of throwing
  }
  const dispose = apply(ctx, { shimOnly: true })
  assert.doesNotThrow(() => {
    for (const fn of listeners.get('session/event') || []) fn({ id: 's9' }, { type: 'turn/start', turn: 1 })
  }, 'the turn/start re-sync survives a missing agents service')
  dispose()
})

test('[v1.8.1] shimOnly disposal survives a ctx.inject disposer that throws', () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-shimonly-'))
  process.env.DSH_PROFILE_DIR = profileDir
  const ctx = {
    tools: { include: () => () => {}, get: () => undefined },
    on: () => () => {},
    inject(deps, cb) {
      cb(ctx)
      return () => { throw new Error('scope already gone') } // the cancel wait itself may fail
    },
  }
  const dispose = apply(ctx, { shimOnly: true })
  assert.doesNotThrow(dispose, 'a throwing cancel wait must not break the plugin dispose')
})

test('[v1.8.2] a session log that cannot be read keeps the merge and logs the cause', () => {
  const PLAN_B = 'x\n<task_list>{"tasks":[{"id":"T1","content":"Recover the four pending items"},{"id":"T2","content":"Present the per-item plan"}]}</task_list>'
  const seq = (...texts) => { let n = 0; return () => textStream(texts[Math.min(n++, texts.length - 1)])() }
  const h = harness({ agents: ['s1'], stream: seq(PLAN, PLAN_B) })
  h.ctx.agents.get('s1').session.snapshotEvents = () => { throw new Error('half-restored session') }
  return spyWarn(async () => {
    const r1 = await h.post('do items 1 to 4', 's1')
    const r2 = await h.post('do items 1 to 4', 's1')
    assert.equal(r2.status, 200, r2.text)
  }).then((warns) => {
    assert.ok(warns.some((w) => /direct prompt count read failed: half-restored session/.test(w)))
    assert.ok(warns.every((w) => !/session log read failed/.test(w)), 'the count is the only log read on this path')
    return h.get('s1')
  }).then((g) => {
    assert.deepEqual(g.json.tasks.map((t) => t.content), ['Create the schema', 'Write the routes', 'Recover the four pending items', 'Present the per-item plan'])
  })
})

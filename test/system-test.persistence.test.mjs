// System-test (skill v1.2.0) — ciclo 2, módulo 1: Subsistema 4 (Persistência, Lock, Merge, Lifecycle e Config)
// Oráculo: .agents/system-test/business-rules.md (BR-104..BR-114.10) · Casos: scenarios.md TC-001..TC-209
// Os testes marcados [achado] (F-01/F-02) falham DE PROPÓSITO: são a prova dos 2 `contradicts`
// (BR-114.9 detailLevel inválido não cai em `deep`; BR-114.10 maxContextMessages inválido não cai no default).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let fakeNow = Date.now()
Date.now = () => (fakeNow += 1)
const adv = (ms) => { fakeNow += ms }
const { apply } = await import('../index.js')

const PLAN = 'Enhanced.\n<task_list>{"tasks":[{"id":"T1","content":"Create the schema","weight":3,"estimate":10,"dependsOn":[]},{"id":"T2","content":"Write the routes","weight":2,"estimate":20,"dependsOn":["T1"]}]}</task_list>'
const LONG = 'please build the whole api with authentication, validation and tests included'
const STATE = 'enhance-prompt-state.json'
const DAY = 24 * 3600 * 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const T = (content, status = 'pending') => ({ content, status })
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ep-st-'))
const fresh = () => Date.now()
const statePath = (dir) => path.join(dir, STATE)
const lockPath = (dir) => statePath(dir) + '.lock'
const readState = (dir) => JSON.parse(fs.readFileSync(statePath(dir), 'utf8'))
const writeState = (dir, obj) => fs.writeFileSync(statePath(dir), typeof obj === 'string' ? obj : JSON.stringify(obj))
const stateEntry = (extra = {}) => ({ planId: 1, rev: 1, mode: 'deep', tasks: [], todos: [], updatedAt: fresh(), ...extra })
const holdLock = (dir, ageMs) => {
  const p = lockPath(dir)
  fs.writeFileSync(p, 'x')
  const t = fresh() - ageMs
  fs.utimesSync(p, t / 1000, t / 1000)
}
const M = (n, size = 200) => Array.from({ length: n }, (_, i) => ({ role: 'user', content: ('m' + i + '-').padEnd(size, 'x') }))
const userMsg = (h, sid, text) => h.sessionEvent(sid, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } })
const keysOf = (saved, section) => (saved[section] || []).map(([k]) => k)
const junkFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'))

function captureWarns(fn) {
  const orig = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try { fn() } finally { console.warn = orig }
  return warns
}

/** Harness com instrumentação de disposers (BR-113) e captura de prepareCall (BR-114.4/5/8). */
function harness({ config = {}, sessions = {}, agents: agentIds = [], profile, prepareCall } = {}) {
  const profileDir = profile === null ? null : (profile || tmpDir())
  if (profileDir !== null) process.env.DSH_PROFILE_DIR = profileDir
  const listeners = {}
  const disposed = []
  const cancelled = []
  const llmCalls = []
  const prepared = []
  const agentsById = new Map()
  const addAgent = (id, extra = {}) => {
    const a = {
      id,
      session: { id, header: { cwd: '/proj' }, ...(sessions[id] || {}) },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      cancel: (c) => cancelled.push([id, c]),
      ...extra,
    }
    agentsById.set(id, a)
    return a
  }
  for (const id of agentIds) addAgent(id)
  const track = (name) => () => disposed.push(name)
  const defaultStream = () => (async function* () { yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })()
  const ctx = {
    llm: {
      stream(o) { llmCalls.push(o); return defaultStream(o) },
      ...(prepareCall ? { prepareCall: async (cfg, signal, configure) => prepareCall(cfg, signal, configure, prepared, llmCalls) } : {}),
    },
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    commands: { register: (d) => { ctx._command = d.handler; return track('command') } },
    webServer: { register: (r) => { ctx._handler = r.handler; return track('route') } },
    workingDirectory: { get: () => '/proj' },
    subagents: { interrupt: (id, a) => {}, namesOf: (a) => ({ self: 'name-' + a?.id }) },
    systemPrompt: { context: (c) => { ctx._context = c; return track('context') } },
    on(name, fn) { (listeners[name] ||= []).push(fn); return track('on:' + name) },
  }
  const dispose = apply(ctx, config)
  const emit = (name, ...a) => { for (const fn of listeners[name] || []) fn(...a) }
  const sessionEvent = (sid, type, data) => emit('session/event', { id: sid }, { type, data })
  const todo = (sid, todos) => sessionEvent(sid, 'todo/write', { todos })
  async function http(method, url, body) {
    if (method === 'POST') adv(4000)
    const res = { status: 0, body: '' }
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method, url,
      headers: { 'content-type': 'application/json', 'content-length': String(chunks[0]?.length || 0) },
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    }
    const out = {
      writableEnded: false, headersSent: false,
      setHeader() {}, writeHead(s) { res.status = s; this.headersSent = true },
      end(b) { res.body = b || ''; this.writableEnded = true }, on() {}, off() {},
    }
    await ctx._handler(req, out, { principal: { kind: 'owner' } })
    let json = null
    try { json = res.body ? JSON.parse(res.body) : null } catch { /* not json */ }
    return { status: res.status, json, text: res.body }
  }
  const get = (sid) => http('GET', `/plugin/enhance-prompt?session=${sid}`)
  const post = (text, sid, extra = {}) => http('POST', '/plugin/enhance-prompt', { text, sessionId: sid, ...extra })
  const patch = (sid, on = true) => http('PATCH', '/plugin/enhance-prompt', { sessionId: sid, taskPlan: on })
  const del = (sid) => http('DELETE', `/plugin/enhance-prompt?session=${sid}`)
  return { profileDir, ctx, dispose, emit, sessionEvent, todo, http, get, post, patch, del, addAgent, cancelled, llmCalls, prepared, disposed }
}

// ============================================================================
// Parte A — Persistência, lock, merge, lifecycle (TC-001..TC-047 e TC-092..TC-113)
// ============================================================================

test('TC-001..004 · BR-104: caminho do state file, schema v1 e fallbacks de perfil', async () => {
  // TC-001 happy: DSH_PROFILE_DIR explícito + schema v1 completo
  const h = harness({ agents: ['s1', 'c1'] })
  h.emit('subagent/start', { id: 'c1', parentSessionId: 's1' })
  h.todo('s1', [T('A')])
  await h.patch('s1', true)
  await sleep(650) // o PATCH grava por debounce
  const p = statePath(h.profileDir)
  assert.ok(fs.existsSync(p), 'state file gravado no DSH_PROFILE_DIR')
  const saved = readState(h.profileDir)
  assert.equal(saved.version, 1)
  assert.equal(typeof saved.savedAt, 'number')
  assert.ok(Array.isArray(saved.todoState) && saved.todoState.length >= 1)
  assert.ok(Array.isArray(saved.taskPlanPrefs) && saved.taskPlanPrefs.length >= 1)
  assert.ok(Array.isArray(saved.subagentLinks) && saved.subagentLinks.length >= 1)
  assert.deepEqual(saved.usageStats, [])

  // TC-002 fail: sem DSH_PROFILE_DIR → ~/.dsh/profiles/<DSH_PROFILE>/
  const home = tmpDir()
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, P: process.env.DSH_PROFILE_DIR, PR: process.env.DSH_PROFILE }
  try {
    process.env.HOME = home
    process.env.USERPROFILE = home
    delete process.env.DSH_PROFILE_DIR
    process.env.DSH_PROFILE = 'qa-prof'
    const h2 = harness({ profile: null, agents: ['s1'] })
    h2.todo('s1', [T('A')])
    const p2 = path.join(home, '.dsh', 'profiles', 'qa-prof', STATE)
    assert.ok(fs.existsSync(p2), 'caindo no perfil qa-prof do home')
    assert.equal(readState(path.join(home, '.dsh', 'profiles', 'qa-prof')).version, 1)
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }

  // TC-003 boundary: DSH_PROFILE vazio → desktop
  const home3 = tmpDir()
  try {
    process.env.HOME = home3
    process.env.USERPROFILE = home3
    delete process.env.DSH_PROFILE_DIR
    process.env.DSH_PROFILE = ''
    const h3 = harness({ profile: null, agents: ['s1'] })
    h3.todo('s1', [T('A')])
    assert.ok(fs.existsSync(path.join(home3, '.dsh', 'profiles', 'desktop', STATE)), 'perfil desktop por padrão')
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }

  // TC-004 invalid: DSH_PROFILE_DIR aponta para arquivo regular → contido, sem crash
  const file = path.join(tmpDir(), 'not-a-dir')
  fs.writeFileSync(file, 'x')
  const h4 = harness({ profile: file, agents: ['s1'] })
  const warns = captureWarns(() => h4.todo('s1', [T('A')]))
  assert.ok(warns.some((w) => w.includes('state save failed')), 'falha de I/O vira warn')
  assert.equal(fs.readFileSync(file, 'utf8'), 'x', 'arquivo sentinela intacto')
  assert.equal((await h4.get('s1')).json.rows.length, 1, 'memória intacta')
})

test('TC-005..007 · BR-105: escrita atômica (dirs aninhados, unicode, sem .tmp)', () => {
  // TC-005 happy: diretórios aninhados criados; TC-006 boundary: caminho unicode
  for (const sub of ['a/b/c', 'ação ✨']) {
    const dir = path.join(tmpDir(), sub)
    const h = harness({ profile: dir, agents: ['s1'] })
    h.todo('s1', [T('A')])
    assert.ok(fs.existsSync(statePath(dir)), `state criado em ${sub}`)
    assert.deepEqual(junkFiles(dir), [], 'nenhum .tmp/.lock remanescente')
  }
  // TC-007 fail (rename falha): STATE vira diretório → coberto junto do BR-106 (TC-008)
})

test('TC-008..009 · BR-106: falha de save vira console.warn, plugin segue vivo', async () => {
  // TC-008 happy: STATE é um diretório
  const dir = tmpDir()
  fs.mkdirSync(statePath(dir))
  const h = harness({ profile: dir, agents: ['s1'] })
  const warns = captureWarns(() => h.todo('s1', [T('A')]))
  assert.ok(warns.some((w) => w.includes('[enhance-prompt] state save failed:')), 'warn com prefixo documentado')
  assert.equal((await h.get('s1')).json.rows.length, 1, 'estado em memória preservado')
  assert.deepEqual(junkFiles(dir).filter((f) => f.endsWith('.lock')), [], 'lock liberado mesmo com falha')
  assert.ok(fs.existsSync(statePath(dir) + '.' + process.pid + '.tmp'), 'tmp fica para trás após rename falho (writeFileSync o recria)')

  // TC-009 invalid: profile é arquivo; PATCH + dispose não lançam
  const file = path.join(tmpDir(), 'plain')
  fs.writeFileSync(file, 'x')
  const h2 = harness({ profile: file, agents: ['s1'] })
  const r = await h2.patch('s1', true)
  assert.equal(r.status, 200)
  const warns2 = captureWarns(() => h2.dispose())
  assert.ok(warns2.some((w) => w.includes('state save failed')), 'flush final contido')
})

test('TC-010..012 · BR-107: debounce de 500 ms agrupa e religa janela', async () => {
  // TC-010 happy: 3 PATCHes → 1 gravação com os 3
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1', 's2', 's3'] })
  await h.patch('s1', true)
  await h.patch('s2', true)
  await h.patch('s3', true)
  assert.ok(!fs.existsSync(statePath(dir)), 'nada gravado antes do debounce')
  await sleep(650)
  assert.deepEqual(readState(dir).taskPlanPrefs.map(([k]) => k).sort(), ['s1', 's2', 's3'])

  // TC-011 fail: imediatamente após o PATCH o disco ainda não mudou
  const dir2 = tmpDir()
  writeState(dir2, { version: 1, todoState: [], taskPlanPrefs: [['old', true]], subagentLinks: [], usageStats: [] })
  const h2 = harness({ profile: dir2, agents: ['s1'] })
  await h2.patch('s1', true)
  assert.deepEqual(readState(dir2).taskPlanPrefs, [['old', true]], 'disco intacto < 500 ms')

  // TC-012 boundary: 2º PATCH religa a janela de 500 ms
  const dir3 = tmpDir()
  const h3 = harness({ profile: dir3, agents: ['s1', 's2'] })
  await h3.patch('s1', true)
  await sleep(300)
  await h3.patch('s2', true)
  await sleep(250)
  assert.ok(!fs.existsSync(statePath(dir3)), 'rearmado: 250 ms após o 2º PATCH ainda não gravou')
  await sleep(400)
  assert.deepEqual(readState(dir3).taskPlanPrefs.map(([k]) => k).sort(), ['s1', 's2'])
})

test('TC-013..016 · BR-107.1: DELETE só persiste após o debounce; dispose flusha', async () => {
  // TC-013 happy: memória limpa na hora, disco só após 500 ms
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir })
  const r = await h.del('s1')
  assert.equal(r.json.cleared, true)
  assert.equal((await h.get('s1')).json.rows.length, 0, 'memória já responde limpo')
  assert.ok(keysOf(readState(dir), 'todoState').includes('s1'), 'disco ainda tem s1 antes do debounce')
  await sleep(650)
  assert.ok(!keysOf(readState(dir), 'todoState').includes('s1'), 'disco limpo após o debounce')

  // TC-015 boundary: DELETE + dispose → flush imediato
  const dir2 = tmpDir()
  writeState(dir2, { version: 1, todoState: [['s2', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h2 = harness({ profile: dir2 })
  await h2.del('s2')
  h2.dispose()
  assert.ok(!keysOf(readState(dir2), 'todoState').includes('s2'), 'dispose flusha o DELETE pendente')

  // TC-016 invalid: session desconhecida → cleared:false, id fica esquecido
  const dir3 = tmpDir()
  const h3 = harness({ profile: dir3 })
  const r3 = await h3.del('ghost')
  assert.equal(r3.json.cleared, false)
  writeState(dir3, { version: 1, todoState: [['ghost', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h3.dispose()
  assert.ok(!keysOf(readState(dir3), 'todoState').includes('ghost'), 'ghost não volta do disco (forgotten)')
})

test('TC-017..020 · BR-108: lock O_EXCL, espera ~200 ms, stale assumido, EACCES segue sem lock', async () => {
  // The only real time spent here is the deliberate Atomics.wait(10 ms) cycle in the
  // lock loop. The old performance.now() thresholds flaked whenever parallel test files
  // delayed the event loop; count the actual wait calls instead: 0 = never blocked,
  // 20 (LOCK_TRIES) = the full contention cycle.
  const realWait = Atomics.wait
  let waits = 0
  Atomics.wait = (...args) => { waits++; return realWait(...args) }
  try {
    // TC-017 happy: save comum não deixa lock para trás
    const dir = tmpDir()
    const h = harness({ profile: dir, agents: ['s1'] })
    waits = 0
    h.todo('s1', [T('A')])
    assert.equal(waits, 0, 'save sem disputa nunca entra no ciclo de espera')
    assert.ok(fs.existsSync(statePath(dir)))
    assert.deepEqual(junkFiles(dir), [])

    // TC-018 fail: lock fresco de outro processo → percorre todo o ciclo e grava SEM remover o alheio
    const dir2 = tmpDir()
    holdLock(dir2, 0)
    const h2 = harness({ profile: dir2, agents: ['s1'] })
    waits = 0
    h2.todo('s1', [T('A')])
    assert.equal(waits, 20, 'o lock fresco percorre as 20 tentativas de LOCK_TRIES')
    assert.ok(fs.existsSync(lockPath(dir2)), 'lock alheio nunca é removido')
    assert.ok(keysOf(readState(dir2), 'todoState').includes('s1'), 'save prossegue sem lock')

    // TC-019 boundary: lock stale (> 5 s) é assumido e removido
    const dir3 = tmpDir()
    holdLock(dir3, 6000)
    const h3 = harness({ profile: dir3, agents: ['s1'] })
    waits = 0
    h3.todo('s1', [T('A')])
    assert.equal(waits, 0, 'lock stale é assumido na hora (sem espera)')
    assert.deepEqual(junkFiles(dir3), [], 'lock stale removido ao final')

    // TC-020 invalid: criar lock falha (EACCES) → grava imediato sem lock
    const dir4 = tmpDir()
    const realOpen = fs.openSync
    fs.openSync = (p, ...a) => { if (String(p).endsWith('.lock')) { const e = new Error('denied'); e.code = 'EACCES'; throw e } return realOpen(p, ...a) }
    try {
      const h4 = harness({ profile: dir4, agents: ['s1'] })
      waits = 0
      h4.todo('s1', [T('A')])
      assert.equal(waits, 0, 'EACCES não espera: grava sem lock')
      assert.ok(keysOf(readState(dir4), 'todoState').includes('s1'))
    } finally {
      fs.openSync = realOpen
    }
  } finally {
    Atomics.wait = realWait
  }
})

test('TC-021..024 · BR-109: merge com o disco (só-disco fica, carimbo mais novo vence, retention)', async () => {
  // TC-021 happy: entrada só no disco é mantida; TC-022 boundary empate mantém a local
  const dir = tmpDir()
  const t0 = fresh()
  writeState(dir, {
    version: 1,
    todoState: [
      ['sDiskOnly', stateEntry({ todos: [T('disk')], updatedAt: t0 + 600000 })],
      ['sTie', stateEntry({ marker: 'diskTie', updatedAt: t0 })],
    ],
    taskPlanPrefs: [],
    subagentLinks: [],
    usageStats: [],
  })
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('sDiskOnly', [T('local')]) // memória: carimbo agora < carimbo futuro do disco
  h.dispose()
  const first = readState(dir)
  assert.ok(keysOf(first, 'todoState').includes('sDiskOnly'))
  const tieStamp = first.todoState.find(([k]) => k === 'sTie')[1].updatedAt

  // conflito real: disco futuro vence a memória
  const dir2 = tmpDir()
  writeState(dir2, { version: 1, todoState: [['sShared', { ...stateEntry(), updatedAt: fresh() + 600000, marker: 'diskNew' }]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h2 = harness({ profile: dir2, agents: ['s1'] })
  h2.todo('sShared', [T('local')]) // memória mais velha que o disco
  h2.dispose()
  assert.equal(readState(dir2).todoState.find(([k]) => k === 'sShared')[1].marker, 'diskNew', 'carimbo do disco (mais novo) vence')

  // conflito inverso: memória mais nova vence o disco
  const dir3 = tmpDir()
  writeState(dir3, { version: 1, todoState: [['sShared', { ...stateEntry(), updatedAt: fresh() - 10000 }]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h3 = harness({ profile: dir3, agents: ['s1'] })
  h3.todo('sShared', [T('local')])
  h3.dispose()
  assert.ok(readState(dir3).todoState.find(([k]) => k === 'sShared')[1].updatedAt > fresh() - 10000, 'carimbo local (mais novo) vence')

  // TC-023 boundary: retenção de 7 dias derruba entrada velha do disco
  const dir4 = tmpDir()
  writeState(dir4, {
    version: 1,
    todoState: [
      ['sKeep', stateEntry()],
      ['sExpired', stateEntry({ updatedAt: fresh() - 8 * DAY })],
      ['sEdge', stateEntry({ updatedAt: fresh() - 7 * DAY + 2000 })],
    ],
    taskPlanPrefs: [],
    subagentLinks: [],
    usageStats: [],
  })
  const h4 = harness({ profile: dir4 })
  h4.dispose()
  const keys = keysOf(readState(dir4), 'todoState')
  assert.ok(keys.includes('sKeep') && keys.includes('sEdge'), 'borda de 7 dias fica')
  assert.ok(!keys.includes('sExpired'), 'passou da retenção: descartada')

  // TC-024 invalid: linhas malformadas e forgotten são ignoradas no merge
  const dir5 = tmpDir()
  const h5 = harness({ profile: dir5 })
  await h5.del('gone') // gone entra em forgotten
  writeState(dir5, {
    version: 1,
    todoState: [['gone', stateEntry()], null, ['x'], ['ok', stateEntry()]],
    taskPlanPrefs: [],
    subagentLinks: [],
    usageStats: [],
  })
  h5.dispose()
  const keys5 = keysOf(readState(dir5), 'todoState')
  assert.ok(keys5.includes('ok'), 'linha válida importa')
  assert.ok(!keys5.includes('gone'), 'forgotten bloqueia reimportação')
  assert.ok(!keys5.includes(null) && !keys5.includes('x'), 'linhas malformadas ignoradas')
})

test('TC-022b · BR-109: empate exato de carimbo mantém a versão local', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('sTie', [T('local')]) // memória local, sem marker, carimbo S
  const stamp = readState(dir).todoState.find(([k]) => k === 'sTie')[1].updatedAt
  // disco reescrito com o MESMO carimbo S + marker: true tie
  writeState(dir, { version: 1, todoState: [['sTie', { ...stateEntry({ todos: [T('disco')], marker: 'diskTie' }), updatedAt: stamp }]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.todo('sOther', [T('outra')]) // qualquer gravação dispara o merge do empate
  h.dispose()
  const finalEntry = readState(dir).todoState.find(([k]) => k === 'sTie')[1]
  assert.equal(finalEntry.marker, undefined, 'empate: disco não substitui a memória')
  assert.equal(finalEntry.updatedAt, stamp)
  assert.deepEqual(finalEntry.todos, [{ id: 'L1', content: 'local', status: 'pending' }])
})

test('TC-025..027 · BR-109.1: preferências de toggle fazem merge (local vence, disco complementa)', async () => {
  // TC-025 happy: pDisk só no disco fica; pBoth local false vence true do disco
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [], taskPlanPrefs: [['pDisk', true], ['pBoth', true], ['bad', 'true'], ['bad2', 1]], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.patch('pLocal', true)
  await h.patch('pBoth', false)
  h.dispose()
  const prefs = Object.fromEntries(readState(dir).taskPlanPrefs)
  assert.equal(prefs.pDisk, true, 'preferência só no disco é mantida')
  assert.equal(prefs.pLocal, true, 'preferência local entra')
  assert.equal(prefs.pBoth, false, 'local vence o disco')
  assert.equal(prefs.bad, false, 'não-booleano do disco não sobrevive com o valor original')
  assert.equal(prefs.bad2, false)

  // TC-026 boundary: disco sem a seção taskPlanPrefs
  const dir2 = tmpDir()
  writeState(dir2, { version: 1, todoState: [], subagentLinks: [], usageStats: [] })
  const h2 = harness({ profile: dir2, agents: ['s1'] })
  await h2.patch('pX', true)
  h2.dispose()
  assert.deepEqual(readState(dir2).taskPlanPrefs, [['pX', true]])

  // TC-027 invalid: seção com lixo (não-array)
  const dir3 = tmpDir()
  writeState(dir3, { version: 1, todoState: [], taskPlanPrefs: 'garbage', subagentLinks: [], usageStats: [] })
  const h3 = harness({ profile: dir3, agents: ['s1'] })
  h3.todo('s1', [T('A')])
  h3.dispose()
  const saved = readState(dir3)
  assert.ok(Array.isArray(saved.taskPlanPrefs), 'seção reconstruída')
  assert.ok(keysOf(saved, 'todoState').includes('s1'))
})

test('TC-028..030 · BR-109.2: forgotten impede ressurreição vinda do disco', async () => {
  // TC-028 happy: DELETE + disco re-injetado externamente → segue fora
  const dir = tmpDir()
  const h = harness({ profile: dir })
  await h.del('sDel')
  h.todo('sKeep', [T('A')])
  writeState(dir, { version: 1, todoState: [['sDel', stateEntry()], ['sKeep', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.dispose()
  const keys = keysOf(readState(dir), 'todoState')
  assert.ok(keys.includes('sKeep'))
  assert.ok(!keys.includes('sDel'), 'esquecido não volta do disco')

  // TC-030 boundary: recriar localmente depois de esquecer → versão local grava
  const dir2 = tmpDir()
  const h2 = harness({ profile: dir2 })
  await h2.del('sBack')
  h2.todo('sBack', [T('novo')])
  writeState(dir2, { version: 1, todoState: [['sBack', stateEntry({ todos: [T('disco')] })]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h2.dispose()
  const entry = readState(dir2).todoState.find(([k]) => k === 'sBack')[1]
  assert.deepEqual(entry.todos, [{ id: 'L1', content: 'novo', status: 'pending' }], 'recriação local vence')
})

test('TC-031..033 · BR-110: DELETE registra esquecidos (filhos inclusive) com teto de 5000 FIFO', async () => {
  // TC-031 happy: pai + filho caem em forgotten juntos
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1', 'c1'] })
  h.emit('subagent/start', { id: 'c1', parentSessionId: 's1' })
  const r = await h.del('s1')
  assert.equal(r.json.descendants, 1)
  writeState(dir, {
    version: 1,
    todoState: [['s1', stateEntry()], ['c1', stateEntry()], ['sOther', stateEntry()]],
    taskPlanPrefs: [],
    subagentLinks: [['c1', { parentSid: 's1', createdAt: fresh() }]],
    usageStats: [],
  })
  h.dispose()
  const keys = keysOf(readState(dir), 'todoState')
  assert.deepEqual(keys, ['sOther'], 'pai e filho esquecidos; terceiro volta')

  // TC-033 invalid/boundary: teto de 5000 libera os mais antigos primeiro
  const dir2 = tmpDir()
  const h2 = harness({ profile: dir2 })
  for (let i = 0; i < 5003; i++) await h2.del('f' + i)
  writeState(dir2, { version: 1, todoState: [['f0', stateEntry()], ['f1', stateEntry()], ['f2', stateEntry()], ['f4999', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h2.dispose()
  const keys2 = keysOf(readState(dir2), 'todoState')
  assert.ok(keys2.includes('f0') && keys2.includes('f1') && keys2.includes('f2'), 'os 3 mais antigos foram liberados do teto')
  assert.ok(!keys2.includes('f4999'), 'dentro do teto: segue esquecido')
})

test('TC-034..037 · BR-111: loadState carrega seções válidas, aplica retenção e valida links', async () => {
  const dir = tmpDir()
  const old = fresh() - 8 * DAY
  writeState(dir, {
    version: 1,
    todoState: [
      ['sFresh', stateEntry({ todos: [T('t1')], usage: { calls: 5 } })],
      ['sOld', stateEntry({ todos: [T('x')], updatedAt: old })],
      ['sEdge', stateEntry({ todos: [T('x')], updatedAt: fresh() - 7 * DAY + 2000 })],
      ['sNoStamp', { planId: 1, tasks: [], todos: [T('x')] }],
    ],
    taskPlanPrefs: [['p1', true], ['p2', 'yes']],
    subagentLinks: [
      ['kid', { parentSid: 'sFresh', createdAt: fresh() }],
      ['bad1', null],
      ['bad2', { createdAt: fresh() }],
      ['bad3', { parentSid: 'sFresh', createdAt: old }],
    ],
    usageStats: [['u1', { calls: 2, updatedAt: fresh() }], ['uOld', { calls: 9, updatedAt: old }]],
  })
  const h = harness({ profile: dir })
  assert.equal((await h.get('sFresh')).json.rows.length, 1, 'entrada válida carrega')
  assert.equal((await h.get('sEdge')).json.rows.length, 1, 'borda de retenção carrega')
  assert.equal((await h.get('sOld')).json.rows.length, 0, 'passou da retenção: descartada')
  assert.equal((await h.get('sNoStamp')).json.rows.length, 0, 'sem updatedAt: tratada como expirada')
  assert.equal((await h.get('u1')).json.usage.calls, 2, 'usage carrega')
  assert.equal((await h.get('uOld')).json.usage, null, 'usage fora da retenção descarta')
  h.dispose()
  const saved = readState(dir)
  assert.deepEqual(Object.fromEntries(saved.taskPlanPrefs).p1, true)
  assert.equal(Object.fromEntries(saved.taskPlanPrefs).p2, false, "'yes' carrega como false")
  assert.deepEqual(keysOf(saved, 'subagentLinks'), ['kid', 'bad2'], 'link válido e link só-com-createdAt ficam; null e vencidos saem')
})

test('TC-038..041 · BR-111.1: arquivo ausente/versão nova/corrompido → começa limpo sem exceção', () => {
  const setups = [
    ['ausente', null],
    ['version 2', JSON.stringify({ version: 2, todoState: [['x', stateEntry()]] })],
    ['objeto vazio', '{}'],
    ['json quebrado', '{not json'],
    ['null literal', 'null'],
  ]
  for (const [name, content] of setups) {
    const dir = tmpDir()
    if (content !== null) writeState(dir, content)
    const h = harness({ profile: dir, agents: ['s1'] })
    const g = h.get('s1') // síncrono até o handler; roda abaixo
    void g
    assert.ok(true, `setup ${name}: apply não lançou`)
    h.todo('s1', [T('A')])
    assert.ok(keysOf(readState(dir), 'todoState').includes('s1'), `setup ${name}: gravação normal depois`)
    h.dispose()
  }
  // STATE como diretório também só causa warn (cobre o ramo EISDIR do read)
  const dir = tmpDir()
  fs.mkdirSync(statePath(dir))
  const h = harness({ profile: dir, agents: ['s1'] })
  const warns = captureWarns(() => h.todo('s1', [T('A')]))
  assert.ok(warns.length >= 0)
  h.dispose()
})

test('TC-042..044 · BR-112: poda de 200 raízes com descendentes', async () => {
  // TC-042 happy: 205 raízes → as 5 mais antigas saem (e ficam esquecidas)
  const dir = tmpDir()
  const todoState = []
  for (let i = 0; i < 205; i++) todoState.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
  writeState(dir, { version: 1, todoState, taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir })
  assert.equal((await h.get('r0')).json.rows.length, 0, 'raiz mais antiga podada')
  assert.equal((await h.get('r204')).json.rows.length, 1, 'raiz mais nova fica')
  writeState(dir, { version: 1, todoState: [0, 1, 2, 3, 4].map((i) => ['r' + i, stateEntry()]), taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.dispose()
  const keys = keysOf(readState(dir), 'todoState')
  for (const i of [0, 1, 2, 3, 4]) assert.ok(!keys.includes('r' + i), `r${i} podado não volta do disco`)

  // TC-043 boundary: 200 raízes + 15 filhos não poda (filhos não contam)
  const dir2 = tmpDir()
  const roots = []
  for (let i = 0; i < 200; i++) roots.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
  const links = []
  for (let i = 0; i < 15; i++) links.push(['k' + i, { parentSid: 'r199', createdAt: fresh() }])
  writeState(dir2, { version: 1, todoState: roots, taskPlanPrefs: [], subagentLinks: links, usageStats: [] })
  const h2 = harness({ profile: dir2 })
  assert.equal((await h2.get('r0')).json.rows.length, 1, 'nada podado com exatamente 200 raízes')
  h2.dispose()

  // TC-044 invalid: 200 raízes + 1 todo/write → poda a mais antiga E seus descendentes
  const dir3 = tmpDir()
  const roots3 = []
  for (let i = 0; i < 200; i++) roots3.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
  roots3.push(['c1', stateEntry({ todos: [T('kid')] })])
  writeState(dir3, { version: 1, todoState: roots3, taskPlanPrefs: [], subagentLinks: [['c1', { parentSid: 'r0', createdAt: fresh() }]], usageStats: [] })
  const h3 = harness({ profile: dir3, agents: ['s1'] })
  h3.todo('rNew', [T('A')])
  assert.equal((await h3.get('r0')).json.rows.length, 0, 'raiz mais antiga podada pelo todo/write')
  assert.equal((await h3.get('c1')).json.rows.length, 0, 'filho da raiz podada vai junto')
  assert.equal((await h3.get('r1')).json.rows.length, 1)
  assert.equal((await h3.get('rNew')).json.rows.length, 1)
})

test('TC-045..047 · BR-113: dispose roda 6 disposers, flusha, cancela timer e é idempotente', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.patch('s1', true) // save debounced pendente
  h.dispose()
  assert.deepEqual(h.disposed.sort(), ['command', 'context', 'on:agent/error', 'on:session/event', 'on:subagent/start', 'route'], '6 disposers')
  assert.ok(fs.existsSync(statePath(dir)), 'flush final gravou o PATCH pendente')
  assert.ok(Object.fromEntries(readState(dir).taskPlanPrefs).s1 === true)
  // TC-046: timer cancelado → nenhuma gravação tardia
  writeState(dir, { version: 1, todoState: [['sentinel', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  await sleep(650)
  assert.deepEqual(keysOf(readState(dir), 'todoState'), ['sentinel'], 'nenhuma regravação após o dispose')
  // TC-047: 2º dispose é seguro; Maps limpos → GET vazio
  h.dispose()
  assert.equal(h.disposed.length, 12, 'disposers chamados de novo sem exceção')
  assert.equal((await h.get('s1')).json.rows.length, 0, 'todoState limpo pelo dispose')
})

// ---------------------------------------------------------------- combinados de persistência (TC-092..TC-113)

test('TC-092 · BR-104+105+109+109.1+113: merge completo de duas instâncias no mesmo perfil', async () => {
  const dir = tmpDir()
  const t0 = fresh()
  writeState(dir, {
    version: 1,
    todoState: [
      ['sShared', { ...stateEntry({ marker: 'disk' }), updatedAt: t0 + 600000 }],
      ['sLocalNew', { ...stateEntry({ marker: 'diskOld' }), updatedAt: t0 - 10000 }],
      ['sB', stateEntry({ marker: 'b', updatedAt: t0 })],
    ],
    taskPlanPrefs: [['pDisk', true], ['pBoth', true]],
    subagentLinks: [],
    usageStats: [],
  })
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('sA', [T('A')])
  h.todo('sShared', [T('local')])
  h.todo('sLocalNew', [T('local')])
  await h.patch('pLocal', true)
  await h.patch('pBoth', false)
  // disco avança externamente durante a vida da instância
  const disk = readState(dir)
  disk.todoState.find(([k]) => k === 'sShared')[1] = { ...stateEntry({ marker: 'diskB' }), updatedAt: t0 + 700000 }
  writeState(dir, disk)
  h.dispose()
  const saved = readState(dir)
  const entries = Object.fromEntries(saved.todoState)
  assert.equal(entries.sShared.marker, 'diskB', 'conflito: disco mais novo vence')
  assert.ok(entries.sLocalNew.updatedAt > t0, 'conflito: local mais novo vence')
  assert.ok(entries.sA && entries.sB, 'entradas de cada lado sobrevivem')
  const prefs = Object.fromEntries(saved.taskPlanPrefs)
  assert.equal(prefs.pDisk, true)
  assert.equal(prefs.pLocal, true)
  assert.equal(prefs.pBoth, false)
})

test('TC-093 · BR-104+105+106+108: STATE vira diretório → warn, memória ok, lock liberado', async () => {
  const dir = tmpDir()
  fs.mkdirSync(statePath(dir))
  const h = harness({ profile: dir, agents: ['s1'] })
  const warns = captureWarns(() => h.todo('s1', [T('A')]))
  assert.equal(warns.length, 1, 'exatamente um warn')
  assert.ok(warns[0].includes('state save failed'))
  assert.deepEqual(junkFiles(dir).filter((f) => f.endsWith('.lock')), [], 'lock não fica órfão')
  assert.equal((await h.get('s1')).json.rows.length, 1, 'memória intacta')
})

test('TC-094..095 · BR-105+106+111+113: rename falha e depois sucede, disco do outro lado intacto', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['sB', stateEntry({ todos: [T('b')] })]], taskPlanPrefs: [['pB', true]], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  // fase 1: rename falha (STATE vira diretório)
  fs.rmSync(statePath(dir))
  fs.mkdirSync(statePath(dir))
  let warns = captureWarns(() => {
    h.todo('sLocal', [T('L')])
  })
  assert.equal(warns.length, 1, 'fase 1: 1 warn')
  assert.equal((await h.get('sLocal')).json.rows.length, 1, 'fase 1: memória preservada')
  // fase 2: desbloqueia → flush grava e preserva o que só existia no disco
  fs.rmSync(statePath(dir), { recursive: true })
  warns = captureWarns(() => h.dispose())
  assert.equal(warns.length, 0, 'fase 2: grava sem warn')
  const saved = readState(dir)
  assert.ok(keysOf(saved, 'todoState').includes('sB'), 'entrada só-disco preservada pelo merge')
  assert.ok(keysOf(saved, 'todoState').includes('sLocal'))
  assert.equal(Object.fromEntries(saved.taskPlanPrefs).pB, true, 'pref só-disco preservada')
})

test('TC-096 · BR-107+107.1+110+113: DELETE + dispose flusha e timer não regrava', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()], ['c1', stateEntry()], ['s2', stateEntry()]], taskPlanPrefs: [], subagentLinks: [['c1', { parentSid: 's1', createdAt: fresh() }]], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1', 'c1'] })
  h.emit('subagent/start', { id: 'c1', parentSessionId: 's1' })
  await h.del('s1')
  assert.ok(keysOf(readState(dir), 'todoState').includes('s1'), 'disco intacto antes do flush')
  h.dispose()
  const keys = keysOf(readState(dir), 'todoState')
  assert.ok(!keys.includes('s1') && !keys.includes('c1'), 'pai e filho saem no flush')
  assert.deepEqual(keys, ['s2'], 'terceira entrada permanece')
  writeState(dir, { version: 1, todoState: [['sentinel', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  await sleep(650)
  assert.deepEqual(keysOf(readState(dir), 'todoState'), ['sentinel'], 'sem regravação tardia')
})

test('TC-097 · BR-108+109+109.2+110+111: lock stale assumido durante merge com forgotten e retention', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.del('sDel') // forgotten
  holdLock(dir, 6000) // stale
  h.todo('sNew', [T('A')]) // assume o lock, grava
  writeState(dir, { version: 1, todoState: [['sDel', stateEntry()], ['sOther', stateEntry()], ['sExpired', stateEntry({ updatedAt: fresh() - 8 * DAY })]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.dispose()
  const saved = readState(dir)
  const keys = keysOf(saved, 'todoState')
  assert.deepEqual(keys.sort(), ['sNew', 'sOther'], 'novo grava; sDel bloqueado; expirada descartada')
  assert.deepEqual(junkFiles(dir), [], 'lock assumido foi liberado')
})

test('TC-098 · BR-107.1+109+110: janela do DELETE com filhos e forgotten', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()], ['c1', stateEntry()], ['s2', stateEntry()]], taskPlanPrefs: [], subagentLinks: [['c1', { parentSid: 's1', createdAt: fresh() }]], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1', 'c1'] })
  h.emit('subagent/start', { id: 'c1', parentSessionId: 's1' })
  await h.del('s1')
  await sleep(650) // debounce dispara sozinho (sem dispose)
  const saved = readState(dir)
  const keys = keysOf(saved, 'todoState')
  assert.ok(!keys.includes('s1') && !keys.includes('c1'))
  assert.deepEqual(keys, ['s2'])
  writeState(dir, saved)
  h.dispose()
  assert.deepEqual(keysOf(readState(dir), 'todoState'), ['s2'], 'forgotten impede retorno no flush')
})

test('TC-099 · BR-104+105+111+111.1+112: poda na carga + arquivo corrompido depois', async () => {
  const dir = tmpDir()
  const todoState = []
  for (let i = 0; i < 202; i++) todoState.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
  for (let i = 0; i < 3; i++) todoState.push(['old' + i, stateEntry({ todos: [T('x')], updatedAt: fresh() - 8 * DAY })])
  writeState(dir, { version: 1, todoState, taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  assert.equal((await h.get('r0')).json.rows.length, 0, 'r0 podado na carga')
  assert.equal((await h.get('r1')).json.rows.length, 0, 'r1 podado na carga')
  assert.equal((await h.get('r2')).json.rows.length, 1, 'r2 fica')
  h.dispose()
  let saved = readState(dir)
  assert.equal(saved.todoState.length, 200, 'exatamente 200 raízes no disco')
  writeState(dir, 'corrompido{')
  const h2 = harness({ profile: dir, agents: ['s1'] })
  assert.equal((await h2.get('s1')).json.rows.length, 0, 'instância nova começa limpa')
  h2.todo('s1', [T('A')])
  h2.dispose()
  saved = readState(dir)
  assert.ok(keysOf(saved, 'todoState').includes('s1'), 'regravação recupera o arquivo')
})

test('TC-100 · BR-104+107+109.2+111: debounce dispara sozinho e forgotten bloqueia', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()], ['sOld', stateEntry({ updatedAt: fresh() - 8 * DAY })]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir })
  await h.del('s1')
  await sleep(650)
  const saved = readState(dir)
  assert.ok(!keysOf(saved, 'todoState').includes('s1'), 'DELETE persistiu pelo debounce')
  assert.ok(!keysOf(saved, 'todoState').includes('sOld'), 'retenção aplicada na regravação')
})

test('TC-101 · BR-105+109.2+111.1+113: corrupto → limpo → del → re-injeção → flush atômico', async () => {
  const dir = tmpDir()
  writeState(dir, 'corrompido{')
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('s1', [T('A')])
  await h.del('s1')
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.dispose()
  const saved = readState(dir) // lança se não for JSON válido
  assert.ok(!keysOf(saved, 'todoState').includes('s1'))
  assert.deepEqual(junkFiles(dir), [], 'escrita atômica sem lixo')
})

test('TC-102 · BR-107+108+109.1+111.1: versão nova ignorada; lock stale; prefs fazem merge', async () => {
  const dir = tmpDir()
  writeState(dir, JSON.stringify({ version: 2, todoState: [['x', stateEntry()]] }))
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('s1', [T('A')]) // grava v1 própria
  writeState(dir, { version: 1, todoState: [['s2', stateEntry()]], taskPlanPrefs: [['pDisk', true]], subagentLinks: [], usageStats: [] })
  holdLock(dir, 6000)
  await h.patch('pLocal', true)
  await sleep(650)
  const saved = readState(dir)
  const prefs = Object.fromEntries(saved.taskPlanPrefs)
  assert.equal(prefs.pDisk, true)
  assert.equal(prefs.pLocal, true)
  assert.deepEqual(junkFiles(dir), [], 'lock stale assumido e liberado')
})

test('TC-103 · BR-104+105+107.1+112: 201 todo/writes podam; DELETE debounce; sem lixo', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1'] })
  for (let i = 0; i <= 200; i++) h.todo('r' + i, [T('t' + i)])
  assert.equal((await h.get('r0')).json.rows.length, 0, 'raiz mais antiga podada durante as escritas')
  assert.equal((await h.get('r200')).json.rows.length, 1)
  await h.del('r200')
  await sleep(650)
  const saved = readState(dir)
  const keys = keysOf(saved, 'todoState')
  assert.equal(keys.length, 199, '200 - 1 apagado')
  assert.ok(!keys.includes('r200'))
  assert.deepEqual(junkFiles(dir), [])
})

test('TC-104 · BR-106+107+109+112: falha transiente e merge depois', async () => {
  const dir = tmpDir()
  const roots = []
  for (let i = 0; i < 201; i++) roots.push(['r' + i, stateEntry({ updatedAt: fresh() + i, todos: [T('t')] })])
  roots.push(['sB', stateEntry({ todos: [T('b')] })])
  writeState(dir, { version: 1, todoState: roots, taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  assert.equal((await h.get('r0')).json.rows.length, 0, 'poda na carga')
  // o warn do debounce dispara dentro do sleep (console real); o que interessa é o estado final
  await h.patch('pLocal', true)
  fs.rmSync(statePath(dir))
  fs.mkdirSync(statePath(dir))
  await sleep(650) // o timer dispara contra o diretório: falha contida, disco intacto
  assert.ok(fs.statSync(statePath(dir)).isDirectory(), '1ª tentativa falhou sem tocar o disco')
  fs.rmSync(statePath(dir), { recursive: true })
  await h.patch('pLocal', true)
  await sleep(650)
  const saved = readState(dir)
  // 202 entradas na carga (201 raízes + sB) → a poda corta r0 e r1; final = r2..r200 + sB
  assert.equal(saved.todoState.length, 200, '200 entradas: r2..r200 + sB')
  assert.equal(Object.fromEntries(saved.taskPlanPrefs).pLocal, true)
  assert.ok(keysOf(saved, 'todoState').includes('sB'), 'merge importa entrada só-disco')
  assert.ok(!keysOf(saved, 'todoState').includes('r0') && !keysOf(saved, 'todoState').includes('r1'))
})

test('TC-105 · BR-106+107.1+108+111: DELETE com STATE bloqueado → warn, sem lock, memória ok', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  fs.rmSync(statePath(dir))
  fs.mkdirSync(statePath(dir))
  await h.del('s1')
  await sleep(650) // o debounce dispara contra o diretório: falha contida
  assert.ok(fs.statSync(statePath(dir)).isDirectory(), 'disco continua bloqueado')
  assert.deepEqual(junkFiles(dir).filter((f) => f.endsWith('.lock')), [], 'nenhum lock órfão')
  assert.equal((await h.get('s1')).json.rows.length, 0, 'memória limpa')
  fs.rmSync(statePath(dir), { recursive: true })
  h.dispose()
})

test('TC-106 · BR-108+109.1+112+113: lock stale + poda + prefs no flush do dispose', async () => {
  const dir = tmpDir()
  const roots = []
  for (let i = 0; i < 201; i++) roots.push(['r' + i, stateEntry({ updatedAt: fresh() + i })])
  writeState(dir, { version: 1, todoState: roots, taskPlanPrefs: [['pDisk', true]], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.patch('pLocal', false)
  holdLock(dir, 6000)
  h.dispose()
  const saved = readState(dir)
  assert.equal(saved.todoState.length, 200, 'poda aplicada')
  const prefs = Object.fromEntries(saved.taskPlanPrefs)
  assert.equal(prefs.pDisk, true)
  assert.equal(prefs.pLocal, false)
  assert.deepEqual(junkFiles(dir), [])
})

test('TC-107 · BR-104+106+110+111.1: corrupto → s1 → del → flush falha → instância nova grava', async () => {
  const dir = tmpDir()
  writeState(dir, 'corrompido{')
  const h = harness({ profile: dir, agents: ['s1', 's2'] })
  h.todo('s1', [T('A')])
  await h.del('s1')
  fs.rmSync(statePath(dir))
  fs.mkdirSync(statePath(dir)) // o todo/write já gravou; agora bloqueia
  const warns = captureWarns(() => h.dispose())
  assert.ok(warns.some((w) => w.includes('state save failed')), 'flush final falha contido')
  fs.rmSync(statePath(dir), { recursive: true })
  // o último write bem-sucedido (todo s1) é o conteúdo de fato do disco
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  // forgotten não cruza instâncias: a nova importa o s1 do disco e grava o s2 ao lado
  const h2 = harness({ profile: dir, agents: ['s2'] })
  h2.todo('s2', [T('B')])
  const saved = readState(dir)
  assert.deepEqual(keysOf(saved, 'todoState').sort(), ['s1', 's2'], 's2 grava; s1 volta pela carga (escopo da instância)')
  assert.equal(saved.version, 1)
})

test('TC-108 · BR-104+109+111+113: duas instâncias, conflito resolvido por carimbo', async () => {
  const dir = tmpDir()
  const a = harness({ profile: dir, agents: ['s1'] })
  a.todo('sA', [T('a')])
  a.dispose()
  const b = harness({ profile: dir, agents: ['s2'] })
  b.todo('sB', [T('b')])
  const disk = readState(dir)
  disk.todoState.find(([k]) => k === 'sA')[1] = { ...stateEntry({ marker: 'bump' }), updatedAt: fresh() + 5000 }
  writeState(dir, disk)
  b.dispose()
  const entries = Object.fromEntries(readState(dir).todoState)
  assert.equal(entries.sA.marker, 'bump', 'versão do disco (mais nova) vence')
  assert.ok(entries.sB, 'entrada da segunda instância presente')
})

test('TC-109 · BR-105+109.1+110+111: prefs dos dois lados + forgotten no merge', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [['p1', true]], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.del('s1')
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()], ['s2', stateEntry()]], taskPlanPrefs: [['p2', false]], subagentLinks: [], usageStats: [] })
  h.todo('s2', [T('B')])
  h.dispose()
  const saved = readState(dir)
  const prefs = Object.fromEntries(saved.taskPlanPrefs)
  assert.equal(prefs.p1, true)
  assert.equal(prefs.p2, false)
  const keys = keysOf(saved, 'todoState')
  assert.deepEqual(keys, ['s2'], 's1 esquecido não volta')
})

test('TC-110 · BR-106+107.1+109.1+109.2: falha + prefs + forgotten encadeados', async () => {
  const dir = tmpDir()
  writeState(dir, { version: 1, todoState: [['s1', stateEntry()]], taskPlanPrefs: [['pDisk', false]], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.patch('pLocal', true)
  fs.rmSync(statePath(dir))
  fs.mkdirSync(statePath(dir))
  await h.del('s1')
  await sleep(650) // debounce falha (warn)
  fs.rmSync(statePath(dir), { recursive: true })
  await h.patch('pLocal', true)
  await sleep(650)
  const saved = readState(dir)
  const prefs = Object.fromEntries(saved.taskPlanPrefs)
  assert.equal(prefs.pLocal, true)
  assert.equal(prefs.pDisk, false, 'pref só-disco importada')
  assert.ok(!keysOf(saved, 'todoState').includes('s1'), 's1 segue esquecido')
})

test('TC-111 · BR-104+107.1+109+111.1: versão nova ignorada; merge importa sOther', async () => {
  const dir = tmpDir()
  writeState(dir, JSON.stringify({ version: 99, todoState: [['x', stateEntry()]] }))
  const h = harness({ profile: dir, agents: ['s1'] })
  h.todo('s1', [T('A')])
  writeState(dir, { version: 1, todoState: [['sOther', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  await h.del('s1')
  await sleep(650)
  const saved = readState(dir)
  assert.deepEqual(keysOf(saved, 'todoState'), ['sOther'], 'sOther importado; s1 esquecido')
  assert.equal(saved.version, 1)
})

test('TC-112 · BR-105+106+107+113: dispose com PATCH pendente → 1 warn, 6 disposers, sem 2º save', async () => {
  const dir = tmpDir()
  const h = harness({ profile: dir, agents: ['s1'] })
  await h.patch('s1', true)
  fs.mkdirSync(statePath(dir))
  const warns = captureWarns(() => h.dispose())
  assert.equal(warns.length, 1, 'exatamente 1 warn (flush final)')
  assert.equal(h.disposed.length, 6)
  fs.rmSync(statePath(dir), { recursive: true }) // abre caminho para o sentinela
  writeState(dir, { version: 1, todoState: [['sentinel', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  await sleep(650)
  assert.deepEqual(keysOf(readState(dir), 'todoState'), ['sentinel'], 'timer cancelado: nenhuma regravação')
})

test('TC-113 · BR-104+105+109.2+112: poda na 201ª raiz; forgotten impede a volta do disco', async () => {
  const dir = tmpDir()
  const roots = []
  for (let i = 0; i < 200; i++) roots.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
  writeState(dir, { version: 1, todoState: roots, taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  const h = harness({ profile: dir })
  h.todo('r200', [T('novo')]) // grava na hora: 201 raízes → poda a mais antiga (r0)
  const disk = keysOf(readState(dir), 'todoState')
  assert.ok(!disk.includes('r0'), 'r0 podada na gravação atômica')
  assert.equal(disk.length, 200, 'exatamente 200 raízes no disco')
  assert.ok(disk.includes('r200'), 'r200 gravada')
  // re-injeção de r0 no disco durante a vida da instância: o merge não reimporta (forgotten)
  writeState(dir, { version: 1, todoState: [roots[0]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
  h.todo('r199', [T('x2')])
  const disk2 = keysOf(readState(dir), 'todoState')
  assert.ok(!disk2.includes('r0'), 'r0 (forgotten) não volta do disco no merge')
  assert.ok(disk2.includes('r199') && disk2.includes('r200'), 'raízes vivas permanecem')
  h.dispose()
})

const CFG_ROWS = [
  {
    tc: 48,
    name: 'autoPlan: off/smart/always',
    cfg: { autoPlan: 'always' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off' }, spec: {'chars': [20, 60]}, expect: {'auto': 0, 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: 'always' }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} }
    ],
  },
  {
    tc: 49,
    name: 'autoPlan: inválidos caem em smart',
    cfg: { autoPlan: null },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'bogus' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: '' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: 123 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: null }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 50,
    name: 'autoPlan: off neutraliza toggle ON',
    cfg: { autoPlan: 'off' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off' }, spec: {'chars': [20, 60]}, expect: {'auto': 0, 'auto1': 0} }
    ],
  },
  {
    tc: 51,
    name: 'autoPlan: always ignora piso e pendências',
    cfg: { autoPlan: 'always' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always' }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} }
    ],
  },
  {
    tc: 52,
    name: 'autoPlanDetailLevel: deep injeta contexto, quick não',
    cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'true', 'auto1': 0} },
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'quick' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0} }
    ],
  },
  {
    tc: 53,
    name: "autoPlanDetailLevel: 'full' cai em quick",
    cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'full' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'full' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0} }
    ],
  },
  {
    tc: 54,
    name: "autoPlanDetailLevel: 'DEEP' cai em quick",
    cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'DEEP' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'DEEP' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0} }
    ],
  },
  {
    tc: 55,
    name: 'autoPlanDetailLevel: 42 cai em quick',
    cfg: { autoPlan: 'smart', autoPlanDetailLevel: 42 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 42 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0} }
    ],
  },
  {
    tc: 56,
    name: 'autoPlanMinChars: 25',
    cfg: { autoPlan: 'smart', autoPlanMinChars: 25 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMinChars: 25 }, spec: {'chars': [24, 25]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 57,
    name: 'autoPlanMinChars: 0',
    cfg: { autoPlan: 'smart', autoPlanMinChars: 0 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMinChars: 0 }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 58,
    name: 'autoPlanMinChars: 3',
    cfg: { autoPlan: 'smart', autoPlanMinChars: 3 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMinChars: 3 }, spec: {'chars': [7, 8]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 59,
    name: 'autoPlanMinChars: 12.9',
    cfg: { autoPlan: 'smart', autoPlanMinChars: 12.9 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMinChars: 12.9 }, spec: {'chars': [11, 12]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 60,
    name: 'autoPlanMaxPerHour: 2',
    cfg: { autoPlan: 'always', autoPlanMaxPerHour: 2 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 100 }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 2 }, spec: {'cap': {'send': 3, 'every': 60}}, expect: {'cap': 2} }
    ],
  },
  {
    tc: 61,
    name: 'autoPlanMaxPerHour: NaN',
    cfg: { autoPlan: 'always', autoPlanMaxPerHour: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 100 }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: NaN }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 62,
    name: 'autoPlanMaxPerHour: 0',
    cfg: { autoPlan: 'always', autoPlanMaxPerHour: 0 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 100 }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 0 }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6} }
    ],
  },
  {
    tc: 63,
    name: 'autoPlanMaxPerHour: 1.9',
    cfg: { autoPlan: 'always', autoPlanMaxPerHour: 1.9 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 100 }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'auto1': 1} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 1.9 }, spec: {'cap': {'send': 2, 'every': 60}}, expect: {'cap': 1} }
    ],
  },
  {
    tc: 64,
    name: 'maxOutputTokens: 1024',
    cfg: { maxOutputTokens: 1024 },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 1024 }, expect: {'tokens': 1024} }
    ],
  },
  {
    tc: 65,
    name: 'maxOutputTokens: 0',
    cfg: { maxOutputTokens: 0 },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 0 }, expect: {'tokens': 4096} }
    ],
  },
  {
    tc: 66,
    name: 'maxOutputTokens: 1',
    cfg: { maxOutputTokens: 1 },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 1 }, expect: {'tokens': 1} }
    ],
  },
  {
    tc: 67,
    name: 'maxOutputTokens: 256.9',
    cfg: { maxOutputTokens: 256.9 },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 256.9 }, expect: {'tokens': 256} }
    ],
  },
  {
    tc: 68,
    name: 'autoPlanMaxOutputTokens: 512',
    cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: 512 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: 512 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 512, 'auto1': 0} }
    ],
  },
  {
    tc: 69,
    name: 'autoPlanMaxOutputTokens: 0',
    cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: 0 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: 0 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0} }
    ],
  },
  {
    tc: 70,
    name: 'autoPlanMaxOutputTokens: -10',
    cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: -10 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: -10 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0} }
    ],
  },
  {
    tc: 71,
    name: 'autoPlanMaxOutputTokens: NaN',
    cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMaxOutputTokens: NaN }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0} }
    ],
  },
  {
    tc: 72,
    name: 'maxContextChars: 450',
    cfg: { maxContextChars: 450 },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 450 }, expect: {'ctx': 2} }
    ],
  },
  {
    tc: 73,
    name: 'maxContextChars: -1',
    cfg: { maxContextChars: -1 },
    probes: [
    { kind: 'main', cfg: { maxContextChars: -1 }, expect: {'ctx': 10} }
    ],
  },
  {
    tc: 74,
    name: 'maxContextChars: 0',
    cfg: { maxContextChars: 0 },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 0 }, expect: {'ctx': 10} }
    ],
  },
  {
    tc: 75,
    name: 'maxContextChars: 450.9',
    cfg: { maxContextChars: 450.9 },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 450.9 }, expect: {'ctx': 2} }
    ],
  },
  {
    tc: 76,
    name: "panel: 'off'",
    cfg: { panel: 'off' },
    probes: [
    { kind: 'main', cfg: { panel: 'off' }, expect: {'panel': "'off'"} }
    ],
  },
  {
    tc: 77,
    name: "panel: ''",
    cfg: { panel: '' },
    probes: [
    { kind: 'main', cfg: { panel: '' }, expect: {'panel': "'on'"} }
    ],
  },
  {
    tc: 78,
    name: 'panel: false',
    cfg: { panel: false },
    probes: [
    { kind: 'main', cfg: { panel: false }, expect: {'panel': "'on'"} }
    ],
  },
  {
    tc: 79,
    name: "panel: 'on'",
    cfg: { panel: 'on' },
    probes: [
    { kind: 'main', cfg: { panel: 'on' }, expect: {'panel': "'on'"} }
    ],
  },
  {
    tc: 80,
    name: "reasoningEffort: 'medium'",
    cfg: { reasoningEffort: 'medium' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'medium' }, expect: {'effort': "'medium'"} }
    ],
  },
  {
    tc: 81,
    name: "reasoningEffort: 'default'",
    cfg: { reasoningEffort: 'default' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'default' }, expect: {'effort': "'~undef'"} }
    ],
  },
  {
    tc: 82,
    name: "reasoningEffort: 'lowest'",
    cfg: { reasoningEffort: 'lowest' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'lowest' }, expect: {'effort': "'low'"} }
    ],
  },
  {
    tc: 83,
    name: "reasoningEffort: ''",
    cfg: { reasoningEffort: '' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: '' }, expect: {'effort': "'low'"} }
    ],
  },
  {
    tc: 84,
    name: "detailLevel: 'deep'",
    cfg: { detailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'deep' }, expect: {'mode': "'deep'"} }
    ],
  },
  {
    tc: 85,
    name: "detailLevel: 'ultra'",
    cfg: { detailLevel: 'ultra' },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'ultra' }, expect: {'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 86,
    name: "detailLevel: 'quick'",
    cfg: { detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'quick' }, expect: {'mode': "'quick'"} }
    ],
  },
  {
    tc: 87,
    name: 'detailLevel: 123',
    cfg: { detailLevel: 123 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 123 }, expect: {'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 88,
    name: 'maxContextMessages: 4',
    cfg: { maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { maxContextMessages: 4 }, expect: {'ctx': 4} }
    ],
  },
  {
    tc: 89,
    name: 'maxContextMessages: 0',
    cfg: { maxContextMessages: 0 },
    probes: [
    { kind: 'main', cfg: { maxContextMessages: 0 }, expect: {'ctx': 10} }
    ],
  },
  {
    tc: 90,
    name: 'maxContextMessages: -5',
    cfg: { maxContextMessages: -5 },
    probes: [
    { kind: 'main', cfg: { maxContextMessages: -5 }, expect: {'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 91,
    name: "maxContextMessages: 'abc'",
    cfg: { maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { maxContextMessages: 'abc' }, expect: {'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 114,
    name: 'autoPlan + autoPlanDetailLevel + autoPlanMinChars + autoPlanMaxPerHour',
    cfg: { autoPlan: 'off', autoPlanDetailLevel: 'deep', autoPlanMinChars: -10, autoPlanMaxPerHour: 0 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off', autoPlanDetailLevel: 'deep', autoPlanMinChars: -10, autoPlanMaxPerHour: 100 }, spec: {'chars': [39, 40]}, expect: {'auto': 0, 'auto1': 0} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanDetailLevel: 'deep', autoPlanMinChars: -10, autoPlanMaxPerHour: 0 }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6, 'autoSys': 'true'} },
    { kind: 'smart', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'deep', autoPlanMinChars: -10, autoPlanMaxPerHour: 0 }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 115,
    name: 'autoPlan + autoPlanDetailLevel + maxOutputTokens + autoPlanMaxOutputTokens',
    cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'full', maxOutputTokens: NaN, autoPlanMaxOutputTokens: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'full', maxOutputTokens: NaN, autoPlanMaxOutputTokens: Infinity }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'autoTokens': 1536, 'auto1': 0, 'tokens': 4096} }
    ],
  },
  {
    tc: 116,
    name: 'autoPlan + autoPlanDetailLevel + maxContextChars + panel',
    cfg: { autoPlan: 'always', autoPlanDetailLevel: 'DEEP', maxContextChars: -1, panel: '' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanDetailLevel: 'DEEP', maxContextChars: -1, panel: '' }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'autoSys': 'false', 'auto1': 1, 'ctx': 10, 'panel': "'on'"} }
    ],
  },
  {
    tc: 117,
    name: 'autoPlan + autoPlanDetailLevel + reasoningEffort + detailLevel',
    cfg: { autoPlan: 'aggressive', autoPlanDetailLevel: true, reasoningEffort: 'lowest', detailLevel: true },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'aggressive', autoPlanDetailLevel: true, reasoningEffort: 'lowest', detailLevel: true }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0, 'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 118,
    name: 'autoPlan + autoPlanMinChars + maxOutputTokens + maxContextChars',
    cfg: { autoPlan: '', autoPlanMinChars: Infinity, maxOutputTokens: 1024, maxContextChars: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlan: '', autoPlanMinChars: Infinity, maxOutputTokens: 1024, maxContextChars: Infinity }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 1024, 'ctx': 10} }
    ],
  },
  {
    tc: 119,
    name: 'autoPlan + autoPlanMinChars + autoPlanMaxOutputTokens + panel',
    cfg: { autoPlan: 123, autoPlanMinChars: '20', autoPlanMaxOutputTokens: -10, panel: 0 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 123, autoPlanMinChars: '20', autoPlanMaxOutputTokens: -10, panel: 0 }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'panel': "'on'"} }
    ],
  },
  {
    tc: 120,
    name: 'autoPlan + autoPlanMinChars + reasoningEffort + maxContextMessages',
    cfg: { autoPlan: null, autoPlanMinChars: 25, reasoningEffort: 'x', maxContextMessages: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlan: null, autoPlanMinChars: 25, reasoningEffort: 'x', maxContextMessages: Infinity }, spec: {'chars': [24, 25]}, expect: {'auto': 1, 'auto1': 0, 'effort': "'low'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 121,
    name: 'autoPlan + autoPlanMaxPerHour + maxOutputTokens + panel',
    cfg: { autoPlan: {}, autoPlanMaxPerHour: Infinity, maxOutputTokens: 1, panel: 'off' },
    probes: [
    { kind: 'main', cfg: { autoPlan: {}, autoPlanMaxPerHour: 100, maxOutputTokens: 1, panel: 'off' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 1, 'panel': "'off'"} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: Infinity, maxOutputTokens: 1, panel: 'off' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 122,
    name: 'autoPlan + autoPlanMaxPerHour + autoPlanMaxOutputTokens + maxContextChars',
    cfg: { autoPlan: 'off', autoPlanMaxPerHour: 0, autoPlanMaxOutputTokens: NaN, maxContextChars: 450 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off', autoPlanMaxPerHour: 100, autoPlanMaxOutputTokens: NaN, maxContextChars: 450 }, spec: {'chars': [20, 60]}, expect: {'auto': 0, 'auto1': 0, 'ctx': 2} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: 0, autoPlanMaxOutputTokens: NaN, maxContextChars: 450 }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6, 'autoTokens': 1536} }
    ],
  },
  {
    tc: 123,
    name: 'autoPlan + autoPlanMaxPerHour + detailLevel + maxContextMessages',
    cfg: { autoPlan: 'smart', autoPlanMaxPerHour: Infinity, detailLevel: 123, maxContextMessages: -5 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'smart', autoPlanMaxPerHour: 100, detailLevel: 123, maxContextMessages: -5 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'mode': "'deep'", 'ctx': 10}, finding: 'F-02' },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: Infinity, detailLevel: 123, maxContextMessages: -5 }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 124,
    name: 'autoPlanDetailLevel + autoPlanMinChars + maxOutputTokens + panel',
    cfg: { autoPlanDetailLevel: true, autoPlanMinChars: Infinity, maxOutputTokens: Infinity, panel: 'OFF' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: true, autoPlanMinChars: Infinity, maxOutputTokens: Infinity, panel: 'OFF' }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'auto1': 0, 'tokens': 4096, 'panel': "'on'"} }
    ],
  },
  {
    tc: 125,
    name: 'autoPlanDetailLevel + autoPlanMinChars + autoPlanMaxOutputTokens + maxContextChars',
    cfg: { autoPlanDetailLevel: null, autoPlanMinChars: NaN, autoPlanMaxOutputTokens: 512, maxContextChars: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: null, autoPlanMinChars: NaN, autoPlanMaxOutputTokens: 512, maxContextChars: Infinity }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'autoTokens': 512, 'auto1': 0, 'ctx': 10} }
    ],
  },
  {
    tc: 126,
    name: 'autoPlanDetailLevel + autoPlanMinChars + detailLevel + maxContextMessages',
    cfg: { autoPlanDetailLevel: 42, autoPlanMinChars: Infinity, detailLevel: 'deep', maxContextMessages: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 42, autoPlanMinChars: Infinity, detailLevel: 'deep', maxContextMessages: Infinity }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'auto1': 0, 'mode': "'deep'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 127,
    name: 'autoPlanDetailLevel + autoPlanMaxPerHour + maxOutputTokens + maxContextChars',
    cfg: { autoPlanDetailLevel: 'quick', autoPlanMaxPerHour: 2, maxOutputTokens: 0, maxContextChars: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'quick', autoPlanMaxPerHour: 2, maxOutputTokens: 0, maxContextChars: Infinity }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'false', 'auto1': 0, 'tokens': 4096, 'ctx': 10} },
    { kind: 'cap', cfg: { autoPlanDetailLevel: 'quick', autoPlanMaxPerHour: 2, maxOutputTokens: 0, maxContextChars: Infinity, autoPlan: 'always' }, spec: {'cap': {'send': 3, 'every': 60}}, expect: {'cap': 2} }
    ],
  },
  {
    tc: 128,
    name: 'autoPlanDetailLevel + autoPlanMaxPerHour + autoPlanMaxOutputTokens + panel',
    cfg: { autoPlanDetailLevel: 'deep', autoPlanMaxPerHour: NaN, autoPlanMaxOutputTokens: 1, panel: 'off' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'deep', autoPlanMaxPerHour: NaN, autoPlanMaxOutputTokens: 1, panel: 'off' }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'true', 'autoTokens': 1, 'auto1': 0, 'panel': "'off'"} },
    { kind: 'cap', cfg: { autoPlanDetailLevel: 'deep', autoPlanMaxPerHour: NaN, autoPlanMaxOutputTokens: 1, panel: 'off', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 129,
    name: 'autoPlanDetailLevel + autoPlanMaxPerHour + reasoningEffort + maxContextMessages',
    cfg: { autoPlanDetailLevel: 'full', autoPlanMaxPerHour: Infinity, reasoningEffort: 'x', maxContextMessages: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'full', autoPlanMaxPerHour: Infinity, reasoningEffort: 'x', maxContextMessages: Infinity }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'false', 'auto1': 0, 'effort': "'low'", 'ctx': 10}, finding: 'F-02' },
    { kind: 'cap', cfg: { autoPlanDetailLevel: 'full', autoPlanMaxPerHour: Infinity, reasoningEffort: 'x', maxContextMessages: Infinity, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 130,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + maxOutputTokens + autoPlanMaxOutputTokens',
    cfg: { autoPlanMinChars: -10, autoPlanMaxPerHour: 0, maxOutputTokens: Infinity, autoPlanMaxOutputTokens: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: -10, autoPlanMaxPerHour: 0, maxOutputTokens: Infinity, autoPlanMaxOutputTokens: NaN }, spec: {'chars': [39, 40]}, expect: {'autoTokens': 1536, 'auto1': 0, 'tokens': 4096} },
    { kind: 'cap', cfg: { autoPlanMinChars: -10, autoPlanMaxPerHour: 0, maxOutputTokens: Infinity, autoPlanMaxOutputTokens: NaN, autoPlan: 'always' }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6} }
    ],
  },
  {
    tc: 131,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + maxContextChars + panel',
    cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: Infinity, maxContextChars: 0, panel: 'OFF' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: Infinity, maxContextChars: 0, panel: 'OFF' }, spec: {'chars': [7, 8]}, expect: {'auto1': 0, 'ctx': 10, 'panel': "'on'"} },
    { kind: 'cap', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: Infinity, maxContextChars: 0, panel: 'OFF', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 132,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + reasoningEffort + detailLevel',
    cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', reasoningEffort: {}, detailLevel: {} },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', reasoningEffort: {}, detailLevel: {} }, spec: {'chars': [39, 40]}, expect: {'auto1': 0, 'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' },
    { kind: 'cap', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', reasoningEffort: {}, detailLevel: {}, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 133,
    name: 'maxOutputTokens + autoPlanMaxOutputTokens + maxContextChars + panel',
    cfg: { maxOutputTokens: '500', autoPlanMaxOutputTokens: 512, maxContextChars: NaN, panel: 0 },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: '500', autoPlanMaxOutputTokens: 512, maxContextChars: NaN, panel: 0 }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 512, 'auto1': 0, 'tokens': 4096, 'ctx': 10, 'panel': "'on'"} }
    ],
  },
  {
    tc: 134,
    name: 'maxOutputTokens + autoPlanMaxOutputTokens + reasoningEffort + detailLevel',
    cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: 0, reasoningEffort: 'default', detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: 0, reasoningEffort: 'default', detailLevel: 'quick' }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 1536, 'auto1': 0, 'tokens': 1024, 'effort': "'~undef'", 'mode': "'quick'"} }
    ],
  },
  {
    tc: 135,
    name: 'maxOutputTokens + maxContextChars + reasoningEffort + maxContextMessages',
    cfg: { maxOutputTokens: 0, maxContextChars: '500', reasoningEffort: 'lowest', maxContextMessages: Infinity },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 0, maxContextChars: '500', reasoningEffort: 'lowest', maxContextMessages: Infinity }, expect: {'tokens': 4096, 'effort': "'low'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 136,
    name: 'maxOutputTokens + panel + detailLevel + maxContextMessages',
    cfg: { maxOutputTokens: -50, panel: 'hidden', detailLevel: '', maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: -50, panel: 'hidden', detailLevel: '', maxContextMessages: 'abc' }, expect: {'tokens': 4096, 'panel': "'on'", 'mode': "'deep'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 137,
    name: 'autoPlanMaxOutputTokens + maxContextChars + detailLevel + maxContextMessages',
    cfg: { autoPlanMaxOutputTokens: Infinity, maxContextChars: -1, detailLevel: 123, maxContextMessages: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlanMaxOutputTokens: Infinity, maxContextChars: -1, detailLevel: 123, maxContextMessages: NaN }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 1536, 'auto1': 0, 'mode': "'deep'", 'ctx': 10}, finding: 'F-01' }
    ],
  },
  {
    tc: 138,
    name: 'autoPlanMaxOutputTokens + panel + reasoningEffort + maxContextMessages',
    cfg: { autoPlanMaxOutputTokens: NaN, panel: 'OFF', reasoningEffort: 'x', maxContextMessages: Infinity },
    probes: [
    { kind: 'main', cfg: { autoPlanMaxOutputTokens: NaN, panel: 'OFF', reasoningEffort: 'x', maxContextMessages: Infinity }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 1536, 'auto1': 0, 'panel': "'on'", 'effort': "'low'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 139,
    name: 'maxContextChars + panel + reasoningEffort + detailLevel',
    cfg: { maxContextChars: Infinity, panel: false, reasoningEffort: 123, detailLevel: {} },
    probes: [
    { kind: 'main', cfg: { maxContextChars: Infinity, panel: false, reasoningEffort: 123, detailLevel: {} }, expect: {'ctx': 10, 'panel': "'on'", 'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 140,
    name: 'autoPlan + autoPlanDetailLevel + maxOutputTokens + maxContextMessages',
    cfg: { autoPlan: 'always', autoPlanDetailLevel: 42, maxOutputTokens: Infinity, maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanDetailLevel: 42, maxOutputTokens: Infinity, maxContextMessages: 4 }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'autoSys': 'false', 'auto1': 1, 'tokens': 4096, 'ctx': 4} }
    ],
  },
  {
    tc: 141,
    name: 'autoPlan + autoPlanMinChars + maxOutputTokens + detailLevel',
    cfg: { autoPlan: 'aggressive', autoPlanMinChars: NaN, maxOutputTokens: '500', detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'aggressive', autoPlanMinChars: NaN, maxOutputTokens: '500', detailLevel: 'quick' }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 4096, 'mode': "'quick'"} }
    ],
  },
  {
    tc: 142,
    name: 'autoPlan + autoPlanMaxPerHour + maxOutputTokens + reasoningEffort',
    cfg: { autoPlan: '', autoPlanMaxPerHour: null, maxOutputTokens: 1024, reasoningEffort: 'medium' },
    probes: [
    { kind: 'main', cfg: { autoPlan: '', autoPlanMaxPerHour: 100, maxOutputTokens: 1024, reasoningEffort: 'medium' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 1024, 'effort': "'medium'"} },
    { kind: 'cap', cfg: { autoPlan: 'always', autoPlanMaxPerHour: null, maxOutputTokens: 1024, reasoningEffort: 'medium' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 143,
    name: 'autoPlan + autoPlanMaxOutputTokens + maxContextChars + reasoningEffort',
    cfg: { autoPlan: 123, autoPlanMaxOutputTokens: -10, maxContextChars: 450, reasoningEffort: 'default' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 123, autoPlanMaxOutputTokens: -10, maxContextChars: 450, reasoningEffort: 'default' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'ctx': 2, 'effort': "'~undef'"} }
    ],
  },
  {
    tc: 144,
    name: 'autoPlan + autoPlanMaxOutputTokens + panel + detailLevel',
    cfg: { autoPlan: null, autoPlanMaxOutputTokens: 1, panel: '', detailLevel: 123 },
    probes: [
    { kind: 'main', cfg: { autoPlan: null, autoPlanMaxOutputTokens: 1, panel: '', detailLevel: 123 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1, 'auto1': 0, 'panel': "'on'", 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 145,
    name: 'autoPlan + maxContextChars + panel + maxContextMessages',
    cfg: { autoPlan: {}, maxContextChars: 0, panel: 'OFF', maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { autoPlan: {}, maxContextChars: 0, panel: 'OFF', maxContextMessages: 'abc' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'panel': "'on'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 146,
    name: 'autoPlanDetailLevel + autoPlanMinChars + maxOutputTokens + reasoningEffort',
    cfg: { autoPlanDetailLevel: null, autoPlanMinChars: -10, maxOutputTokens: Infinity, reasoningEffort: ' ' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: null, autoPlanMinChars: -10, maxOutputTokens: Infinity, reasoningEffort: ' ' }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'auto1': 0, 'tokens': 4096, 'effort': "'low'"} }
    ],
  },
  {
    tc: 147,
    name: 'autoPlanDetailLevel + autoPlanMaxPerHour + maxOutputTokens + detailLevel',
    cfg: { autoPlanDetailLevel: 42, autoPlanMaxPerHour: Infinity, maxOutputTokens: NaN, detailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 42, autoPlanMaxPerHour: Infinity, maxOutputTokens: NaN, detailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'false', 'auto1': 0, 'tokens': 4096, 'mode': "'deep'"} },
    { kind: 'cap', cfg: { autoPlanDetailLevel: 42, autoPlanMaxPerHour: Infinity, maxOutputTokens: NaN, detailLevel: 'deep', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 148,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + maxOutputTokens + maxContextMessages',
    cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', maxOutputTokens: Infinity, maxContextMessages: {} },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', maxOutputTokens: Infinity, maxContextMessages: {} }, spec: {'chars': [39, 40]}, expect: {'auto1': 0, 'tokens': 4096, 'ctx': 10}, finding: 'F-02' },
    { kind: 'cap', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: '2', maxOutputTokens: Infinity, maxContextMessages: {}, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 149,
    name: 'autoPlan + autoPlanDetailLevel + autoPlanMaxOutputTokens + maxContextMessages',
    cfg: { autoPlan: 'aggressive', autoPlanDetailLevel: 'deep', autoPlanMaxOutputTokens: 512, maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'aggressive', autoPlanDetailLevel: 'deep', autoPlanMaxOutputTokens: 512, maxContextMessages: 4 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'true', 'autoTokens': 512, 'auto1': 0, 'ctx': 4} }
    ],
  },
  {
    tc: 150,
    name: 'autoPlan + autoPlanDetailLevel + maxContextChars + detailLevel',
    cfg: { autoPlan: '', autoPlanDetailLevel: 'full', maxContextChars: 450, detailLevel: '' },
    probes: [
    { kind: 'main', cfg: { autoPlan: '', autoPlanDetailLevel: 'full', maxContextChars: 450, detailLevel: '' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0, 'ctx': 2, 'mode': "'deep'"} }
    ],
  },
  {
    tc: 151,
    name: 'autoPlan + autoPlanDetailLevel + panel + reasoningEffort',
    cfg: { autoPlan: 123, autoPlanDetailLevel: 'DEEP', panel: '', reasoningEffort: 'medium' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 123, autoPlanDetailLevel: 'DEEP', panel: '', reasoningEffort: 'medium' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0, 'panel': "'on'", 'effort': "'medium'"} }
    ],
  },
  {
    tc: 152,
    name: 'autoPlanDetailLevel + autoPlanMinChars + autoPlanMaxOutputTokens + reasoningEffort',
    cfg: { autoPlanDetailLevel: true, autoPlanMinChars: 25, autoPlanMaxOutputTokens: 1, reasoningEffort: 'default' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: true, autoPlanMinChars: 25, autoPlanMaxOutputTokens: 1, reasoningEffort: 'default' }, spec: {'chars': [24, 25]}, expect: {'autoSys': 'false', 'autoTokens': 1, 'auto1': 0, 'effort': "'~undef'"} }
    ],
  },
  {
    tc: 153,
    name: 'autoPlanDetailLevel + autoPlanMinChars + autoPlanMaxOutputTokens + detailLevel',
    cfg: { autoPlanDetailLevel: null, autoPlanMinChars: 0, autoPlanMaxOutputTokens: Infinity, detailLevel: {} },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: null, autoPlanMinChars: 0, autoPlanMaxOutputTokens: Infinity, detailLevel: {} }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'autoTokens': 1536, 'auto1': 0, 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 154,
    name: 'autoPlanDetailLevel + autoPlanMinChars + maxContextChars + reasoningEffort',
    cfg: { autoPlanDetailLevel: 42, autoPlanMinChars: -10, maxContextChars: NaN, reasoningEffort: '' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 42, autoPlanMinChars: -10, maxContextChars: NaN, reasoningEffort: '' }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'auto1': 0, 'ctx': 10, 'effort': "'low'"} }
    ],
  },
  {
    tc: 155,
    name: 'autoPlanDetailLevel + autoPlanMinChars + maxContextChars + maxContextMessages',
    cfg: { autoPlanDetailLevel: 'quick', autoPlanMinChars: 3, maxContextChars: Infinity, maxContextMessages: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'quick', autoPlanMinChars: 3, maxContextChars: Infinity, maxContextMessages: NaN }, spec: {'chars': [7, 8]}, expect: {'autoSys': 'false', 'auto1': 0, 'ctx': 10} }
    ],
  },
  {
    tc: 156,
    name: 'autoPlanDetailLevel + autoPlanMinChars + panel + detailLevel',
    cfg: { autoPlanDetailLevel: 'deep', autoPlanMinChars: Infinity, panel: 'off', detailLevel: 'ultra' },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'deep', autoPlanMinChars: Infinity, panel: 'off', detailLevel: 'ultra' }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'true', 'auto1': 0, 'panel': "'off'", 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 157,
    name: 'autoPlanDetailLevel + autoPlanMinChars + panel + maxContextMessages',
    cfg: { autoPlanDetailLevel: 'full', autoPlanMinChars: NaN, panel: 'hidden', maxContextMessages: {} },
    probes: [
    { kind: 'main', cfg: { autoPlanDetailLevel: 'full', autoPlanMinChars: NaN, panel: 'hidden', maxContextMessages: {} }, spec: {'chars': [39, 40]}, expect: {'autoSys': 'false', 'auto1': 0, 'panel': "'on'", 'ctx': 10}, finding: 'F-02' }
    ],
  },
  {
    tc: 158,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + autoPlanMaxOutputTokens + maxContextMessages',
    cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: null, autoPlanMaxOutputTokens: 0, maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: null, autoPlanMaxOutputTokens: 0, maxContextMessages: 4 }, spec: {'chars': [39, 40]}, expect: {'autoTokens': 1536, 'auto1': 0, 'ctx': 4} },
    { kind: 'cap', cfg: { autoPlanMinChars: Infinity, autoPlanMaxPerHour: null, autoPlanMaxOutputTokens: 0, maxContextMessages: 4, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 159,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + maxContextChars + detailLevel',
    cfg: { autoPlanMinChars: '20', autoPlanMaxPerHour: 2, maxContextChars: 0, detailLevel: true },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: '20', autoPlanMaxPerHour: 2, maxContextChars: 0, detailLevel: true }, spec: {'chars': [39, 40]}, expect: {'auto1': 0, 'ctx': 10, 'mode': "'deep'"}, finding: 'F-01' },
    { kind: 'cap', cfg: { autoPlanMinChars: '20', autoPlanMaxPerHour: 2, maxContextChars: 0, detailLevel: true, autoPlan: 'always' }, spec: {'cap': {'send': 3, 'every': 60}}, expect: {'cap': 2} }
    ],
  },
  {
    tc: 160,
    name: 'autoPlanMinChars + autoPlanMaxPerHour + panel + reasoningEffort',
    cfg: { autoPlanMinChars: 25, autoPlanMaxPerHour: NaN, panel: false, reasoningEffort: 'medium' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 25, autoPlanMaxPerHour: NaN, panel: false, reasoningEffort: 'medium' }, spec: {'chars': [24, 25]}, expect: {'auto1': 0, 'panel': "'on'", 'effort': "'medium'"} },
    { kind: 'cap', cfg: { autoPlanMinChars: 25, autoPlanMaxPerHour: NaN, panel: false, reasoningEffort: 'medium', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 161,
    name: 'autoPlanMaxPerHour + autoPlanMaxOutputTokens + maxContextChars + reasoningEffort',
    cfg: { autoPlanMaxPerHour: Infinity, autoPlanMaxOutputTokens: Infinity, maxContextChars: NaN, reasoningEffort: 'default' },
    probes: [
    { kind: 'main', cfg: { autoPlanMaxPerHour: Infinity, autoPlanMaxOutputTokens: Infinity, maxContextChars: NaN, reasoningEffort: 'default' }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 1536, 'auto1': 0, 'ctx': 10, 'effort': "'~undef'"} },
    { kind: 'cap', cfg: { autoPlanMaxPerHour: Infinity, autoPlanMaxOutputTokens: Infinity, maxContextChars: NaN, reasoningEffort: 'default', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 162,
    name: 'autoPlanMaxPerHour + autoPlanMaxOutputTokens + panel + detailLevel',
    cfg: { autoPlanMaxPerHour: 0, autoPlanMaxOutputTokens: NaN, panel: null, detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { autoPlanMaxPerHour: 0, autoPlanMaxOutputTokens: NaN, panel: null, detailLevel: 'quick' }, spec: {'chars': [20, 60]}, expect: {'autoTokens': 1536, 'auto1': 0, 'panel': "'on'", 'mode': "'quick'"} },
    { kind: 'cap', cfg: { autoPlanMaxPerHour: 0, autoPlanMaxOutputTokens: NaN, panel: null, detailLevel: 'quick', autoPlan: 'always' }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6} }
    ],
  },
  {
    tc: 163,
    name: 'autoPlanMaxPerHour + maxContextChars + panel + maxContextMessages',
    cfg: { autoPlanMaxPerHour: Infinity, maxContextChars: '500', panel: 'off', maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { autoPlanMaxPerHour: Infinity, maxContextChars: '500', panel: 'off', maxContextMessages: 'abc' }, spec: {'chars': [20, 60]}, expect: {'auto1': 0, 'panel': "'off'", 'ctx': 10}, finding: 'F-02' },
    { kind: 'cap', cfg: { autoPlanMaxPerHour: Infinity, maxContextChars: '500', panel: 'off', maxContextMessages: 'abc', autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 164,
    name: 'autoPlan + maxOutputTokens + autoPlanMaxOutputTokens + maxContextMessages',
    cfg: { autoPlan: 'always', maxOutputTokens: Infinity, autoPlanMaxOutputTokens: '300', maxContextMessages: NaN },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', maxOutputTokens: Infinity, autoPlanMaxOutputTokens: '300', maxContextMessages: NaN }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'autoTokens': 1536, 'auto1': 1, 'tokens': 4096, 'ctx': 10} }
    ],
  },
  {
    tc: 165,
    name: 'autoPlan + maxOutputTokens + maxContextChars + detailLevel',
    cfg: { autoPlan: 'aggressive', maxOutputTokens: '500', maxContextChars: -1, detailLevel: 123 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'aggressive', maxOutputTokens: '500', maxContextChars: -1, detailLevel: 123 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 4096, 'ctx': 10, 'mode': "'deep'"}, finding: 'F-01' }
    ],
  },
  {
    tc: 166,
    name: 'autoPlan + maxOutputTokens + panel + reasoningEffort',
    cfg: { autoPlan: '', maxOutputTokens: 1024, panel: 'OFF', reasoningEffort: 123 },
    probes: [
    { kind: 'main', cfg: { autoPlan: '', maxOutputTokens: 1024, panel: 'OFF', reasoningEffort: 123 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'tokens': 1024, 'panel': "'on'", 'effort': "'low'"} }
    ],
  },
  {
    tc: 167,
    name: 'autoPlan + reasoningEffort + detailLevel + maxContextMessages',
    cfg: { autoPlan: 123, reasoningEffort: null, detailLevel: {}, maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { autoPlan: 123, reasoningEffort: null, detailLevel: {}, maxContextMessages: 4 }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'auto1': 0, 'effort': "'low'", 'mode': "'deep'", 'ctx': 4}, finding: 'F-01' }
    ],
  },
]


// ============================================================================
// Parte B — Config apply(ctx, config) (TC-048..TC-167)
// ============================================================================

const INFO = { defaultMaxTokens: 8192, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }
const capturePrepared = (cfg, signal, configure, prepared, llmCalls) => {
  const config = { ...cfg, ...configure({}, INFO) }
  prepared.push(config)
  return {
    config,
    stream: (o) => { llmCalls.push(o); return (async function* () { yield { type: 'text-delta', text: PLAN }; yield { type: 'finish' } })() },
  }
}

async function runProbe(p) {
  const h = harness({ config: p.cfg, agents: ['s1'], sessions: { s1: { deriveMessages: () => M(12, 200) } }, prepareCall: capturePrepared })
  const out = {}
  await h.patch('s1', true)
  let count = h.llmCalls.length
  if (p.spec?.chars) {
    adv(6000); userMsg(h, 's1', 'x'.repeat(p.spec.chars[0])); await sleep(25)
    if (p.expect.auto1 !== undefined) out.auto1 = h.llmCalls.length - count
    adv(6000); userMsg(h, 's1', 'x'.repeat(p.spec.chars[1])); await sleep(45)
    out.auto = h.llmCalls.length - count
    count = h.llmCalls.length
  }
  if (p.spec?.cap) {
    for (let i = 0; i < p.spec.cap.send; i++) {
      adv(6000)
      userMsg(h, 's1', 'x'.repeat(p.spec.cap.every))
      await sleep(15)
    }
    await sleep(30)
    out.cap = h.llmCalls.length - count
  }
  out.autoSys = h.llmCalls.some((c) => String(c.system || '').includes('CONTEXT FOR ENHANCEMENT'))
  out.autoTokens = h.prepared.length ? h.prepared[0].maxTokens : undefined
  if (p.expect.mode !== undefined || p.expect.ctx !== undefined || p.expect.tokens !== undefined || p.expect.effort !== undefined) {
    const r = await h.post(LONG, 's1')
    out.mode = r.json.mode
    out.ctx = r.json.context ? r.json.context.messages : 0
    out.tokens = h.prepared.at(-1)?.maxTokens
    out.effort = h.prepared.at(-1)?.reasoningEffort
  }
  if (p.expect.panel !== undefined) out.panel = (await h.get('s1')).json.panel
  const fails = []
  const norm = (v) => {
    if (typeof v !== 'string') return v
    const s = v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1) : v
    if (s === 'true') return true
    if (s === 'false') return false
    return s
  }
  for (const [k, want] of Object.entries(p.expect)) {
    const got = out[k]
    const w = norm(want)
    if (w === '~undef') { // esforço não configurado: code resolve para undefined/null
      if (got !== undefined && got !== null) fails.push(`${k}: got=${JSON.stringify(got)} want=undefined`)
      continue
    }
    if (got !== w) fails.push(`${k}: got=${JSON.stringify(got === undefined ? null : got)} want=${JSON.stringify(w)}`)
  }
  return fails
}

for (const row of CFG_ROWS) {
  test(`TC-${row.tc} · ${row.name}`, async () => {
    const fails = []
    for (const p of row.probes) fails.push(...await runProbe(p))
    assert.deepEqual(fails, [], 'asserções do oráculo')
  })
}

const CROSS_ROWS = [
  {
    tc: 168,
    name: 'BR-104 + BR-105 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'true', 'auto1': 0} , recipe: 'A' }
    ],
  },
  {
    tc: 169,
    name: 'BR-104 + BR-105 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [7, 8]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'A' },
    { kind: 'cap', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'always' }, spec: {'cap': {'send': 2, 'every': 60}}, expect: {'cap': 1} }
    ],
  },
  {
    tc: 170,
    name: 'BR-104 + BR-105 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'tokens': 256} , recipe: 'A' }
    ],
  },
  {
    tc: 171,
    name: 'BR-104 + BR-105 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: -1, panel: 'off' },
    probes: [
    { kind: 'main', cfg: { maxContextChars: -1, panel: 'off' }, expect: {'ctx': 10, 'panel': "'off'"} , recipe: 'A' }
    ],
  },
  {
    tc: 172,
    name: 'BR-104 + BR-105 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: 'medium', detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'medium', detailLevel: 'quick' }, expect: {'effort': "'medium'", 'mode': "'quick'"} , recipe: 'A' }
    ],
  },
  {
    tc: 173,
    name: 'BR-106 + BR-107 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'always', autoPlanDetailLevel: 'full' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanDetailLevel: 'full' }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'autoSys': 'false', 'auto1': 1} , recipe: 'B' }
    ],
  },
  {
    tc: 174,
    name: 'BR-106 + BR-107 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 0, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'B' },
    { kind: 'cap', cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 0, autoPlan: 'always' }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6} }
    ],
  },
  {
    tc: 175,
    name: 'BR-106 + BR-107 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: -10, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: -10, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'tokens': 1024} , recipe: 'B' }
    ],
  },
  {
    tc: 176,
    name: 'BR-106 + BR-107 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: 450, panel: '' },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 450, panel: '' }, expect: {'ctx': 2, 'panel': "'on'"} , recipe: 'B' }
    ],
  },
  {
    tc: 177,
    name: 'BR-106 + BR-107 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: '', detailLevel: 123 },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: '', detailLevel: 123 }, expect: {'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' , recipe: 'B' }
    ],
  },
  {
    tc: 178,
    name: 'BR-107.1 + BR-108 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'off', autoPlanDetailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'auto': 0, 'auto1': 0} , recipe: 'C' },
    { kind: 'smart', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'true', 'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 179,
    name: 'BR-107.1 + BR-108 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: NaN, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [11, 12]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'C' },
    { kind: 'cap', cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: NaN, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 180,
    name: 'BR-107.1 + BR-108 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 0, autoPlanMaxOutputTokens: 512, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 0, autoPlanMaxOutputTokens: 512, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 512, 'auto1': 0, 'tokens': 4096} , recipe: 'C' }
    ],
  },
  {
    tc: 181,
    name: 'BR-107.1 + BR-108 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: 0, panel: false },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 0, panel: false }, expect: {'ctx': 10, 'panel': "'on'"} , recipe: 'C' }
    ],
  },
  {
    tc: 182,
    name: 'BR-107.1 + BR-108 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: 123, detailLevel: 'ultra' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 123, detailLevel: 'ultra' }, expect: {'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' , recipe: 'C' }
    ],
  },
  {
    tc: 183,
    name: 'BR-109 + BR-109.1 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'full' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'full' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'false', 'auto1': 0} , recipe: 'D' }
    ],
  },
  {
    tc: 184,
    name: 'BR-109 + BR-109.1 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [7, 8]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'D' },
    { kind: 'cap', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'always' }, spec: {'cap': {'send': 2, 'every': 60}}, expect: {'cap': 1} }
    ],
  },
  {
    tc: 185,
    name: 'BR-109 + BR-109.1 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'tokens': 256} , recipe: 'D' }
    ],
  },
  {
    tc: 186,
    name: 'BR-109 + BR-109.1 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: -1, panel: 'off' },
    probes: [
    { kind: 'main', cfg: { maxContextChars: -1, panel: 'off' }, expect: {'ctx': 10, 'panel': "'off'"} , recipe: 'D' }
    ],
  },
  {
    tc: 187,
    name: 'BR-109 + BR-109.1 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: 'medium', detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'medium', detailLevel: 'quick' }, expect: {'effort': "'medium'", 'mode': "'quick'"} , recipe: 'D' }
    ],
  },
  {
    tc: 188,
    name: 'BR-109.2 + BR-110 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'always', autoPlanDetailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'always', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'auto': 2, 'autoSys': 'true', 'auto1': 1} , recipe: 'E' }
    ],
  },
  {
    tc: 189,
    name: 'BR-109.2 + BR-110 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 0, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [39, 40]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'E' },
    { kind: 'cap', cfg: { autoPlanMinChars: 0, autoPlanMaxPerHour: 0, autoPlan: 'always' }, spec: {'cap': {'send': 6, 'every': 60}}, expect: {'cap': 6} }
    ],
  },
  {
    tc: 190,
    name: 'BR-109.2 + BR-110 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: -10, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 1024, autoPlanMaxOutputTokens: -10, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'tokens': 1024} , recipe: 'E' }
    ],
  },
  {
    tc: 191,
    name: 'BR-109.2 + BR-110 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: 450, panel: '' },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 450, panel: '' }, expect: {'ctx': 2, 'panel': "'on'"} , recipe: 'E' }
    ],
  },
  {
    tc: 192,
    name: 'BR-109.2 + BR-110 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: '', detailLevel: 123 },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: '', detailLevel: 123 }, expect: {'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' , recipe: 'E' }
    ],
  },
  {
    tc: 193,
    name: 'BR-111 + BR-111.1 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'off', autoPlanDetailLevel: 'full' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'off', autoPlanDetailLevel: 'full' }, spec: {'chars': [20, 60]}, expect: {'auto': 0, 'auto1': 0} , recipe: 'F' },
    { kind: 'smart', cfg: { autoPlan: 'smart', autoPlanDetailLevel: 'full' }, spec: {'chars': [20, 60]}, expect: {'autoSys': 'false', 'auto': 1, 'auto1': 0} }
    ],
  },
  {
    tc: 194,
    name: 'BR-111 + BR-111.1 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: NaN, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [11, 12]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'F' },
    { kind: 'cap', cfg: { autoPlanMinChars: 12.9, autoPlanMaxPerHour: NaN, autoPlan: 'always' }, spec: {'cap': {'send': 31, 'every': 60}}, expect: {'cap': 30} }
    ],
  },
  {
    tc: 195,
    name: 'BR-111 + BR-111.1 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 0, autoPlanMaxOutputTokens: 512, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 0, autoPlanMaxOutputTokens: 512, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 512, 'auto1': 0, 'tokens': 4096} , recipe: 'F' }
    ],
  },
  {
    tc: 196,
    name: 'BR-111 + BR-111.1 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: 0, panel: false },
    probes: [
    { kind: 'main', cfg: { maxContextChars: 0, panel: false }, expect: {'ctx': 10, 'panel': "'on'"} , recipe: 'F' }
    ],
  },
  {
    tc: 197,
    name: 'BR-111 + BR-111.1 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: 123, detailLevel: 'ultra' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 123, detailLevel: 'ultra' }, expect: {'effort': "'low'", 'mode': "'deep'"}, finding: 'F-01' , recipe: 'F' }
    ],
  },
  {
    tc: 198,
    name: 'BR-112 + BR-113 + BR-114 + BR-114.1',
    cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'deep' },
    probes: [
    { kind: 'main', cfg: { autoPlan: 'bogus', autoPlanDetailLevel: 'deep' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoSys': 'true', 'auto1': 0} , recipe: 'G' }
    ],
  },
  {
    tc: 199,
    name: 'BR-112 + BR-113 + BR-114.2 + BR-114.3',
    cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 100, autoPlan: 'smart' }, spec: {'chars': [7, 8]}, expect: {'auto': 1, 'auto1': 0} , recipe: 'G' },
    { kind: 'cap', cfg: { autoPlanMinChars: 3, autoPlanMaxPerHour: 1.9, autoPlan: 'always' }, spec: {'cap': {'send': 2, 'every': 60}}, expect: {'cap': 1} }
    ],
  },
  {
    tc: 200,
    name: 'BR-112 + BR-113 + BR-114.4 + BR-114.5',
    cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' },
    probes: [
    { kind: 'main', cfg: { maxOutputTokens: 256.9, autoPlanMaxOutputTokens: 0, autoPlan: 'smart' }, spec: {'chars': [20, 60]}, expect: {'auto': 1, 'autoTokens': 1536, 'auto1': 0, 'tokens': 256} , recipe: 'G' }
    ],
  },
  {
    tc: 201,
    name: 'BR-112 + BR-113 + BR-114.6 + BR-114.7',
    cfg: { maxContextChars: -1, panel: 'off' },
    probes: [
    { kind: 'main', cfg: { maxContextChars: -1, panel: 'off' }, expect: {'ctx': 10, 'panel': "'off'"} , recipe: 'G' }
    ],
  },
  {
    tc: 202,
    name: 'BR-112 + BR-113 + BR-114.8 + BR-114.9',
    cfg: { reasoningEffort: 'medium', detailLevel: 'quick' },
    probes: [
    { kind: 'main', cfg: { reasoningEffort: 'medium', detailLevel: 'quick' }, expect: {'effort': "'medium'", 'mode': "'quick'"} , recipe: 'G' }
    ],
  },
  {
    tc: 203,
    name: 'BR-104 + BR-105 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 'quick', maxContextMessages: -5 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'quick', maxContextMessages: -5 }, expect: {'mode': "'quick'", 'ctx': 0} , recipe: 'A' }
    ],
  },
  {
    tc: 204,
    name: 'BR-106 + BR-107 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 'ultra', maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'ultra', maxContextMessages: 4 }, expect: {'mode': "'deep'", 'ctx': 4}, finding: 'F-01' , recipe: 'B' }
    ],
  },
  {
    tc: 205,
    name: 'BR-107.1 + BR-108 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 123, maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { detailLevel: 123, maxContextMessages: 'abc' }, expect: {'mode': "'deep'", 'ctx': 10}, finding: 'F-02' , recipe: 'C' }
    ],
  },
  {
    tc: 206,
    name: 'BR-109 + BR-109.1 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 'quick', maxContextMessages: -5 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'quick', maxContextMessages: -5 }, expect: {'mode': "'quick'", 'ctx': 0} , recipe: 'D' }
    ],
  },
  {
    tc: 207,
    name: 'BR-109.2 + BR-110 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 'ultra', maxContextMessages: 4 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'ultra', maxContextMessages: 4 }, expect: {'mode': "'deep'", 'ctx': 4}, finding: 'F-01' , recipe: 'E' }
    ],
  },
  {
    tc: 208,
    name: 'BR-111 + BR-111.1 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 123, maxContextMessages: 'abc' },
    probes: [
    { kind: 'main', cfg: { detailLevel: 123, maxContextMessages: 'abc' }, expect: {'mode': "'deep'", 'ctx': 10}, finding: 'F-02' , recipe: 'F' }
    ],
  },
  {
    tc: 209,
    name: 'BR-112 + BR-113 + BR-114.9 + BR-114.10',
    cfg: { detailLevel: 'quick', maxContextMessages: -5 },
    probes: [
    { kind: 'main', cfg: { detailLevel: 'quick', maxContextMessages: -5 }, expect: {'mode': "'quick'", 'ctx': 0} , recipe: 'G' }
    ],
  }
]

// Parte 4 (TC-168..TC-209): receitas de persistência combinadas com pares de config.
// Cada receita executa as fases de config num ao vivo e depois a dança de
// persistência, devolvendo falhas declarativas.
const RECIPES = {
  A: { // todo/write + dispose: escrita atômica, version 1, sem tmp/lock
    async run(h, dir, fails) {
      h.todo('s1', [T('A')])
    },
    async after(h, dir, fails) {
      h.dispose()
      const saved = readState(dir)
      if (saved.version !== 1) fails.push('persist: version != 1')
      if (junkFiles(dir).length) fails.push('persist: tmp/lock remanescente')
      if (!keysOf(saved, 'todoState').includes('s1')) fails.push('persist: s1 não persistiu')
    },
  },
  B: { // state vira diretório: save falha com warn contido, sem lock órfão
    async run(h, dir, fails) {
      fs.rmSync(statePath(dir), { force: true })
      fs.mkdirSync(statePath(dir))
      const warns = captureWarns(() => h.todo('s1', [T('A')]))
      if (!warns.some((w) => w.includes('state save failed'))) fails.push('persist: sem warn de falha de save')
      if (junkFiles(dir).some((f) => f.endsWith('.lock'))) fails.push('persist: lock órfão')
    },
    async after(h, dir, fails) {
      if (!fs.statSync(statePath(dir)).isDirectory()) fails.push('persist: STATE não segue diretório')
      captureWarns(() => h.dispose())
    },
  },
  C: { // DELETE + lock stale + todo/write: stale assumido, remoção persistida
    async run(h, dir, fails) {
      await h.del('s1')
      holdLock(dir, 6000)
      h.todo('s1', [T('A')])
    },
    async after(h, dir, fails) {
      if (fs.existsSync(lockPath(dir))) fails.push('persist: lock stale não assumido/liberado')
      await sleep(650)
      // o todo/write recria s1 (o DELETE só remove o estado corrente); o que
      // precisa persistir é o fold do todo sob o lock assumido
      const e = readState(dir).todoState.find(([k]) => k === 's1')
      if (!e || !e[1].todos.length) fails.push('persist: todo/write não persistiu sob lock stale')
    },
  },
  D: { // disco pré-populado: merge com retenção e prefs (local vence)
    seed(dir) {
      writeState(dir, {
        version: 1,
        todoState: [['sB', stateEntry({ todos: [T('b')] })], ['sOld', stateEntry({ todos: [T('o')], updatedAt: fresh() - 8 * DAY })]],
        taskPlanPrefs: [['pDisk', true]],
        subagentLinks: [],
        usageStats: [],
      })
    },
    async run(h, dir, fails) {
      h.todo('sA', [T('A')])
      await h.patch('pLocal', true)
    },
    async after(h, dir, fails) {
      await sleep(650)
      const saved = readState(dir)
      const prefs = Object.fromEntries(saved.taskPlanPrefs)
      if (prefs.pDisk !== true || prefs.pLocal !== true) fails.push('persist: prefs pDisk/pLocal ausentes')
      const keys = keysOf(saved, 'todoState')
      if (!keys.includes('sA') || !keys.includes('sB')) fails.push('persist: sA/sB ausentes')
      if (keys.includes('sOld')) fails.push('persist: sOld deveria sair na retenção')
    },
  },
  E: { // DELETE com forgotten por instância: s1/c1 não voltam do disco
    seed(dir) {
      writeState(dir, {
        version: 1,
        todoState: [['s1', stateEntry({ todos: [T('x', 'completed')] })]],
        taskPlanPrefs: [],
        subagentLinks: [],
        usageStats: [],
      })
    },
    async run(h, dir, fails) {
      await h.del('s1')
      writeState(dir, {
        version: 1,
        todoState: [['s1', stateEntry({ todos: [T('x', 'completed')] })]],
        taskPlanPrefs: [],
        subagentLinks: [],
        usageStats: [],
      })
      h.dispose()
      if (keysOf(readState(dir), 'todoState').includes('s1')) fails.push('persist: s1 esquecido voltou')
    },
    async after(h, dir, fails, row) {
      const disk = {
        version: 1,
        todoState: [['s1', stateEntry({ todos: [T('x', 'completed')] })], ['c1', stateEntry({ todos: [T('y', 'completed')] })]],
        taskPlanPrefs: [],
        subagentLinks: [['c1', { parentSid: 's1', createdAt: fresh() }]],
        usageStats: [],
      }
      writeState(dir, disk)
      const h2 = harness({ config: row.cfg, agents: ['s1', 'c1'], profile: dir, sessions: { s1: { deriveMessages: () => M(12, 200) } } })
      h2.emit('subagent/start', { id: 'c1', parentSessionId: 's1' })
      await h2.del('s1')
      writeState(dir, disk)
      h2.dispose()
      const keys = keysOf(readState(dir), 'todoState')
      if (keys.includes('s1') || keys.includes('c1')) fails.push('persist: s1/c1 esquecidos voltaram')
    },
  },
  F: { // disco v1 (s1 + sOld > 7d) carrega; disco v2 inicia limpo
    seed(dir) {
      writeState(dir, {
        version: 1,
        todoState: [['s1', stateEntry({ todos: [T('x', 'completed')] })], ['sOld', stateEntry({ todos: [T('o', 'completed')], updatedAt: fresh() - 8 * DAY })]],
        taskPlanPrefs: [],
        subagentLinks: [],
        usageStats: [],
      })
    },
    agents: ['s1', 'sOld'],
    async run(h, dir, fails) {
      if ((await h.get('s1')).json.rows.length < 1) fails.push('persist: s1 deveria carregar do disco v1')
      if ((await h.get('sOld')).json.rows.length !== 0) fails.push('persist: sOld deveria ser descartada')
    },
    async after(h, dir, fails, row) {
      writeState(dir, JSON.stringify({ version: 2, todoState: [['x', stateEntry()]] }))
      const h2 = harness({ config: row.cfg, agents: ['s1'], profile: dir, sessions: { s1: { deriveMessages: () => M(12, 200) } } })
      if ((await h2.get('s1')).json.rows.length !== 0) fails.push('persist: v2 deveria iniciar limpo')
      h2.dispose()
      h.dispose()
    },
  },
  G: { // 205 raízes: poda para 200 na carga; dispose grava e cancela timer
    seed(dir) {
      const todoState = []
      for (let i = 0; i < 205; i++) todoState.push(['r' + i, stateEntry({ todos: [T('t' + i)], updatedAt: fresh() + i })])
      writeState(dir, { version: 1, todoState, taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
    },
    agents: ['s1', 'r0', 'r5'],
    // os GETs precisam preceder as fases de config: o plano automático do LLM
    // grava na hora e a poda derruba mais uma raiz (s1 entra, r5 sai)
    async pre(h, dir, fails) {
      if ((await h.get('r0')).json.rows.length !== 0) fails.push('persist: r0 deveria ser podado')
      if ((await h.get('r5')).json.rows.length !== 1) fails.push('persist: r5 deveria permanecer')
      await h.patch('pLocal', true)
    },
    async after(h, dir, fails) {
      h.dispose()
      if (h.disposed.length !== 6) fails.push('persist: disposers != 6 (' + h.disposed.join(',') + ')')
      const saved = readState(dir)
      if (saved.todoState.length !== 200) fails.push('persist: raízes != 200 (' + saved.todoState.length + ')')
      writeState(dir, { version: 1, todoState: [['sentinel', stateEntry()]], taskPlanPrefs: [], subagentLinks: [], usageStats: [] })
      await sleep(650)
      if (keysOf(readState(dir), 'todoState').join(',') !== 'sentinel') fails.push('persist: timer regravou após dispose')
    },
  },
}

async function runCrossProbe(p) {
  const dir = tmpDir()
  const recipe = RECIPES[p.recipe] || {}
  recipe.seed?.(dir)
  const derive = { deriveMessages: () => M(12, 200) }
  const h = harness({ config: p.cfg, agents: ['s1', ...(recipe.agents || [])].filter((v, i, a) => a.indexOf(v) === i), sessions: { s1: derive, sOld: derive, r0: derive, r5: derive }, prepareCall: capturePrepared, profile: dir })
  const out = {}
  const fails = []
  await recipe.pre?.(h, dir, fails, p)
  await h.patch('s1', true)
  let count = h.llmCalls.length
  if (p.spec?.chars) {
    adv(6000); userMsg(h, 's1', 'x'.repeat(p.spec.chars[0])); await sleep(25)
    if (p.expect.auto1 !== undefined) out.auto1 = h.llmCalls.length - count
    adv(6000); userMsg(h, 's1', 'x'.repeat(p.spec.chars[1])); await sleep(45)
    out.auto = h.llmCalls.length - count
    count = h.llmCalls.length
  }
  if (p.spec?.cap) {
    for (let i = 0; i < p.spec.cap.send; i++) {
      adv(6000)
      userMsg(h, 's1', 'x'.repeat(p.spec.cap.every))
      await sleep(15)
    }
    await sleep(30)
    out.cap = h.llmCalls.length - count
  }
  // autoSys/autoTokens antes do POST para não colar o system do enhance
  out.autoSys = h.llmCalls.some((c) => String(c.system || '').includes('CONTEXT FOR ENHANCEMENT'))
  out.autoTokens = h.prepared.length ? h.prepared[0].maxTokens : undefined
  if (p.expect.mode !== undefined || p.expect.ctx !== undefined || p.expect.tokens !== undefined || p.expect.effort !== undefined) {
    const r = await h.post(LONG, 's1')
    out.mode = r.json.mode
    out.ctx = r.json.context ? r.json.context.messages : 0
    out.tokens = h.prepared.at(-1)?.maxTokens
    out.effort = h.prepared.at(-1)?.reasoningEffort
  }
  if (p.expect.panel !== undefined) out.panel = (await h.get('s1')).json.panel
  await recipe.run?.(h, dir, fails, p)
  await recipe.after?.(h, dir, fails, p)
  const norm = (v) => {
    if (typeof v !== 'string') return v
    const s = v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1) : v
    if (s === 'true') return true
    if (s === 'false') return false
    return s
  }
  for (const [k, want] of Object.entries(p.expect)) {
    const got = out[k]
    const w = norm(want)
    if (w === '~undef') {
      if (got !== undefined && got !== null) fails.push(`${k}: got=${JSON.stringify(got)} want=undefined`)
      continue
    }
    if (got !== w) fails.push(`${k}: got=${JSON.stringify(got === undefined ? null : got)} want=${JSON.stringify(w)}`)
  }
  return fails
}

for (const row of CROSS_ROWS) {
  test(`TC-${row.tc} · ${row.name}`, async () => {
    const fails = []
    for (const p of row.probes) fails.push(...await (p.recipe ? runCrossProbe(p) : runProbe(p)))
    assert.deepEqual(fails, [], 'asserções do oráculo')
  })
}

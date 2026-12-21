// Client (browser half) tests: client.js runs unmodified inside a vm with a tiny hook-capable React,
// a fake DOM, fake timers and a scripted fetch. Run: node --test --experimental-test-coverage test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))
const SRC = fs.readFileSync(CLIENT, 'utf8')
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)) }

// ------------------------------------------------------------------ minimal React (hooks + class boundary + portal)
function makeReact() {
  let cur = null
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Component: class Component { constructor(props) { this.props = props } },
    useState(init) {
      const inst = cur, i = inst.i++
      let hk = inst.hooks[i]
      if (!hk) {
        hk = inst.hooks[i] = { v: typeof init === 'function' ? init() : init }
        hk.set = (nv) => { const val = typeof nv === 'function' ? nv(hk.v) : nv; if (!Object.is(val, hk.v)) { hk.v = val; inst.root.invalidate() } }
      }
      return [hk.v, hk.set]
    },
    useRef(init) { const inst = cur, i = inst.i++; return inst.hooks[i] || (inst.hooks[i] = { current: init }) },
    useEffect(fn, deps) {
      const inst = cur, i = inst.i++
      let hk = inst.hooks[i]
      const changed = !hk || !deps || !hk.deps || deps.some((d, k) => !Object.is(d, hk.deps[k]))
      if (!hk) hk = inst.hooks[i] = { deps: undefined, cleanup: null }
      if (changed) inst.pending.push({ hk, fn, deps })
    },
  }
  const mountRoot = (Comp, props) => {
    const root = {
      insts: new Map(), dirty: false, rendering: false, tree: null, props, effects: [],
      invalidate() { this.dirty = true; if (!this.rendering) this.flush() },
      flush() {
        let n = 0; this.rendering = true
        try { do { this.dirty = false; this.render(); this.commit() } while (this.dirty && ++n < 50) } finally { this.rendering = false }
      },
      render() {
        const visited = new Set(); this.effects = []
        this.tree = this.node({ type: Comp, props: this.props, children: [] }, 'r', visited)
        for (const [p, inst] of [...this.insts]) if (!visited.has(p)) { this.cleanup(inst); this.insts.delete(p) }
      },
      commit() { for (const { hk, fn, deps } of this.effects) { if (typeof hk.cleanup === 'function') hk.cleanup(); hk.cleanup = fn() ; hk.deps = deps } },
      cleanup(inst) { for (const hk of inst.hooks) if (hk && typeof hk.cleanup === 'function') { hk.cleanup(); hk.cleanup = null } },
      node(n, path, visited) {
        if (n === null || n === undefined || n === false || n === true) return null
        if (typeof n === 'string' || typeof n === 'number') return n
        if (Array.isArray(n)) return n.map((c, i) => this.node(c, path + '.' + i, visited)).filter((c) => c !== null)
        if (typeof n.type === 'string') return { tag: n.type, props: n.props, children: n.children.map((c, i) => this.node(c, path + '.' + i, visited)).flat(Infinity).filter((c) => c !== null) }
        visited.add(path)
        let inst = this.insts.get(path)
        if (!inst || inst.type !== n.type) {
          if (inst) this.cleanup(inst)
          inst = { type: n.type, hooks: [], i: 0, pending: [], root: this, state: null }
          if (n.type.prototype && n.type.prototype.render) { inst.obj = new n.type({ ...n.props, children: n.children }); inst.state = inst.obj.state }
          this.insts.set(path, inst)
        }
        const props = { ...n.props, children: n.children }
        inst.props = props
        if (inst.obj) {
          inst.obj.props = props; inst.obj.state = inst.state
          let child
          try { child = this.node(inst.obj.render(), path + '/', visited) } catch (err) {
            if (!n.type.getDerivedStateFromError) throw err
            inst.state = { ...inst.state, ...n.type.getDerivedStateFromError(err) }; inst.obj.state = inst.state
            if (inst.obj.componentDidCatch) inst.obj.componentDidCatch(err)
            child = this.node(inst.obj.render(), path + '/', visited)
          }
          return child
        }
        inst.i = 0; inst.pending = []
        let out
        cur = inst
        try { out = n.type(props) } finally { cur = null }
        for (const e of inst.pending) this.effects.push(e)
        return this.node(out, path + '/', visited)
      },
    }
    root.flush()
    return root
  }
  return { React, mountRoot }
}

// ------------------------------------------------------------------ environment
function walk(n, f) { if (n === null || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach((c) => walk(c, f)); return } f(n); (n.children || []).forEach((c) => walk(c, f)) }
const findAll = (tree, pred) => { const out = []; walk(tree, (n) => { if (n.tag && pred(n)) out.push(n) }); return out }
const byLabel = (tree, label) => findAll(tree, (n) => n.props['aria-label'] === label)[0]
const textOf = (n) => (typeof n === 'string' ? n : (n?.children || []).map(textOf).join(''))
const evt = () => ({ stopPropagation() {}, currentTarget: { style: {} } })

function env(opts = {}) {
  const { React, mountRoot } = makeReact()
  const ls = new Map(Object.entries(opts.ls || {}))
  const handlers = {}
  // The plugin warns on the console when a poll fails (a silent failure froze the live panel once).
  const consoleWarns = []
  const fakeConsole = { ...console, warn: (...a) => consoleWarns.push(a.join(' ')), error: (...a) => consoleWarns.push(a.join(' ')) }
  const timers = []; let timerId = 0; let nowT = 0
  const addTimer = (fn, ms, repeat) => { const id = ++timerId; timers.push({ id, fn, due: nowT + ms, ms, repeat }); return id }
  const e = {
    comps: {}, fetchCalls: [], ls, downloads: [], confirms: [], listenerLog: [],
    keyed: [], injectLog: [], // keyed slot registrations (no `id`) and every slots.inject() call
    fetchHandler: () => ({ status: 200, body: '{}' }),
    navigator: { language: opts.lang ?? 'en-US' },
    observers: [], resizeObservers: [], editors: {}, fallbackEditor: null, dock: null,
    loadedModule: null, disposed: [], consoleWarns,
    advance(ms) {
      const end = nowT + ms
      for (;;) {
        const next = timers.filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0]
        if (!next) break
        nowT = next.due
        if (next.repeat) next.due += next.ms; else timers.splice(timers.indexOf(next), 1)
        next.fn()
      }
      nowT = end
    },
  }
  const win = {
    location: { pathname: opts.pathname ?? '/', hash: opts.hash ?? '' },
    innerWidth: opts.innerWidth ?? 1920, innerHeight: opts.innerHeight ?? 1080,
    addEventListener(t, fn) { (handlers[t] ||= []).push(fn); e.listenerLog.push(['add', t]) },
    removeEventListener(t, fn) { handlers[t] = (handlers[t] || []).filter((f) => f !== fn); e.listenerLog.push(['remove', t]) },
    dispatchEvent(ev) { if (opts.dispatchThrows) throw new Error('no dispatch'); (handlers[ev.type] || []).slice().forEach((f) => f(ev)) },
    confirm(msg) { e.confirms.push(msg); if (opts.confirmThrows) throw new Error('no confirm'); return opts.confirmAnswer ?? true },
    ResizeObserver: opts.noResizeObserver ? undefined : class { constructor(cb) { this.cb = cb; e.resizeObservers.push(this) } observe(t) { this.target = t } disconnect() { this.disconnected = true } },
    __ModuleLoader__: {
      load(m) {
        const requireFn = (n) => {
          if (n === 'react') return React
          if (n === 'react-dom') { if (opts.reactDom === 'throw') throw new Error('no react-dom'); return opts.reactDom === 'noportal' ? {} : { createPortal: (child, target) => ({ type: 'portal', props: { target }, children: [child] }) } }
          throw new Error('unknown module ' + n)
        }
        const mod = m.factory(requireFn)
        e.loadedModule = mod
        const ctx = { slots: {
          inject: (slot, cb) => { e.injectLog.push(slot); const r = cb(); return opts.badDisposer ? undefined : (() => e.disposed.push(slot)) },
          // A keyed registration carries no `id`; `registerThrows` simulates the slots service refusing
          // the shadow ("same key + same priority throws naming the occupant").
          register: (meta, C) => {
            if (meta.id === undefined) { if (opts.registerThrows) throw opts.registerThrows === 'bare' ? 'bare refusal' : new Error('cell occupied'); e.keyed.push({ meta, C }) }
            else { e.comps[meta.id] = C; e.metas = { ...(e.metas || {}), [meta.id]: meta } }
            return () => {}
          },
        } }
        e.disposeAll = mod.apply(ctx, opts.config)
      },
    },
  }
  const doc = {
    querySelectorAll: (sel) => e.editors[sel] || [],
    querySelector: (sel) => (sel === '[data-composer-dock]' ? e.dock : e.fallbackEditor),
    createElement: () => { if (opts.createElementThrows) throw new Error('no dom'); const a = { click() { e.downloads.push({ name: a.download, href: a.href }) } }; return a },
    body: { id: 'body' },
    addEventListener: (t, fn) => { (docHandlers[t] ||= []).push(fn) },
    removeEventListener: (t, fn) => { docHandlers[t] = (docHandlers[t] || []).filter((f) => f !== fn) },
    dispatchEvent: (ev) => { (docHandlers[ev.type] || []).slice().forEach((f) => f(ev)) },
  }
  const docHandlers = {}
  e.win = win
  const localStorage = {
    // lsThrows can be flipped at runtime (e.lsThrows) to make the storage fail mid-scenario
    getItem: (k) => { if (opts.lsThrows || e.lsThrows) throw new Error('ls'); return ls.has(k) ? ls.get(k) : null },
    setItem: (k, v) => { if (opts.lsThrows || e.lsThrows) throw new Error('ls'); ls.set(k, v) },
  }
  e.lsThrows = !!opts.lsThrows
  const fetch = (url, o) => {
    e.fetchCalls.push({ url, ...o })
    const r = e.fetchHandler(url, o)
    if (r instanceof Error) return Promise.reject(r)
    if (r && typeof r.then === 'function') return r
    return Promise.resolve({ ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: () => Promise.resolve(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})) })
  }
  const sandbox = {
    window: win, document: doc, localStorage, fetch, console: fakeConsole, navigator: e.navigator, AbortController, encodeURIComponent, Date, Math, JSON,
    setTimeout: (fn, ms) => addTimer(fn, ms, false), clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) },
    setInterval: (fn, ms) => addTimer(fn, ms, true), clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) },
    Blob: class { constructor(parts, o) { this.parts = parts; this.type = o?.type } },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => { e.revoked = true } },
    CustomEvent: class { constructor(type) { this.type = type } },
    MutationObserver: class { constructor(cb) { this.cb = cb; e.observers.push(this) } observe(t, o) { this.target = t; this.opts = o } disconnect() { this.disconnected = true } },
    ResizeObserver: win.ResizeObserver,
    Number, String, Array, Object,
  }
  vm.createContext(sandbox)
  new vm.Script(SRC, { filename: pathToFileURL(CLIENT).href }).runInContext(sandbox)
  const roots = []
  e.mount = (id, props) => {
    const root = mountRoot(e.comps[id], props)
    roots.push(root)
    return { root, get tree() { return root.tree }, rerender(p) { if (p) root.props = p; root.flush() }, unmount() { root.render = () => {}; for (const i of root.insts.values()) root.cleanup(i); root.insts.clear() } }
  }
  e.win = win
  e.doc = doc
  e.emitWindow = (type) => (handlers[type] || []).slice().forEach((f) => f({ type }))
  e.docDispatch = (ev) => doc.dispatchEvent(ev)
  return e
}

const row = (o = {}) => ({ key: 'k' + Math.random(), id: 'T1', content: 'do it', status: 'pending', weight: 1, estimate: null, dependsOn: [], auto: false, depth: 0, sessionId: 's1', agent: null, ...o })
const planState = (o = {}) => ({ planId: 1, rev: 1, mode: 'deep', source: 'live', stamp: 'st1', tasks: [], todos: [{}], rows: [row()], panel: 'on', usage: null, ...o })
const jsonRes = (body, status = 200) => ({ status, body })

// ------------------------------------------------------------------ loader / registration
test('module registration: slots, metadata, disposers (also when a slot returns no disposer)', () => {
  const e = env()
  assert.deepEqual(Object.keys(e.comps).sort(), ['enhance-prompt', 'enhance-prompt-task-panel'])
  assert.deepEqual(Array.from(e.loadedModule.inject), ['slots'])
  assert.equal(e.metas['enhance-prompt-task-panel'].name, 'conversation.composer.dock'); assert.equal(e.metas['enhance-prompt-task-panel'].order, 30)
  assert.equal(e.metas['enhance-prompt-task-panel'].inject('abc').sessionId, 'abc')
  assert.equal(e.metas['enhance-prompt'].name, 'conversation.input.right')
  assert.equal(e.metas['enhance-prompt'].inject('abc').sessionId, 'abc')
  e.disposeAll()
  assert.equal(e.disposed.length, 3)
  assert.ok(e.disposed.includes('tool.call.toolview'), 'the native todo_write card shadow is dropped too')
  const bad = env({ badDisposer: true }); bad.disposeAll()
})

// ------------------------------------------------------------------ native todo_write card (tool.call.toolview)
// DSH draws its own checklist card for every `todo_write` call (dsh-client-ui-tool, keyed view
// `todo_write`). While the Task Plan panel is on that card is a second, poorer copy of the plan:
// the plugin shadows it through the keyed slot service (lowest live priority renders) and drops
// the shadow the moment the panel goes off, so DSH's shipped view renders again without an F5.
const TODO_EVENT = 'dsh-enhance-prompt-taskplan-change'
const TODO_SLOT = 'tool.call.toolview'
const todoShadow = (e) => e.keyed.filter((k) => k.meta.name === TODO_SLOT)
const todoInjects = (e) => e.injectLog.filter((s) => s === TODO_SLOT).length

test('native todo card: shadowed while the Task Plan is on, restored when it is off (no F5)', () => {
  const e = env()
  assert.equal(todoInjects(e), 1, 'registered at apply: the Task Plan is on by default')
  const k = todoShadow(e)
  assert.equal(k.length, 1)
  assert.equal(k[0].meta.name, TODO_SLOT); assert.equal(k[0].meta.key, 'todo_write')
  assert.equal(k[0].meta.priority, -1, 'below the shipped view (priority 0): the lowest live entry renders')
  assert.equal(k[0].C({ sessionId: 's1', toolName: 'todo_write', phase: 'start', block: {} }), null, 'the shadow draws nothing')
  // Task Plan off -> the shadow is dropped, so DSH's shipped view renders again
  e.ls.set('dsh-enhance-prompt-taskplan', '0'); e.emitWindow(TODO_EVENT)
  assert.deepEqual(e.disposed, [TODO_SLOT]); assert.equal(todoInjects(e), 1, 'off only drops')
  // Task Plan on again -> shadowed again
  e.ls.set('dsh-enhance-prompt-taskplan', '1'); e.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(e), 2)
  // a repeated event with nothing to change touches nothing
  e.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(e), 2); assert.deepEqual(e.disposed, [TODO_SLOT])
  // plugin disposal drops the shadow and stops following the toggle
  e.disposeAll()
  assert.equal(e.disposed.filter((s) => s === TODO_SLOT).length, 2)
  assert.ok(e.listenerLog.some((l) => l[0] === 'remove' && l[1] === TODO_EVENT), 'toggle listener removed')
  e.ls.set('dsh-enhance-prompt-taskplan', '0'); e.emitWindow(TODO_EVENT)
  e.ls.set('dsh-enhance-prompt-taskplan', '1'); e.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(e), 2, 'no registration after disposal')
  assert.equal(e.disposed.filter((s) => s === TODO_SLOT).length, 2, 'no disposal after disposal')
})

test('native todo card: honours hideNativeTodoCard: false, panel: off and a Task Plan that starts off', () => {
  for (const opts of [{ config: { hideNativeTodoCard: false } }, { config: { panel: 'off' } }, { ls: { 'dsh-enhance-prompt-taskplan': '0' } }]) {
    const e = env(opts)
    assert.equal(todoInjects(e), 0, 'not registered: ' + JSON.stringify(opts))
  }
  const off = env({ ls: { 'dsh-enhance-prompt-taskplan': '0' } })
  off.ls.set('dsh-enhance-prompt-taskplan', '1'); off.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(off), 1, 'switching the Task Plan on shadows the card')
  assert.equal(todoInjects(env({ config: { panel: 'on', hideNativeTodoCard: true } })), 1)
  // only the boolean false keeps the card; a missing or odd config means hide
  assert.equal(todoInjects(env({ config: { hideNativeTodoCard: 'no' } })), 1)
  for (const config of [undefined, null, 'x', { panel: 'yes' }]) assert.equal(todoInjects(env({ config })), 1, 'config ' + JSON.stringify(config))
  // panel: off wins over the toggle: there is no panel to replace the card with
  const forced = env({ config: { panel: 'off' } })
  forced.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(forced), 0)
})

test('native todo card: the poll payload corrects the options when the row config did not reach the client', async () => {
  // Full and unchanged GET answers alike may carry `panel` and `hideNativeTodoCard`; partial ones carry neither.
  const e = env()
  let reply = jsonRes({ planId: null, panel: 'on', hideNativeTodoCard: false })
  e.fetchHandler = () => reply
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' })
  await settle(); assert.deepEqual(e.disposed, [TODO_SLOT], 'the Host says: keep the native card')
  reply = jsonRes({ planId: null, panel: 'on', hideNativeTodoCard: true }); e.advance(1500); await settle()
  assert.equal(todoInjects(e), 2, 'the Host says: hide it again')
  reply = jsonRes({ planId: null, panel: 'off' }); e.advance(1500); await settle()
  assert.equal(e.disposed.filter((s) => s === TODO_SLOT).length, 2, 'panel off keeps the native card')
  reply = jsonRes({ planId: null, panel: 'on' }); e.advance(1500); await settle()
  assert.equal(todoInjects(e), 3, 'panel back on')
  // partial, unchanged and non-object answers keep what is already known
  reply = jsonRes({ planId: 1, stamp: 'st1', rows: [row()], todos: [{}], usage: null }); e.advance(1500); await settle()
  reply = jsonRes({ planId: 1, stamp: 'st1', unchanged: true }); e.advance(1500); await settle()
  reply = { status: 200, body: 'null' }; e.advance(1500); await settle()
  reply = { status: 200, body: '[1]' }; e.advance(1500); await settle()
  assert.equal(todoInjects(e), 3); assert.equal(e.disposed.filter((s) => s === TODO_SLOT).length, 2)
  app.unmount()
  // the same option from both sides is not a change
  const both = env({ config: { hideNativeTodoCard: false } })
  both.fetchHandler = () => jsonRes({ planId: null, panel: 'on', hideNativeTodoCard: false })
  both.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.equal(todoInjects(both), 0)
})

test('native todo card: a refused shadow is reported once and leaves the native card alone', () => {
  const e = env({ registerThrows: true })
  assert.match(e.consoleWarns.at(-1), /could not shadow the native todo_write card: cell occupied/)
  assert.equal(todoShadow(e).length, 0)
  assert.equal(e.consoleWarns.filter((w) => /could not shadow/.test(w)).length, 1)
  // nothing is retried while the Task Plan stays on...
  e.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(e), 1)
  // ...but the next off/on cycle tries once more
  e.ls.set('dsh-enhance-prompt-taskplan', '0'); e.emitWindow(TODO_EVENT)
  e.ls.set('dsh-enhance-prompt-taskplan', '1'); e.emitWindow(TODO_EVENT)
  assert.equal(todoInjects(e), 2)
  assert.equal(e.consoleWarns.filter((w) => /could not shadow/.test(w)).length, 2)
  // a slot that returns no disposer is tolerated by the off switch
  const nodis = env({ badDisposer: true })
  nodis.ls.set('dsh-enhance-prompt-taskplan', '0'); nodis.emitWindow(TODO_EVENT)
  assert.equal(nodis.disposed.length, 0)
  // a non-Error throw is still reported
  assert.match(env({ registerThrows: 'bare' }).consoleWarns.at(-1), /could not shadow the native todo_write card: bare refusal/)
})

// ------------------------------------------------------------------ TaskPanel
test('panel: session id resolution (props, session object, URL path, hash, none)', async () => {
  const urls = []
  for (const [opts, props] of [
    [{}, { sessionId: 'p1' }], [{}, { session: { id: 'p2' } }],
    [{ pathname: '/chat/session/p3?x=1' }, {}], [{ hash: '#/session/p4' }, {}], [{}, {}], [{}, undefined],
  ]) {
    const e = env(opts); e.fetchHandler = (u, o) => { if (!o?.method) urls.push(u); return jsonRes({ planId: null }) }
    e.mount('enhance-prompt-task-panel', props); await settle()
  }
  assert.deepEqual(urls.map((u) => u.match(/session=([^&]*)/)[1]), ['p1', 'p2', 'p3', 'p4', '', ''])
})

test('panel: polling states (no plan, plan, unchanged, malformed, rejected, stamp, stop on unmount)', async () => {
  const e = env()
  let reply = jsonRes({ planId: null })
  e.fetchHandler = () => reply
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' })
  await settle(); assert.equal(app.tree, null, 'no plan -> hidden')
  reply = jsonRes(planState()); e.advance(1500); await settle()
  assert.ok(findAll(app.tree, (n) => n.props['aria-label'] === 'toggle').length === 1)
  assert.match(e.fetchCalls.at(-1).url, /session=s1$/)
  reply = jsonRes({ planId: 1, unchanged: true }); e.advance(1500); await settle()
  assert.match(e.fetchCalls.at(-1).url, /since=st1/); assert.ok(app.tree, 'unchanged keeps the panel')
  reply = { status: 200, body: 'not json' }; e.advance(1500); await settle(); assert.ok(app.tree)
  reply = new Error('offline'); e.advance(1500); await settle(); assert.ok(app.tree, 'last state kept on fetch error')
  reply = jsonRes(planState({ stamp: undefined, rows: [], tasks: [], todos: [] })); e.advance(1500); await settle()
  assert.equal(app.tree, null, 'cleared plan hides the panel')
  reply = { status: 200, body: 'null' }; e.advance(1500); await settle()
  reply = jsonRes(planState({ rows: undefined, tasks: [{ id: 'T1', content: 'A', weight: 2 }], todos: null, stamp: 's' })); e.advance(1500); await settle(); assert.ok(app.tree)
  reply = jsonRes(planState({ rows: [], tasks: [], todos: [{ id: 'L1', content: 'x', status: 'pending' }] })); e.advance(1500); await settle()
  // late response after unmount is ignored
  let resolve; reply = new Promise((r) => { resolve = r })
  e.advance(1500); app.unmount(); resolve({ ok: true, text: () => Promise.resolve(JSON.stringify(planState())) }); await settle()
  const n = e.fetchCalls.length; e.advance(5000); assert.equal(e.fetchCalls.length, n, 'interval cleared on unmount')
})

test('panel: an HTTP error from the poll keeps the last state and is reported on the console (never silent)', async () => {
  // Regression (live v1.6.4): the host answered the GET with 500 and the panel silently froze on its
  // last snapshot (PLAN 0/6) with nothing in the console from the plugin, so the root cause was
  // invisible. An error status must (1) keep the panel and its data, (2) NOT be parsed as "no plan"
  // (which would hide the panel), and (3) be reported once per failing poll with status and body.
  const e = env()
  let reply = jsonRes(planState())
  e.fetchHandler = () => reply
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' })
  await settle(); assert.ok(app.tree, 'panel is up')
  const before = textOf(app.tree)
  const warnsBefore = e.consoleWarns.length
  reply = jsonRes({ error: 'boom from the host' }, 500); e.advance(1500); await settle()
  assert.ok(app.tree, 'panel stays after a 500')
  assert.equal(textOf(app.tree), before, 'last snapshot is kept, not replaced')
  assert.match(e.fetchCalls.at(-1).url, /since=st1/, 'the client keeps polling with its last stamp')
  assert.equal(e.consoleWarns.length, warnsBefore + 1, 'one warning per failing poll')
  assert.match(e.consoleWarns.at(-1), /500/)
  assert.match(e.consoleWarns.at(-1), /boom from the host/)
  // A network failure (rejected fetch) is reported too, and also keeps the state.
  reply = new Error('offline'); e.advance(1500); await settle()
  assert.ok(app.tree); assert.match(e.consoleWarns.at(-1), /offline/)
  // A polyfilled response without `status` (ok:false) and a non-Error rejection are reported as well.
  reply = Promise.resolve({ ok: false, text: () => Promise.resolve('{"error":"no status field"}') }); e.advance(1500); await settle()
  assert.ok(app.tree); assert.match(e.consoleWarns.at(-1), /HTTP undefined .*no status field/)
  reply = Promise.resolve({ ok: undefined, status: 503, text: () => Promise.resolve('{"error":"status only"}') }); e.advance(1500); await settle()
  assert.ok(app.tree); assert.match(e.consoleWarns.at(-1), /HTTP 503 .*status only/)
  // An error status with an empty body is reported too (nothing to show but the status).
  reply = { status: 502, body: '' }; e.advance(1500); await settle()
  assert.ok(app.tree); assert.equal(e.consoleWarns.at(-1), '[enhance-prompt] Task Plan poll failed: HTTP 502 ')
  // An empty 2xx body is a malformed body: reported, state kept.
  reply = { status: 200, body: '' }; e.advance(1500); await settle()
  assert.ok(app.tree); assert.equal(e.consoleWarns.at(-1), '[enhance-prompt] Task Plan poll returned a malformed body: ')
  reply = Promise.reject('plain string rejection'); e.advance(1500); await settle()
  assert.ok(app.tree); assert.match(e.consoleWarns.at(-1), /plain string rejection/)
  // A malformed 2xx body is reported (not ignored) and keeps the state.
  reply = { status: 200, body: 'not json' }; e.advance(1500); await settle()
  assert.ok(app.tree); assert.match(e.consoleWarns.at(-1), /malformed body: not json/)
  // Recovery: the next good answer replaces the state and the stamp moves on.
  reply = jsonRes(planState({ stamp: 'st2', rows: [row({ id: 'T2', content: 'second' })] }))
  e.advance(1500); await settle()
  assert.match(textOf(app.tree), /second/)
  reply = jsonRes(planState({ stamp: 'st2' }), 200); e.advance(1500); await settle()
  const n = e.consoleWarns.length; assert.match(e.fetchCalls.at(-1).url, /since=st2/)
  assert.equal(e.consoleWarns.length, n, 'a good poll does not warn')
})

test('panel: reports the toggle preference, follows toggle events and honours localStorage failures', async () => {
  const e = env({ ls: { 'dsh-enhance-prompt-taskplan': '0' } })
  e.fetchHandler = () => jsonRes(planState())
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.equal(app.tree, null, 'toggle OFF hides the panel')
  assert.deepEqual(JSON.parse(e.fetchCalls.find((c) => c.method === 'PATCH').body), { sessionId: 's1', taskPlan: false })
  e.ls.set('dsh-enhance-prompt-taskplan', '1'); e.emitWindow('dsh-enhance-prompt-taskplan-change'); await settle()
  assert.ok(app.tree)
  app.unmount()
  const throwing = env({ lsThrows: true }); throwing.fetchHandler = () => jsonRes(planState())
  const a2 = throwing.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle(); assert.ok(a2.tree, 'defaults to ON when storage is unavailable')
  const noSid = env(); noSid.mount('enhance-prompt-task-panel', {}); await settle()
  assert.equal(noSid.fetchCalls.some((c) => c.method === 'PATCH'), false, 'no PATCH without a session id')
  const rej = env(); rej.fetchHandler = (u, o) => (o?.method === 'PATCH' ? new Error('x') : jsonRes({ planId: null })); rej.mount('enhance-prompt-task-panel', { sessionId: 's' }); await settle()
})

test('panel: measures the composer card (ResizeObserver, resize event, zero width, missing card)', async () => {
  const mkCard = (w) => ({ getBoundingClientRect: () => ({ width: w }) })
  const e = env(); e.dock = { parentElement: mkCard(1000) }; e.fetchHandler = () => jsonRes(planState({ mode: 'deep' }))
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's' }); await settle()
  assert.equal(findAll(app.tree, (n) => n.tag === 'div' && n.props.style?.width === '900px').length, 1)
  assert.equal(e.resizeObservers.length, 1); e.resizeObservers[0].cb(); e.emitWindow('resize')
  e.dock.parentElement = mkCard(0); e.emitWindow('resize')
  app.unmount(); assert.equal(e.resizeObservers[0].disconnected, true)
  const noRo = env({ noResizeObserver: true }); noRo.dock = { parentElement: mkCard(500) }; noRo.fetchHandler = () => jsonRes(planState())
  noRo.mount('enhance-prompt-task-panel', { sessionId: 's' }); await settle()
  const noCard = env(); noCard.dock = { parentElement: null }; noCard.fetchHandler = () => jsonRes(planState()); noCard.mount('enhance-prompt-task-panel', { sessionId: 's' }); await settle()
  const noDock = env(); noDock.fetchHandler = () => jsonRes(planState()); const a = noDock.mount('enhance-prompt-task-panel', { sessionId: 's' }); await settle()
  assert.equal(findAll(a.tree, (n) => n.props.style?.width === '100%' && n.props.style?.order === 99).length, 1)
})

const panelWith = async (state, opts = {}) => {
  const e = env(opts); e.fetchHandler = (u, o) => (o?.method ? jsonRes({}) : jsonRes(state))
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  return { e, app }
}

test('panel: layouts cycle through all five positions; floating layouts portal to body when react-dom exists', async () => {
  const { e, app } = await panelWith(planState())
  const seen = []
  for (let i = 0; i < 6; i++) {
    const btn = byLabel(app.tree, 'layout'); seen.push(btn.props.title)
    btn.props.onClick(evt()); await settle()
  }
  assert.equal(new Set(seen).size, 5)
  assert.equal(e.ls.get('dsh-enhance-prompt-task-layout'), 'right-bottom')
  for (const layout of ['bottom', 'right-bottom', 'right-top', 'left-top', 'left-bottom', 'bogus']) {
    const x = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': layout } })
    const portal = findAll(x.app.tree, (n) => n.tag === 'portal')
    assert.equal(portal.length, layout === 'bottom' || layout === 'bogus' ? 0 : 1, layout)
  }
  const noDom = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-top' }, reactDom: 'throw' })
  assert.equal(findAll(noDom.app.tree, (n) => n.tag === 'portal').length, 0); assert.ok(noDom.app.tree)
  const noPortal = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-top' }, reactDom: 'noportal' }); assert.ok(noPortal.app.tree)
  const bad = await panelWith(planState(), { lsThrows: true }); bad.app.tree // layout falls back to bottom; saveLayout failure is contained
  byLabel(bad.app.tree, 'layout').props.onClick(evt())
})

test('panel: side layouts wrap the header so no control is clipped by the fixed 310px panel', async () => {
  // Regression (live v1.6.4 check, item g): in the four floating layouts the panel is
  // position:fixed, 310px wide and overflow:hidden, but the header was a nowrap flex row
  // holding the title, LIVE/PLAN, toggle, progress bar, counters and 5 buttons, every one
  // flexShrink:0. The trailing controls (layout, clear, MD, {}, close) were cut off and
  // the user lost the only way back to the bottom layout. The header must wrap.
  const header = (tree) => findAll(tree, (n) => n.props.style?.cursor === 'pointer' && n.props.onClick && !n.props['aria-label'])[0]
  for (const layout of ['right-bottom', 'right-top', 'left-top', 'left-bottom']) {
    const { app } = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': layout } })
    assert.ok(app.tree, layout)
    const h = header(app.tree)
    assert.ok(h, 'header found in ' + layout)
    assert.equal(h.props.style.flexWrap, 'wrap', layout + ': header must wrap its controls')
    // The wrapped second line (counters + buttons) is centred in the card, not stuck to the left.
    assert.equal(h.props.style.justifyContent, 'center', layout + ': wrapped line is centred')
    // Every header control is still rendered and reachable (nothing dropped to save space).
    for (const label of ['toggle', 'layout', 'clear', 'export-md', 'export-json', 'close']) {
      assert.ok(byLabel(app.tree, label), layout + ': control ' + label + ' is present')
    }
    // The bottom layout keeps its single-row header (it spans the composer card).
  }
  const bottom = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'bottom' } })
  assert.equal(header(bottom.app.tree).props.style.flexWrap, 'nowrap')
  assert.equal(header(bottom.app.tree).props.style.justifyContent, 'flex-start', 'bottom: single row, title stays left')
})

test('panel: side panels are resizable (corner + edges), clamped, persisted in one shared size, and reset on double-click', async () => {
  // Feature: the four floating layouts let the user drag the corner (both axes) or the
  // left/right edges (width) and the bottom edge (height). One size is shared by the four
  // side layouts and persisted in localStorage; the anchors stay in the corners so the
  // panel only ever grows inward. A double-click on a handle restores the default size.
  const SIZE_KEY = 'dsh-enhance-prompt-task-size'
  const panel = (tree) => findAll(tree, (n) => n.props.style?.position === 'fixed')[0]
  const handle = (tree, label) => byLabel(tree, label)
  // a real DOM event has both stopPropagation and preventDefault (the "with methods" branch)
  const ptr = (x, y) => ({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {}, button: 0 })
  const drag = async (e, app, label, from, to) => {
    handle(app.tree, label).props.onPointerDown(ptr(from[0], from[1])); await settle()
    e.docDispatch({ type: 'pointermove', ...ptr(to[0], to[1]) }); await settle()
    e.docDispatch({ type: 'pointerup', ...ptr(to[0], to[1]) }); await settle()
  }
  const { e, app } = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'right-bottom' } })
  const p0 = panel(app.tree)
  assert.equal(p0.props.style.width, 310, 'default width')
  // right-bottom: anchored right+bottom, so the moving edges are left + top; the corner sits top-left.
  assert.ok(handle(app.tree, 'resize-corner') && handle(app.tree, 'resize-edge-v') && handle(app.tree, 'resize-edge-h'), 'corner + two free-edge handles')
  assert.equal(handle(app.tree, 'resize-corner').props.style.left, 0); assert.equal(handle(app.tree, 'resize-corner').props.style.top, 0), 'corner on the free corner (top-left for right-bottom)'
  assert.equal(handle(app.tree, 'resize-edge-v').props.style.left, 0, 'free vertical edge = left')
  assert.equal(handle(app.tree, 'resize-edge-h').props.style.top, 0, 'free horizontal edge = top')
  assert.equal(e.ls.get(SIZE_KEY), undefined, 'nothing saved before a drag')

  // Corner drag on the bottom-right anchor: the panel grows inward (pointer moves up-left):
  // 100px left = +100 width; 150px up = +150 height (the bottom anchor stays, the top rises).
  // Default height in a 1920x1080 viewport: min(64vh, 560px) = 560.
  await drag(e, app, 'resize-corner', [400, 700], [300, 550])
  assert.equal(panel(app.tree).props.style.width, 410, 'width grows by the leftward travel')
  assert.equal(panel(app.tree).props.style.maxHeight, 710, 'height grows by the upward travel')
  assert.equal(JSON.parse(e.ls.get(SIZE_KEY)).width, 410, 'width persisted')
  assert.equal(JSON.parse(e.ls.get(SIZE_KEY)).height, 710, 'height persisted')
  // The anchors did not move.
  assert.equal(panel(app.tree).props.style.right, 14); assert.equal(panel(app.tree).props.style.bottom, 14)

  // the left edge moving right shrinks a right-anchored panel
  await drag(e, app, 'resize-edge-v', [300, 400], [320, 400])
  assert.equal(panel(app.tree).props.style.width, 390); assert.equal(panel(app.tree).props.style.maxHeight, 710)
  // the top edge moving down shrinks a bottom-anchored panel; height only
  await drag(e, app, 'resize-edge-h', [400, 550], [400, 580])
  assert.equal(panel(app.tree).props.style.maxHeight, 680); assert.equal(panel(app.tree).props.style.width, 390)

  // Clamps: too small is floored, too big is capped by the viewport (vw-28 / vh-70).
  e.win.innerWidth = 1200; e.win.innerHeight = 800
  // pointer moves right/down (inward on the bottom-right anchor) past the minimums -> floored
  await drag(e, app, 'resize-corner', [300, 520], [1400, 1200])
  assert.equal(panel(app.tree).props.style.width, 220, 'min width floor')
  assert.equal(panel(app.tree).props.style.maxHeight, 160, 'min height floor')
  // pointer moves far up-left past the viewport caps -> capped (vw-28 / vh-70)
  await drag(e, app, 'resize-corner', [900, 780], [-500, -400])
  assert.equal(panel(app.tree).props.style.width, 1172, 'max width = vw - 28')
  assert.equal(panel(app.tree).props.style.maxHeight, 730, 'max height = vh - 70')

  // Double-click on a handle restores the default size (and persists it).
  { let stopped = 0; handle(app.tree, 'resize-corner').props.onDoubleClick({ stopPropagation() { stopped++ } }); assert.equal(stopped, 1, 'double-click stops propagation (keeps the header toggle quiet)'); await settle() }
  assert.equal(panel(app.tree).props.style.width, 310); assert.equal(panel(app.tree).props.style.maxHeight, 'min(64vh, 560px)')
  assert.equal(JSON.parse(e.ls.get(SIZE_KEY)), null, 'reset clears the saved size')

  // The saved size is restored on a fresh mount, in every side layout; bottom has no handles and ignores it.
  await drag(e, app, 'resize-edge-v', [800, 400], [780, 400])
  assert.equal(JSON.parse(e.ls.get(SIZE_KEY)).width, 330)
  // left-top: anchored left+top, so the corner is bottom-right and the free edges are right + bottom
  const lt = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-top' } })
  assert.equal(handle(lt.app.tree, 'resize-corner').props.style.right, 0); assert.equal(handle(lt.app.tree, 'resize-corner').props.style.bottom, 0)
  assert.equal(handle(lt.app.tree, 'resize-edge-v').props.style.right, 0); assert.equal(handle(lt.app.tree, 'resize-edge-h').props.style.bottom, 0)
  await drag(lt.e, lt.app, 'resize-edge-v', [400, 400], [420, 400])
  assert.equal(panel(lt.app.tree).props.style.width, 330, 'left-anchored: right edge moving right grows')
  for (const layout of ['right-top', 'left-top', 'left-bottom']) {
    const x = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': layout, [SIZE_KEY]: '{"width":420,"height":333}' } })
    assert.equal(panel(x.app.tree).props.style.width, 420, layout + ': width restored')
    assert.equal(panel(x.app.tree).props.style.maxHeight, 333, layout + ': height restored')
    assert.ok(handle(x.app.tree, 'resize-corner'), layout + ': handle present')
  }
  const bottom = await panelWith(planState(), { ls: { [SIZE_KEY]: '{"width":420,"height":333}' } })
  assert.equal(handle(bottom.app.tree, 'resize-corner'), undefined, 'bottom layout has no resize handles')
  assert.equal(panel(bottom.app.tree), undefined, 'bottom is not fixed')
  // A corrupt saved size falls back to the default; storage failures never break the drag.
  const corrupt = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-top', [SIZE_KEY]: '{"width":"wide"}' } })
  assert.equal(panel(corrupt.app.tree).props.style.width, 310, 'corrupt size -> default')
  const throwing = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-top' }, lsThrows: true })
  // with a throwing storage the saved layout is unreadable too -> the default bottom layout, still rendered
  assert.equal(handle(throwing.app.tree, 'resize-corner'), undefined, 'storage throwing -> default bottom layout, no crash')
  assert.ok(findAll(throwing.app.tree, (n) => n.props.style?.cursor === 'pointer' && n.props.onClick).length > 0, 'panel still renders')

  // Guards: a diagonal move on the horizontal edge never leaks into the width (and vice-versa),
  // a pointermove with no drag is ignored, a non-numeric viewport falls back to 1920x1080, and
  // a storage that throws on write (the layout read still works) never breaks the drag.
  const g = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'right-top' } })
  assert.equal(handle(g.app.tree, 'resize-corner').props.style.left, 0); assert.equal(handle(g.app.tree, 'resize-corner').props.style.bottom, 0, 'right-top: corner bottom-left')
  assert.equal(handle(g.app.tree, 'resize-edge-h').props.style.bottom, 0, 'right-top: free horizontal edge = bottom')
  g.e.docDispatch({ type: 'pointermove', clientX: 999, clientY: 999 }); await settle()
  assert.equal(panel(g.app.tree).props.style.width, 310, 'pointermove without a drag is ignored')
  await drag(g.e, g.app, 'resize-edge-h', [400, 300], [380, 340])
  assert.equal(panel(g.app.tree).props.style.maxHeight, 600, 'top-anchored: bottom edge moving down grows (+40)')
  assert.equal(panel(g.app.tree).props.style.width, 310, 'horizontal edge never changes the width')
  await drag(g.e, g.app, 'resize-edge-v', [300, 400], [260, 440])
  assert.equal(panel(g.app.tree).props.style.width, 350, 'vertical edge: right-anchored, leftward travel grows (+40)')
  assert.equal(panel(g.app.tree).props.style.maxHeight, 600, 'vertical edge never changes the height')
  // non-numeric viewport -> fallback 1920x1080, so the caps stay sane
  g.e.win.innerWidth = undefined; g.e.win.innerHeight = undefined
  // right-top: anchored top-right -> the panel grows leftward and downward
  await drag(g.e, g.app, 'resize-corner', [100, 100], [-5000, 5000])
  assert.equal(panel(g.app.tree).props.style.width, 1920 - 28, 'fallback viewport caps the width')
  assert.equal(panel(g.app.tree).props.style.maxHeight, 1080 - 70, 'fallback viewport caps the height')
  // a zero-sized viewport is as unusable as a non-numeric one (falsy -> fallback)
  g.e.win.innerWidth = 0; g.e.win.innerHeight = 0
  handle(g.app.tree, 'resize-corner').props.onPointerDown({ clientX: 0, clientY: 0 }); await settle()
  assert.equal(JSON.parse(g.e.ls.get(SIZE_KEY)).width, 1920 - 28, 'zero viewport falls back before the drag even starts')
  g.e.docDispatch({ type: 'pointerup', clientX: 0, clientY: 0 }); await settle()
  // a viewport smaller than the minimums keeps the minimums (the max never drops below them)
  g.e.win.innerWidth = 100; g.e.win.innerHeight = 100
  await drag(g.e, g.app, 'resize-corner', [0, 0], [-4000, 4000])
  assert.equal(panel(g.app.tree).props.style.width, 220, 'tiny viewport: max width floors at the minimum')
  assert.equal(panel(g.app.tree).props.style.maxHeight, 160, 'tiny viewport: max height floors at the minimum')
  // the events need no stopPropagation, and a storage that throws on write still lets the drag run
  const w = await panelWith(planState(), { ls: { 'dsh-enhance-prompt-task-layout': 'left-bottom' } })
  assert.equal(handle(w.app.tree, 'resize-corner').props.style.right, 0); assert.equal(handle(w.app.tree, 'resize-corner').props.style.top, 0, 'left-bottom: corner top-right')
  handle(w.app.tree, 'resize-corner').props.onPointerDown({ clientX: 10, clientY: 10 }); await settle()
  w.e.docDispatch({ type: 'pointermove', clientX: 30, clientY: 50 }); await settle()
  assert.equal(panel(w.app.tree).props.style.width, 330); assert.equal(panel(w.app.tree).props.style.maxHeight, 520, 'left-bottom: rightward/downward travel grows')
  w.e.lsThrows = true
  w.e.docDispatch({ type: 'pointerup', clientX: 30, clientY: 50 }); await settle()
  handle(w.app.tree, 'resize-corner').props.onDoubleClick({}); await settle()
  assert.equal(panel(w.app.tree).props.style.width, 310, 'reset still applies when the storage throws')
})

test('panel: expand / collapse, dismiss by revision, panel option off, hover handlers', async () => {
  const { app } = await panelWith(planState({ mode: 'quick' }))
  assert.equal(findAll(app.tree, (n) => n.props.style?.overflowY === 'auto').length, 0, 'quick + bottom starts collapsed')
  byLabel(app.tree, 'toggle').props.onClick(evt()); await settle()
  assert.equal(findAll(app.tree, (n) => n.props.style?.overflowY === 'auto').length, 1)
  const header = findAll(app.tree, (n) => n.props.style?.cursor === 'pointer' && n.props.onClick && !n.props['aria-label'])[0]
  header.props.onClick(); await settle()
  assert.equal(findAll(app.tree, (n) => n.props.style?.overflowY === 'auto').length, 0)
  const btn = byLabel(app.tree, 'toggle'); const ev = evt(); btn.props.onMouseEnter(ev); btn.props.onMouseLeave(ev)
  const lay = byLabel(app.tree, 'layout'); lay.props.onMouseLeave(evt())
  byLabel(app.tree, 'close').props.onClick(evt()); await settle(); assert.equal(app.tree, null)
  const off = await panelWith(planState({ panel: 'off' })); assert.equal(off.app.tree, null)
})

test('panel: row sources - host rows, legacy live merge, legacy plan, and every row decoration', async () => {
  // legacy host, live todos matched by content / containment / no match
  const live = await panelWith({ planId: 1, rev: 1, mode: 'deep', source: 'live', tasks: [{ id: 'T1', content: 'Create schema', weight: 3, estimate: 10, dependsOn: [] }, { id: 'T2', content: 'Write routes and handlers', weight: 2, estimate: 5, dependsOn: ['T1'] }], todos: [{ id: 'L1', content: 'Create schema', status: 'completed' }, { id: 'L2', content: 'routes', status: 'in_progress' }, { id: 'L3', content: 'Debug: fix', status: 'pending' }, { id: 'L4', content: '!!!', status: 'pending' }, { id: 'L5', status: 'pending' }] })
  assert.match(textOf(live.app.tree), /T1/)
  // legacy host, plan only (weights default, estimate default)
  const plan = await panelWith({ planId: 1, rev: 1, mode: 'quick', source: 'plan', tasks: [{ id: 'T1', content: 'A' }, { id: 'T2', content: 'B', weight: 2, estimate: 7, dependsOn: ['T1'] }], todos: null })
  assert.match(textOf(plan.app.tree), /PLAN/)
  // host rows with all decorations
  const rows = [
    row({ id: 'A', status: 'completed', weight: 2, estimate: 5, sessionId: 's1' }),
    row({ id: 'B', status: 'in_progress', weight: 3, dependsOn: ['A'], depth: 1, agent: 'kid' }),
    row({ id: 'C', status: 'pending', dependsOn: ['B', 'zzz'], auto: true, depth: 15, key: undefined }),
    row({ id: 'D', status: 'pending', dependsOn: undefined, depth: undefined, sessionId: undefined }),
  ]
  const full = await panelWith(planState({ rows, usage: { calls: 2, autoCalls: 1, inputTokens: 1500, outputTokens: 20, reasoningTokens: 5, unreported: 1 } }))
  const txt = textOf(full.app.tree)
  assert.match(txt, /LIVE/); assert.match(txt, /↳15/); assert.match(txt, /auto/); assert.match(txt, /⚡1\.5k/)
  const chip = findAll(full.app.tree, (n) => typeof n.props.title === 'string' && n.props.title.startsWith('LLM calls'))[0]
  assert.match(chip.props.title, /1 auto plans/); assert.match(chip.props.title, /reasoning 5/); assert.match(chip.props.title, /without usage report/)
  const small = await panelWith(planState({ rows: [row({ status: 'completed' })], usage: { calls: 1 } }))
  assert.match(textOf(small.app.tree), /1\/1 · 100%/)
  const sub = await panelWith(planState({ source: 'plan', todos: null, rows: [row({ depth: 2 })] })); assert.match(textOf(sub.app.tree), /LIVE/)
  const emptyRows = await panelWith(planState({ source: 'plan', todos: null, rows: [row({ weight: 0 })] })); assert.match(textOf(emptyRows.app.tree), /0%/)
  const noTasks = await panelWith({ planId: 1, rev: 1, source: 'live', todos: [{ id: 'L1', content: 'x', status: 'pending' }], rows: [row()] }); assert.ok(noTasks.app.tree)
  const noUsage = await panelWith(planState({ usage: { calls: 0 } })); assert.doesNotMatch(textOf(noUsage.app.tree), /⚡/)
})

test('panel: windowing of very long lists (no active task, active mid-list, active near the end)', async () => {
  const mk = (n, active) => Array.from({ length: n }, (_, i) => row({ key: 'k' + i, id: 'T' + i, status: i === active ? 'in_progress' : 'pending' }))
  for (const [n, active, expectStart] of [[1000, -1, 1], [1000, 500, 401], [1000, 990, 601]]) {
    const x = await panelWith(planState({ rows: mk(n, active) }))
    const rowsEl = findAll(x.app.tree, (nd) => typeof nd.props.style?.marginLeft === 'number')
    assert.equal(rowsEl.length, 400)
    assert.match(textOf(x.app.tree), new RegExp('showing ' + expectStart + '–'))
  }
})

test('panel: clear (confirm yes / no / throws) and exports (markdown, json, download failures)', async () => {
  const rows = [row({ id: 'A', status: 'completed', estimate: 5 }), row({ id: 'B', status: 'in_progress', dependsOn: ['A'], depth: 1, agent: 'kid', auto: true }), row({ id: 'C', depth: undefined, dependsOn: undefined })]
  const yes = await panelWith(planState({ rows, mode: undefined }), { confirmAnswer: true })
  byLabel(yes.app.tree, 'clear').props.onClick(evt()); await settle()
  assert.ok(yes.e.fetchCalls.some((c) => c.method === 'DELETE')); assert.equal(yes.app.tree, null)
  const no = await panelWith(planState({ rows }), { confirmAnswer: false })
  byLabel(no.app.tree, 'clear').props.onClick(evt()); assert.equal(no.e.fetchCalls.some((c) => c.method === 'DELETE'), false)
  const thr = await panelWith(planState({ rows }), { confirmThrows: true })
  byLabel(thr.app.tree, 'clear').props.onClick(evt()); assert.equal(thr.e.fetchCalls.some((c) => c.method === 'DELETE'), false)
  const rejDel = await panelWith(planState({ rows })); rejDel.e.fetchHandler = () => new Error('x'); byLabel(rejDel.app.tree, 'clear').props.onClick(evt())
  const ex = await panelWith(planState({ rows, mode: undefined }))
  byLabel(ex.app.tree, 'export-md').props.onClick(evt()); byLabel(ex.app.tree, 'export-json').props.onClick(evt())
  assert.deepEqual(ex.e.downloads.map((d) => d.name), ['task-plan.md', 'task-plan.json'])
  ex.e.advance(2500); assert.equal(ex.e.revoked, true)
  const nosid = env(); nosid.fetchHandler = () => jsonRes(planState({ rows })); const a = nosid.mount('enhance-prompt-task-panel', {}); await settle()
  byLabel(a.tree, 'export-md').props.onClick(evt()); byLabel(a.tree, 'clear').props.onClick(evt())
  const bad = await panelWith(planState({ rows }), { createElementThrows: true }); byLabel(bad.app.tree, 'export-md').props.onClick(evt())
})

// ------------------------------------------------------------------ Enhance button
const editorEl = (text, closestMap = {}) => ({ textContent: text, closest: (s) => closestMap[s] || null })
const btnProps = (extra = {}) => ({ sessionId: 's1', inputActions: { setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }, ...extra })
const enhanceBtn = (tree) => findAll(tree, (n) => n.props['aria-label'] === 'Enhance prompt' || n.props['aria-label'] === 'Cancel enhancement')[0]

test('button: editor discovery, draft tracking via MutationObserver, retry and cleanup', async () => {
  const e = env()
  // no editor yet -> retries every 500 ms
  const app = e.mount('enhance-prompt', btnProps())
  assert.equal(enhanceBtn(app.tree).props.disabled, true)
  e.editors['[data-lexical-editor="true"]'] = [editorEl('plain', {}), editorEl('  hello  ', { '[data-conversation-scroll]': {} })]
  e.advance(500); await settle()
  assert.equal(enhanceBtn(app.tree).props.disabled, false)
  assert.equal(e.observers.length, 1)
  e.observers[0].target.textContent = '   '; e.observers[0].cb(); assert.equal(enhanceBtn(app.tree).props.disabled, true)
  app.unmount(); assert.equal(e.observers[0].disconnected, true)
  // composer-class match on later selector, fallback query, retry timer cleanup
  const e2 = env(); e2.editors['[contenteditable="true"]'] = [editorEl('x', { '[class*="composer"]': {} })]
  e2.mount('enhance-prompt', btnProps())
  const e3 = env(); e3.fallbackEditor = editorEl('fallback text'); const a3 = e3.mount('enhance-prompt', btnProps()); assert.equal(enhanceBtn(a3.tree).props.disabled, false)
  const e4 = env(); const a4 = e4.mount('enhance-prompt', btnProps()); a4.unmount()
  // observer callback with an editor whose textContent is undefined
  const e5 = env(); e5.fallbackEditor = editorEl('x'); const a5 = e5.mount('enhance-prompt', btnProps())
  e5.observers[0].target.textContent = undefined; e5.observers[0].cb(); assert.equal(enhanceBtn(a5.tree).props.disabled, true)
  // draft emptied without the observer noticing: the click re-reads the DOM and does nothing
  const e6 = env(); e6.fallbackEditor = editorEl('text'); const a6 = e6.mount('enhance-prompt', btnProps())
  e6.fallbackEditor.textContent = ''; enhanceBtn(a6.tree).props.onClick(); assert.equal(e6.fetchCalls.filter((c) => c.method === 'POST').length, 0)
  e6.fallbackEditor.textContent = undefined; enhanceBtn(a6.tree).props.onClick(); assert.equal(e6.fetchCalls.filter((c) => c.method === 'POST').length, 0)
  // the editor disappeared after the draft was seen
  const e7 = env(); e7.fallbackEditor = editorEl('text'); const a7 = e7.mount('enhance-prompt', btnProps())
  e7.fallbackEditor = null; enhanceBtn(a7.tree).props.onClick(); assert.equal(e7.fetchCalls.filter((c) => c.method === 'POST').length, 0)
})

test('button: successful enhancement from the DOM draft, usage tooltip, truncation hint and error auto-clear', async () => {
  const e = env(); e.fallbackEditor = editorEl(' meu prompt ')
  const props = btnProps(); const app = e.mount('enhance-prompt', props)
  e.fetchHandler = () => jsonRes({ enhanced: 'melhor', usage: { inputTokens: 12000, outputTokens: 3 }, truncated: true })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(props.inputActions.last, 'melhor')
  const body = JSON.parse(e.fetchCalls.at(-1).body); assert.deepEqual([body.text, body.sessionId, body.detailLevel, body.taskPlan], ['meu prompt', 's1', 'deep', true])
  assert.match(textOf(app.tree), /cut by maxOutputTokens/); assert.match(enhanceBtn(app.tree).props.title, /last call: in 12k/)
  // BR-147: the truncation warning persists — it does NOT ride the 5 s error timer
  e.advance(5000); await settle(); assert.match(textOf(app.tree), /cut by maxOutputTokens/)
  // ... and the next enhance call clears it
  e.fetchHandler = () => jsonRes({ enhanced: 'outro' })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(props.inputActions.last, 'outro'); assert.doesNotMatch(textOf(app.tree), /cut by maxOutputTokens/)
  // real errors keep the ephemeral 5 s auto-clear
  e.fetchHandler = () => jsonRes({ error: 'boom' }, 500)
  enhanceBtn(app.tree).props.onClick(); await settle(); assert.match(textOf(app.tree), /boom/)
  e.advance(5000); await settle(); assert.doesNotMatch(textOf(app.tree), /boom/)
  // no inputActions at all
  const bare = env(); bare.fallbackEditor = editorEl('x'); const a = bare.mount('enhance-prompt', { sessionId: 's' })
  bare.fetchHandler = () => jsonRes({ enhanced: 'ok' }); enhanceBtn(a.tree).props.onClick(); await settle()
})

test('button: error paths (invalid JSON, server error, HTTP status, fetch failure, string errors)', async () => {
  const run = async (handler, props = btnProps()) => {
    const e = env(); e.fallbackEditor = editorEl('prompt'); const app = e.mount('enhance-prompt', props)
    e.fetchHandler = handler; enhanceBtn(app.tree).props.onClick(); await settle(); return { e, app, props }
  }
  let r = await run(() => ({ status: 502, body: '<html>bad gateway</html>' })); assert.match(textOf(r.app.tree), /invalid response \(HTTP 502\)/); assert.equal(r.props.inputActions.notified[0], 'error')
  r = await run(() => jsonRes({ error: 'boom' }, 500)); assert.match(textOf(r.app.tree), /boom/)
  r = await run(() => jsonRes({}, 503)); assert.match(textOf(r.app.tree), /HTTP 503/)
  r = await run(() => new Error('network down')); assert.match(textOf(r.app.tree), /network down/)
  r = await run(() => Promise.reject('plain string')); assert.match(textOf(r.app.tree), /plain string/)
  r = await run(() => Promise.reject(undefined)); assert.ok(r.app.tree)
  r = await run(() => ({ status: 502, body: 'x' }), { sessionId: 's' }); assert.match(textOf(r.app.tree), /invalid response/) // no notify
  r = await run(() => jsonRes({}, 500), { sessionId: 's' })
  r = await run(() => new Error('x'), { sessionId: 's' })
})

test('button: cancel while loading, disabled while empty and blocked states', async () => {
  const e = env(); e.fallbackEditor = editorEl('prompt'); const app = e.mount('enhance-prompt', btnProps())
  let resolve; e.fetchHandler = () => new Promise((r) => { resolve = r })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(enhanceBtn(app.tree).props['aria-label'], 'Cancel enhancement')
  enhanceBtn(app.tree).props.onClick(); await settle() // cancel
  assert.equal(enhanceBtn(app.tree).props['aria-label'], 'Enhance prompt')
  resolve({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"late"}') }); await settle()
  assert.equal(app.root.props.inputActions.last, undefined, 'aborted results are dropped')
  // abort after the response was received (before parsing)
  const e2 = env(); e2.fallbackEditor = editorEl('p'); const a2 = e2.mount('enhance-prompt', btnProps())
  e2.fetchHandler = () => { const p = Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"x"}') }); a2.root.props.__ctl?.abort(); return p }
  enhanceBtn(a2.tree).props.onClick(); await settle()
  // unmount is a session switch (DSH keys the slot by session and remounts): the
  // in-flight request stays alive for its origin session and is not aborted.
  const e3 = env(); e3.fallbackEditor = editorEl('p'); const a3 = e3.mount('enhance-prompt', btnProps())
  let sig; e3.fetchHandler = (u, o) => { sig = o.signal; return new Promise(() => {}) }
  enhanceBtn(a3.tree).props.onClick(); await settle(); a3.unmount(); assert.equal(sig.aborted, false)
  // clicking an empty / blocked button never calls the host
  const e4 = env(); const a4 = e4.mount('enhance-prompt', btnProps()); enhanceBtn(a4.tree).props.onClick(); assert.equal(e4.fetchCalls.filter((c) => c.method === 'POST').length, 0)
  const e5 = env(); e5.fallbackEditor = editorEl('   '); const a5 = e5.mount('enhance-prompt', btnProps()); enhanceBtn(a5.tree).props.onClick(); assert.equal(e5.fetchCalls.filter((c) => c.method === 'POST').length, 0)
  // loading button with no abort controller still clears the spinner (defensive path)
  const e6 = env(); e6.fallbackEditor = editorEl('p'); const a6 = e6.mount('enhance-prompt', btnProps())
  e6.fetchHandler = () => new Promise(() => {}); enhanceBtn(a6.tree).props.onClick(); await settle()
})

test('button: an enhance in flight is delivered to its origin session after switching away', async () => {
  const e = env()
  const stA = { draft: 'draft A', occurrences: [], phase: 'plain' }
  const stB = { draft: 'draft B', occurrences: [], phase: 'plain' }
  const actsA = { last: undefined, setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }
  const actsB = { last: undefined, setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }
  const propsA = () => btnProps({ sessionId: 'sA', useInput: inputHook(stA), inputActions: actsA })
  const propsB = btnProps({ sessionId: 'sB', useInput: inputHook(stB), inputActions: actsB })
  let resolvePost
  e.fetchHandler = (u, o) => (o && o.method === 'POST') ? new Promise((r) => { resolvePost = r }) : jsonRes({})
  const a = e.mount('enhance-prompt', propsA()); await settle()
  enhanceBtn(a.tree).props.onClick(); await settle()
  const post = e.fetchCalls.find((c) => c.method === 'POST')
  assert.equal(enhanceBtn(a.tree).props['aria-label'], 'Cancel enhancement')
  a.unmount()
  assert.equal(post.signal.aborted, false, 'a session switch (unmount) must not abort the request')
  const b = e.mount('enhance-prompt', propsB); await settle()
  resolvePost({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"enhanced A"}') }); await settle()
  assert.equal(actsA.last, undefined, 'the result is not applied to a session that is not mounted')
  assert.equal(actsB.last, undefined, 'nothing leaks into the active session B')
  b.unmount()
  const a2 = e.mount('enhance-prompt', propsA()); await settle()
  assert.equal(actsA.last, 'enhanced A', 'returning to A applies its queued enhanced prompt')
  assert.equal(actsB.last, undefined)
  assert.equal(enhanceBtn(a2.tree).props['aria-label'], 'Enhance prompt')
  a2.unmount()
})

test('button: returning to the origin session while the enhance is running reattaches it and its late result lands there', async () => {
  const e = env()
  const stA = { draft: 'draft A', occurrences: [], phase: 'plain' }
  const stB = { draft: 'draft B', occurrences: [], phase: 'plain' }
  const actsA = { last: undefined, setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }
  const actsB = { last: undefined, setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }
  const propsA = () => btnProps({ sessionId: 'sA', useInput: inputHook(stA), inputActions: actsA })
  const propsB = () => btnProps({ sessionId: 'sB', useInput: inputHook(stB), inputActions: actsB })
  let resolvePost
  e.fetchHandler = (u, o) => (o && o.method === 'POST') ? new Promise((r) => { resolvePost = r }) : jsonRes({})
  const a = e.mount('enhance-prompt', propsA()); await settle()
  enhanceBtn(a.tree).props.onClick(); await settle()
  a.unmount()
  const b = e.mount('enhance-prompt', propsB()); await settle(); b.unmount()
  const a2 = e.mount('enhance-prompt', propsA()); await settle()
  assert.equal(enhanceBtn(a2.tree).props['aria-label'], 'Cancel enhancement', 'a running enhance shows its loading state again')
  // Several more switches: the run stays bound to its own session only.
  a2.unmount(); const b2 = e.mount('enhance-prompt', propsB()); await settle(); b2.unmount()
  const a3 = e.mount('enhance-prompt', propsA()); await settle()
  assert.equal(enhanceBtn(a3.tree).props['aria-label'], 'Cancel enhancement')
  resolvePost({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"enhanced A"}') }); await settle()
  assert.equal(actsA.last, 'enhanced A')
  assert.equal(actsB.last, undefined)
  assert.equal(enhanceBtn(a3.tree).props['aria-label'], 'Enhance prompt')
  a3.unmount()
})

test('button: a queued result asks before replacing a draft edited after returning to its session', async () => {
  const run = async (confirmAnswer) => {
    const e = env({ confirmAnswer })
    const stA = { draft: 'draft A', occurrences: [], phase: 'plain' }
    const actsA = { last: undefined, setDraft(t) { this.last = t }, notify(k, m) { this.notified = [k, m] } }
    const propsA = btnProps({ sessionId: 'sA', useInput: inputHook(stA), inputActions: actsA })
    let resolvePost
    e.fetchHandler = (u, o) => (o && o.method === 'POST') ? new Promise((r) => { resolvePost = r }) : jsonRes({})
    const a = e.mount('enhance-prompt', propsA); await settle()
    enhanceBtn(a.tree).props.onClick(); await settle(); a.unmount()
    resolvePost({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"enhanced A"}') }); await settle()
    stA.draft = 'my edition'; e.confirms.length = 0
    const a2 = e.mount('enhance-prompt', propsA); await settle()
    assert.equal(e.confirms.length, 1)
    return { e, actsA, a2 }
  }
  const declined = await run(false)
  assert.equal(declined.actsA.last, undefined, 'declining the confirmation keeps the manual edition')
  // The queue entry is consumed once: a further return does not ask again.
  declined.a2.unmount()
  const again = declined.e.mount('enhance-prompt', btnProps({ sessionId: 'sA', useInput: inputHook({ draft: 'my edition', occurrences: [], phase: 'plain' }), inputActions: declined.actsA })); await settle()
  assert.equal(declined.e.confirms.length, 1)
  const accepted = await run(true)
  assert.equal(accepted.actsA.last, 'enhanced A', 'confirming replaces the edited draft')
})

test('button: hover styles, detail toggle and Task Plan toggle (persisted, reported, resilient)', async () => {
  const e = env(); e.fallbackEditor = editorEl('p'); const app = e.mount('enhance-prompt', btnProps())
  const main = enhanceBtn(app.tree); const ev = evt(); main.props.onMouseEnter(ev); main.props.onMouseLeave(ev)
  const idle = env(); const ia = idle.mount('enhance-prompt', btnProps()); const m2 = enhanceBtn(ia.tree); m2.props.onMouseEnter(evt())
  const detail = byLabel(app.tree, 'Toggle enhancement detail level')
  assert.match(detail.props.title, /Deep/); detail.props.onClick(); await settle()
  assert.match(byLabel(app.tree, 'Toggle enhancement detail level').props.title, /Quick/)
  byLabel(app.tree, 'Toggle enhancement detail level').props.onClick(); await settle()
  e.fetchHandler = () => jsonRes({ enhanced: 'x' })
  byLabel(app.tree, 'Toggle Task Plan').props.onClick(); await settle()
  assert.equal(e.ls.get('dsh-enhance-prompt-taskplan'), '0'); assert.match(byLabel(app.tree, 'Toggle Task Plan').props.title, /OFF/)
  assert.deepEqual(JSON.parse(e.fetchCalls.filter((c) => c.method === 'PATCH').at(-1).body), { sessionId: 's1', taskPlan: false })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(JSON.parse(e.fetchCalls.filter((c) => c.method === 'POST').at(-1).body).taskPlan, false)
  byLabel(app.tree, 'Toggle Task Plan').props.onClick(); await settle()
  const bad = env({ lsThrows: true, dispatchThrows: true }); const ba = bad.mount('enhance-prompt', btnProps())
  byLabel(ba.tree, 'Toggle Task Plan').props.onClick(); await settle()
})

// ------------------------------------------------------------------ DraftBridge (documented useInput hook)
const inputHook = (state) => (sel) => sel(state)

test('bridge: semantic draft drives the button; phase blocks it; chips ask for confirmation', async () => {
  const e = env({ confirmAnswer: true }); const st = { draft: 'draft with chips', occurrences: [1, 2], phase: 'plain' }
  const props = btnProps({ useInput: inputHook(st) }); const app = e.mount('enhance-prompt', props)
  assert.equal(enhanceBtn(app.tree).props.disabled, false)
  e.fetchHandler = () => jsonRes({ enhanced: 'new text' })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.match(e.confirms[0], /2 refer/); assert.equal(props.inputActions.last, 'new text')
  // phase changes: disabled, nothing sent
  st.phase = 'sending'; app.rerender(); assert.equal(enhanceBtn(app.tree).props.disabled, true)
  // chips declined
  const e2 = env({ confirmAnswer: false }); const st2 = { draft: 'x', occurrences: [1], phase: 'plain' }; const a2 = e2.mount('enhance-prompt', btnProps({ useInput: inputHook(st2) }))
  enhanceBtn(a2.tree).props.onClick(); await settle(); assert.equal(e2.fetchCalls.filter((c) => c.method === 'POST').length, 0)
  // confirm throwing proceeds
  const e3 = env({ confirmThrows: true }); const a3 = e3.mount('enhance-prompt', btnProps({ useInput: inputHook({ draft: 'x', occurrences: [1], phase: 'plain' }) })); e3.fetchHandler = () => jsonRes({ enhanced: 'y' })
  enhanceBtn(a3.tree).props.onClick(); await settle(); assert.equal(e3.fetchCalls.filter((c) => c.method === 'POST').length, 1)
  // missing occurrences / phase / non-string draft fall back to defaults
  const e4 = env(); const a4 = e4.mount('enhance-prompt', btnProps({ useInput: inputHook({ draft: 5 }) })); assert.equal(enhanceBtn(a4.tree).props.disabled, true)
  const same = { draft: 'same', occurrences: [], phase: 'plain' }; const a5 = e4.mount('enhance-prompt', btnProps({ useInput: inputHook(same) })); a5.rerender(); a5.rerender()
  const bridgeInst = [...a5.root.insts.values()].find((i) => i.type.name === 'DraftBridge')
  bridgeInst.props.onInput('same', 0, 'plain'); bridgeInst.props.onInput('same', 0, 'plain'); bridgeInst.props.onInput('other', 0, 'plain')
})

test('bridge: edits made while waiting (replace confirmation), blocked phase, and a failing hook falls back to the DOM', async () => {
  const run = async (mutate, answer) => {
    const e = env({ confirmAnswer: answer }); const st = { draft: 'original', occurrences: [], phase: 'plain' }
    const props = btnProps({ useInput: inputHook(st) }); const app = e.mount('enhance-prompt', props)
    let resolve; e.fetchHandler = () => new Promise((r) => { resolve = r })
    enhanceBtn(app.tree).props.onClick(); await settle()
    mutate(st); app.rerender()
    resolve({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"result","usage":{"inputTokens":1}}') }); await settle()
    return { props, app, e }
  }
  let r = await run((s) => { s.draft = 'edited meanwhile' }, true); assert.equal(r.props.inputActions.last, 'result')
  r = await run((s) => { s.draft = 'edited meanwhile' }, false); assert.equal(r.props.inputActions.last, undefined)
  r = await run((s) => { s.phase = 'sending' }, true); assert.match(textOf(r.app.tree), /sent or blocked/); assert.equal(r.props.inputActions.last, undefined)
  r = await run(() => {}, true); assert.equal(r.props.inputActions.last, 'result')
  const e = env({ confirmThrows: true }); const st = { draft: 'a', occurrences: [], phase: 'plain' }; const props = btnProps({ useInput: inputHook(st) }); const app = e.mount('enhance-prompt', props)
  let resolve; e.fetchHandler = () => new Promise((rs) => { resolve = rs }); enhanceBtn(app.tree).props.onClick(); await settle(); st.draft = 'b'; app.rerender()
  resolve({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"R"}') }); await settle(); assert.equal(props.inputActions.last, 'R')
  // hook that throws: error boundary flips to the DOM fallback
  const f = env(); f.fallbackEditor = editorEl('dom draft'); const fprops = btnProps({ useInput: () => { throw new Error('hook unavailable') } }); const fa = f.mount('enhance-prompt', fprops)
  assert.equal(enhanceBtn(fa.tree).props.disabled, false)
  f.fetchHandler = () => jsonRes({ enhanced: 'from dom' }); enhanceBtn(fa.tree).props.onClick(); await settle(); assert.equal(fprops.inputActions.last, 'from dom')
  // the boundary without onFail handler
  const e5 = env(); const a5 = e5.mount('enhance-prompt', btnProps({ useInput: inputHook({ draft: 'd', occurrences: [], phase: 'plain' }) })); a5.rerender()
})


test('button: one-shot Ctrl+Z undo restores the pre-enhance draft (bridged only, snapshot replaced, cleaned on unmount)', async () => {
  const key = (e, o = {}) => e.docDispatch({ type: 'keydown', key: 'z', ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {}, ...o })
  // bridged: no snapshot yet -> Ctrl+Z does nothing
  const e = env(); const st = { draft: 'original', occurrences: [], phase: 'plain' }
  const props = btnProps({ useInput: inputHook(st) }); const app = e.mount('enhance-prompt', props); await settle()
  key(e, { ctrlKey: true })
  assert.equal(props.inputActions.last, undefined, 'no snapshot: setDraft is never called')
  // enhance -> Ctrl+Z restores; the second press is a no-op (one-shot)
  e.fetchHandler = () => jsonRes({ enhanced: 'enhanced' })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(props.inputActions.last, 'enhanced')
  key(e, { ctrlKey: true })
  assert.equal(props.inputActions.last, 'original')
  props.inputActions.last = undefined
  key(e, { ctrlKey: true })
  assert.equal(props.inputActions.last, undefined, 'one-shot: the second Ctrl+Z does nothing')
  // uppercase Z and Cmd+Z also undo
  const reenhance = async () => { e.fetchHandler = () => jsonRes({ enhanced: 'e' + Math.random() }); enhanceBtn(app.tree).props.onClick(); await settle() }
  await reenhance(); key(e, { ctrlKey: true, key: 'Z' }); assert.notEqual(props.inputActions.last, undefined, 'uppercase Z undoes')
  await reenhance(); key(e, { metaKey: true }); assert.notEqual(props.inputActions.last, undefined, 'Cmd+Z undoes')
  // plain z, shift+ctrl+z and other keys are ignored
  await reenhance(); const before = props.inputActions.last
  key(e); key(e, { shiftKey: true, ctrlKey: true }); key(e, { ctrlKey: true, key: 'a' })
  assert.equal(props.inputActions.last, before, 'non-undo keys are ignored')
  // a new enhance replaces the snapshot
  st.draft = 'orig2'; app.rerender(); await reenhance()
  key(e, { ctrlKey: true })
  assert.equal(props.inputActions.last, 'orig2', 'undo restores the latest snapshot')
  // unmount removes the document listener
  props.inputActions.last = undefined; app.unmount(); key(e, { ctrlKey: true })
  assert.equal(props.inputActions.last, undefined, 'listener removed on unmount')
  // DOM fallback (no useInput): the listener is never registered — Ctrl+Z does not rewrite
  const f = env(); f.fallbackEditor = editorEl('dom draft'); const fp = btnProps(); const fa = f.mount('enhance-prompt', fp); await settle()
  f.fetchHandler = () => jsonRes({ enhanced: 'from dom' })
  enhanceBtn(fa.tree).props.onClick(); await settle()
  assert.equal(fp.inputActions.last, 'from dom')
  key(f, { ctrlKey: true })
  assert.equal(fp.inputActions.last, 'from dom', 'no undo in DOM mode')
})

test('button: served ui strings via GET ?ui=1 localize the tooltip; failures keep the embedded strings', async () => {
  const uiGet = (e) => e.fetchCalls.filter((c) => !c.method)
  const embedded = /Enhance prompt \(Deep: full context grounding\)/
  const mountUi = async (ui, lang, handler) => {
    const e = env({ lang }); e.fallbackEditor = editorEl('p')
    e.fetchHandler = handler || ((u, o) => (o?.method ? jsonRes({}) : jsonRes(ui)))
    const app = e.mount('enhance-prompt', btnProps()); await settle()
    return { e, app }
  }
  // served pt wins over the embedded base
  let r = await mountUi({ ui: { pt: { 'spark.tooltip': 'Aprimorar prompt (Deep: contexto completo)' }, en: { 'spark.tooltip': 'x' } } }, 'pt-BR')
  assert.equal(uiGet(r.e).length, 1); assert.match(uiGet(r.e)[0].url, /\/plugin\/enhance-prompt\?session=s1&ui=1$/)
  assert.match(enhanceBtn(r.app.tree).props.title, /^Aprimorar prompt \(Deep: contexto completo\) — uses one extra model call$/)
  // en served for en-US, unsupported locales and a missing navigator.language
  for (const lang of ['en-US', 'xx-YY', '']) {
    r = await mountUi({ ui: { en: { 'spark.tooltip': 'Enhance prompt (Deep: full context grounding)' } } }, lang)
    assert.match(enhanceBtn(r.app.tree).props.title, embedded, String(lang))
  }
  // failures keep the embedded strings: rejected fetch, malformed body, null body, ui absent, key not a string
  r = await mountUi(undefined, 'en-US', () => new Error('offline')); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  r = await mountUi(undefined, 'en-US', () => ({ status: 200, body: 'not json' })); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  r = await mountUi(undefined, 'en-US', () => ({ status: 403, body: 'null' })); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  r = await mountUi({}, 'en-US'); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  r = await mountUi({ ui: { en: {} } }, 'en-US'); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  r = await mountUi({ ui: { en: { 'spark.tooltip': 7 } } }, 'en-US'); assert.match(enhanceBtn(r.app.tree).props.title, embedded)
  // no session id: the ui GET still fires, with an empty session
  const ns = env(); ns.fallbackEditor = editorEl('p'); ns.mount('enhance-prompt', {}); await settle()
  assert.equal(uiGet(ns).length, 1); assert.match(uiGet(ns)[0].url, /\/plugin\/enhance-prompt\?session=&ui=1$/)
  // late response after unmount is dropped (stopped guard)
  const late = env(); late.fallbackEditor = editorEl('p')
  let resolve; late.fetchHandler = (u, o) => (o?.method ? jsonRes({}) : new Promise((rs) => { resolve = rs }))
  const la = late.mount('enhance-prompt', btnProps()); await settle(); la.unmount()
  resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ui: { pt: { 'spark.tooltip': 'tarde' } } })) }); await settle()
  assert.match(enhanceBtn(la.tree).props.title, embedded)
  // the served base composes with the usage suffix and keeps the loading title
  const u = env({ lang: 'pt-BR' }); u.fallbackEditor = editorEl('p')
  u.fetchHandler = (uu, o) => (o?.method ? jsonRes({ enhanced: 'x', usage: { inputTokens: 12000, outputTokens: 3 } }) : jsonRes({ ui: { pt: { 'spark.tooltip': 'Dica' } } }))
  const ua = u.mount('enhance-prompt', btnProps()); await settle()
  u.fetchHandler = (uu, o) => (o?.method ? jsonRes({ enhanced: 'x', usage: { inputTokens: 12000, outputTokens: 3 } }) : jsonRes({}))
  enhanceBtn(ua.tree).props.onClick(); await settle()
  assert.match(enhanceBtn(ua.tree).props.title, /^Dica — last call: in 12k \/ out 3 tokens — uses one extra model call$/)
})

test('panel: served ui strings rename the title; invalid ui or a missing locale keeps Task Plan', async () => {
  const panelUi = async (ui, lang) => {
    const e = env({ lang }); e.fetchHandler = (u, o) => (o?.method ? jsonRes({}) : jsonRes(ui === undefined ? planState() : { ...planState(), ui }))
    const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
    return { e, app }
  }
  let r = await panelUi({ pt: { 'panel.title': 'Plano de Tarefas' } }, 'pt-BR')
  assert.match(textOf(r.app.tree), /Plano de Tarefas/)
  assert.equal(r.e.fetchCalls.filter((c) => !c.method).length, 1, 'the panel does not fetch ui on its own')
  r = await panelUi({ pt: { 'panel.title': 42 } }, 'pt-BR'); assert.match(textOf(r.app.tree), /Task Plan/)
  r = await panelUi({ pt: { 'panel.title': 'Plano de Tarefas' } }, 'en-US'); assert.match(textOf(r.app.tree), /Task Plan/)
  r = await panelUi('garbage', 'pt-BR'); assert.match(textOf(r.app.tree), /Task Plan/)
  r = await panelUi(undefined, 'pt-BR'); assert.match(textOf(r.app.tree), /Task Plan/)
})

test('[S-04b] detail mode always starts on Deep and is never persisted (fresh mounts stay Deep)', async () => {
  const e = env(); e.fallbackEditor = editorEl('p')
  const app = e.mount('enhance-prompt', btnProps())
  const toggle = () => byLabel(app.tree, 'Toggle enhancement detail level')
  assert.match(toggle().props.title, /Deep/)
  toggle().props.onClick(); await settle()
  assert.match(toggle().props.title, /Quick/)
  // nothing was written to localStorage: the detail level is not persisted
  assert.equal([...e.ls.keys()].filter((k) => /detail/i.test(k)).length, 0)
  // a fresh mount (new session/page) starts on Deep again
  const f = env(); f.fallbackEditor = editorEl('p')
  const fa = f.mount('enhance-prompt', btnProps())
  assert.match(byLabel(fa.tree, 'Toggle enhancement detail level').props.title, /Deep/)
})

test('button: a late finally from an aborted request never clears the new request abort handle', async () => {
  const e = env(); e.fallbackEditor = editorEl('prompt'); const app = e.mount('enhance-prompt', btnProps())
  const pending = []
  e.fetchHandler = (u, o) => new Promise((resolve) => { pending.push({ resolve, signal: o && o.signal }) })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(pending.length, 1)
  enhanceBtn(app.tree).props.onClick(); await settle() // cancel A
  assert.equal(pending[0].signal.aborted, true)
  enhanceBtn(app.tree).props.onClick(); await settle() // start B
  assert.equal(pending.length, 2)
  assert.equal(pending[1].signal.aborted, false)
  // A settles only now: its finally must not erase B's controller
  pending[0].resolve({ ok: true, status: 200, text: () => Promise.resolve('{"enhanced":"late"}') }); await settle()
  enhanceBtn(app.tree).props.onClick(); await settle() // cancel B
  assert.equal(pending[1].signal.aborted, true, 'the second request can still be cancelled')
  assert.equal(enhanceBtn(app.tree).props['aria-label'], 'Enhance prompt')
})

test('button: Ctrl+Z only restores the composer draft when focus is in the composer (or not an editable field)', async () => {
  const e = env(); const st = { draft: 'original', occurrences: [], phase: 'plain' }
  const props = btnProps({ useInput: inputHook(st) }); const app = e.mount('enhance-prompt', props); await settle()
  e.fetchHandler = () => jsonRes({ enhanced: 'enhanced' })
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(props.inputActions.last, 'enhanced')
  const key = (target) => e.docDispatch({ type: 'keydown', key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, target, preventDefault() {} })
  const other = { closest: (sel) => (sel === 'input, textarea, [contenteditable="true"], [role="textbox"]' ? other : null) }
  key(other)
  assert.equal(props.inputActions.last, 'enhanced', 'another editable field keeps its own undo')
  key({ closest: () => null })
  assert.equal(props.inputActions.last, 'original', 'focus on a non-editable control (e.g. the sparkle button) still restores the draft')
  enhanceBtn(app.tree).props.onClick(); await settle()
  assert.equal(props.inputActions.last, 'enhanced')
  let prevented = false
  const editor = { closest: (sel) => (sel === 'input, textarea, [contenteditable="true"], [role="textbox"]' ? editor : (sel === '[data-lexical-editor="true"], [class*="composer"]' ? {} : null)) }
  e.docDispatch({ type: 'keydown', key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, target: editor, preventDefault() { prevented = true } })
  assert.equal(props.inputActions.last, 'original')
  assert.equal(prevented, true, 'the handled undo consumes the browser event')
  key(editor)
  assert.equal(props.inputActions.last, 'original', 'one-shot: the second press is a no-op')
})

test('panel: clear waits for the DELETE response, keeps the panel on failure and shows a localized error', async () => {
  const state = planState({ rows: [row({ content: 'Keep me' })], ui: { en: { 'panel.clearFailed': 'Could not clear the task list' }, pt: { 'panel.clearFailed': 'Não foi possível limpar a lista de tarefas' } } })
  const e = env(); let del = { status: 500, body: { error: 'denied' } }
  e.fetchHandler = (u, o) => {
    if (o?.method === 'DELETE') return del
    if (o?.method) return jsonRes({})
    return jsonRes(state)
  }
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  byLabel(app.tree, 'clear').props.onClick(evt()); await settle()
  assert.ok(app.tree, 'a failed clear keeps the panel')
  assert.match(textOf(app.tree), /Could not clear the task list/)
  assert.match(textOf(app.tree), /HTTP 500/)
  assert.match(textOf(app.tree), /Keep me/)
  assert.ok(e.consoleWarns.some((w) => /clear failed/.test(w)))
  // a rejected fetch surfaces its reason; a plain-string rejection is handled too
  del = Promise.reject('plain clear failure'); byLabel(app.tree, 'clear').props.onClick(evt()); await settle()
  assert.match(textOf(app.tree), /plain clear failure/)
  // an unlocalized failure uses the embedded English fallback
  const plain = await panelWith(planState({ rows: [row()] }))
  plain.e.fetchHandler = (u, o) => (o?.method === 'DELETE' ? { status: 500, body: 'x' } : jsonRes(planState({ rows: [row()] })))
  byLabel(plain.app.tree, 'clear').props.onClick(evt()); await settle()
  assert.match(textOf(plain.app.tree), /Could not clear the task list/)
  // success hides only after the response resolves; a second click while pending is a no-op
  let resolveDel
  const d = env()
  d.fetchHandler = (u, o) => {
    if (o?.method === 'DELETE') return new Promise((resolve) => { resolveDel = resolve })
    if (o?.method) return jsonRes({})
    return jsonRes(planState({ rows: [row({ content: 'Pending clear' })] }))
  }
  const da = d.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  byLabel(da.tree, 'clear').props.onClick(evt()); await settle()
  assert.ok(da.tree, 'the panel is still visible while the DELETE is pending')
  const deletes = () => d.fetchCalls.filter((c) => c.method === 'DELETE').length
  assert.equal(deletes(), 1)
  byLabel(da.tree, 'clear').props.onClick(evt()); await settle()
  assert.equal(deletes(), 1, 'a second click while pending is a no-op')
  resolveDel({ ok: true, status: 200, text: () => Promise.resolve('{}') }); await settle()
  assert.equal(da.tree, null, 'the panel hides after a successful DELETE')
})

test('panel: switching the session drops the previous snapshot before the next poll', async () => {
  const e = env()
  e.fetchHandler = (u) => (u.includes('session=s2')
    ? jsonRes(planState({ planId: null, rows: [], todos: null, tasks: [] }))
    : jsonRes(planState({ rows: [row({ content: 'from s1' })] })))
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.match(textOf(app.tree), /from s1/)
  app.rerender({ sessionId: 's2' })
  assert.equal(app.tree, null, 'the previous session rows are not rendered for the new session')
  await settle()
  assert.equal(app.tree, null)
  assert.ok(e.fetchCalls.some((c) => c.url.includes('session=s2')))
})

test('locales: en.json and pt.json expose the same ui keys, including the clear failure message', () => {
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  const pt = JSON.parse(fs.readFileSync(new URL('../locale/pt.json', import.meta.url), 'utf8'))
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.deepEqual(Object.keys(en.ui).sort(), Object.keys(pt.ui).sort())
  assert.equal(typeof en.ui['panel.clearFailed'], 'string')
  assert.equal(typeof pt.ui['panel.clearFailed'], 'string')
  for (const key of Object.keys(en.ui)) {
    assert.equal(typeof pt.ui[key], 'string', 'pt string: ' + key)
    assert.ok(source.includes("'" + key + "'") || (key.startsWith('layout.') && source.includes("'layout.' + layout")), 'ui key is unused: ' + key)
  }
})

test('B4: served Portuguese dictionaries localize the composer card and the Task Plan panel', async () => {
  const pt = JSON.parse(fs.readFileSync(new URL('../locale/pt.json', import.meta.url), 'utf8')).ui
  // Button: full pt dictionary replaces tooltips/aria labels, the chips confirm and the action.
  const b = env({ lang: 'pt-BR' }); b.fallbackEditor = editorEl('meu prompt')
  b.fetchHandler = (u, o) => (o && o.method ? jsonRes({ enhanced: 'novo' }) : jsonRes({ ui: { pt } }))
  const st = { draft: 'meu prompt', occurrences: [1, 2], phase: 'plain' }
  const bp = btnProps({ useInput: inputHook(st) })
  const ba = b.mount('enhance-prompt', bp); await settle()
  const ptButton = findAll(ba.tree, (n) => n.tag === 'button' && n.props['aria-label'] === 'Aprimorar prompt')[0]
  assert.ok(ptButton, 'the button label is localized')
  assert.match(ptButton.props.title, /^Aprimorar prompt \(Deep: contexto completo\) — usa uma chamada extra do modelo$/)
  assert.ok(findAll(ba.tree, (n) => n.props['aria-label'] === 'Alternar nível de detalhe do aprimoramento').length === 1)
  ptButton.props.onClick(); await settle()
  assert.match(b.confirms[0], /2 referência\(s\)/)
  assert.equal(bp.inputActions.last, 'novo')
  // Panel: pt title/labels/confirm come from the dictionary served on the poll.
  const p = env({ lang: 'pt-BR' })
  p.fetchHandler = (u, o) => (o && o.method ? jsonRes({}) : jsonRes(planState({ ui: { en: pt, pt }, rows: [row({ content: 'Fazer algo' })] })))
  const pa = p.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.match(textOf(pa.tree), /Plano de Tarefas/)
  assert.equal(byLabel(pa.tree, 'toggle').props.title, 'Recolher lista de tarefas')
  byLabel(pa.tree, 'clear').props.onClick(evt()); await settle()
  assert.match(p.confirms[0], /Apagar TODAS as tasks/)
})

test('panel: polling is gated by Task Plan ON, panel:off and document visibility', async () => {
  const e = env()
  e.fetchHandler = (u, o) => (o && o.method ? jsonRes({}) : jsonRes(planState()))
  e.doc.hidden = true
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.equal(e.fetchCalls.filter((c) => !c.method).length, 0, 'a hidden document does not poll')
  e.doc.hidden = false
  e.doc.dispatchEvent({ type: 'visibilitychange' })
  await settle()
  assert.ok(e.fetchCalls.filter((c) => !c.method).length > 0, 'becoming visible starts polling')
  const before = e.fetchCalls.filter((c) => !c.method).length
  e.doc.hidden = true
  e.doc.dispatchEvent({ type: 'visibilitychange' })
  e.advance(3000); await settle()
  assert.equal(e.fetchCalls.filter((c) => !c.method).length, before, 'hidden again pauses the interval')
  e.doc.hidden = false
  e.doc.dispatchEvent({ type: 'visibilitychange' }); await settle()
  assert.equal(e.fetchCalls.filter((c) => !c.method).length, before + 1, 'visible resumes with an immediate poll')
  e.ls.set('dsh-enhance-prompt-taskplan', '0'); e.emitWindow('dsh-enhance-prompt-taskplan-change'); await settle()
  const n = e.fetchCalls.filter((c) => !c.method).length
  e.advance(5000); await settle()
  assert.equal(e.fetchCalls.filter((c) => !c.method).length, n, 'Task Plan OFF stops polling')
  e.ls.set('dsh-enhance-prompt-taskplan', '1'); e.emitWindow('dsh-enhance-prompt-taskplan-change'); await settle()
  assert.ok(e.fetchCalls.filter((c) => !c.method).length > n, 'Task Plan ON resumes polling')
  app.unmount()
})

test('panel: a host panel:off stops polling after the option is observed', async () => {
  const e = env()
  e.fetchHandler = (u, o) => (o && o.method ? jsonRes({}) : jsonRes(planState({ panel: 'off' })))
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.ok(e.fetchCalls.some((c) => !c.method), 'the first GET discovers the option')
  const n = e.fetchCalls.filter((c) => !c.method).length
  e.advance(5000); await settle()
  assert.equal(e.fetchCalls.filter((c) => !c.method).length, n, 'no polling after panel:off is learned')
  app.unmount()
})

test('panel: every actionable label exposes a hover title and the stats legend is localized (aria-labels unchanged)', async () => {
  const rows = [row({ id: 'T1', content: 'Build', status: 'completed', weight: 1, estimate: 5 }), row({ id: 'T2', content: 'Test', status: 'pending', weight: 1, estimate: 10 })]
  const { app } = await panelWith(planState({ rows }))
  const labelled = findAll(app.tree, (n) => typeof n.props['aria-label'] === 'string')
  const labels = labelled.map((n) => n.props['aria-label']).sort()
  assert.deepEqual(labels, ['clear', 'close', 'export-json', 'export-md', 'layout', 'toggle'], 'internal aria-label ids stay unchanged')
  for (const n of labelled) {
    assert.equal(typeof n.props.title, 'string', 'title for ' + n.props['aria-label'])
    assert.ok(n.props.title.trim().length > 0, 'non-empty title for ' + n.props['aria-label'])
  }
  assert.match(byLabel(app.tree, 'clear').props.title, /Clear all tasks/)
  assert.match(byLabel(app.tree, 'export-md').props.title, /Markdown/)
  assert.match(byLabel(app.tree, 'toggle').props.title, /Collapse task list/)
  // Stats label (screenshot: "2/8+1 · 21% · ~380m") and the progress bar carry the legend tooltip.
  const stats = findAll(app.tree, (n) => n.tag === 'span' && /^\d+\/\d+.*·/.test(textOf(n)))
  assert.equal(stats.length, 1)
  assert.match(stats[0].props.title, /Legend: completed\/planned \(\+ in progress\) · weighted progress · time estimate \(minutes\)/)
  const bar = findAll(app.tree, (n) => n.tag === 'div' && typeof n.props.title === 'string' && /Legend:/.test(n.props.title))
  assert.ok(bar.length >= 1, 'the progress bar has the same legend title')
  const header = findAll(app.tree, (n) => n.props.style && n.props.style.cursor === 'pointer' && n.props.onClick)[0]
  assert.match(header.props.title, /Collapse task list/)
  assert.equal(findAll(app.tree, (n) => n.props.title === 'LIVE' || /actual todo_write calls/.test(String(n.props.title))).length, 1, 'LIVE badge has a title')
  // Collapsed: toggle and header titles flip, aria-label stays 'toggle'
  byLabel(app.tree, 'toggle').props.onClick(evt()); await settle()
  assert.equal(byLabel(app.tree, 'toggle').props['aria-label'], 'toggle')
  assert.match(byLabel(app.tree, 'toggle').props.title, /Expand task list/)
})

test('panel: hover titles follow the served Portuguese dictionary', async () => {
  const pt = JSON.parse(fs.readFileSync(new URL('../locale/pt.json', import.meta.url), 'utf8')).ui
  const { app } = await panelWith(planState({ ui: { en: pt, pt } }))
  assert.equal(byLabel(app.tree, 'clear').props.title, 'Apagar todas as tasks e parar o agente (pede confirmação)')
  assert.equal(byLabel(app.tree, 'export-md').props.title, 'Exportar log de tarefas como Markdown')
  const stats = findAll(app.tree, (n) => n.tag === 'span' && /^\d+\/\d+.*·/.test(textOf(n)))
  assert.match(stats[0].props.title, /^Legenda: concluídas\/planejadas/)
})

test('panel: a stale Task Plan shows a localized caveat chip, and it disappears when stale clears', async () => {
  const fresh = await panelWith(planState({ stale: false }))
  assert.doesNotMatch(textOf(fresh.app.tree), /list may be out of date/)

  const e = env()
  let stale = true
  e.fetchHandler = () => jsonRes(planState({ stale, stamp: stale ? 'st1' : 'st2' }))
  const app = e.mount('enhance-prompt-task-panel', { sessionId: 's1' }); await settle()
  assert.match(textOf(app.tree), /list may be out of date/)
  const chip = findAll(app.tree, (n) => n.tag === 'span' && typeof n.props.title === 'string' && /The last turn ended/.test(n.props.title))[0]
  assert.ok(chip, 'the chip carries the stale explanation as its tooltip')
  assert.match(chip.props.title, /ask the agent to reconcile it with todo_write/)

  stale = false
  e.advance(1500); await settle()
  assert.doesNotMatch(textOf(app.tree), /list may be out of date/, 'stale=false hides the chip')

  const pt = JSON.parse(fs.readFileSync(new URL('../locale/pt.json', import.meta.url), 'utf8')).ui
  const p = await panelWith(planState({ stale: true, ui: { en: pt, pt } }), { lang: 'pt-BR' })
  assert.match(textOf(p.app.tree), /lista pode estar desatualizada/)
})

test('panel: LIVE pulses only while the session is running; an idle session shows a static IDLE badge', async () => {
  const running = await panelWith(planState({ running: true }))
  assert.match(textOf(running.app.tree), /LIVE/)
  assert.equal(findAll(running.app.tree, (n) => String(n.props.style?.animation || '').includes('enhance-pulse')).length, 1)

  const idle = await panelWith(planState({ running: false }))
  assert.match(textOf(idle.app.tree), /IDLE/)
  assert.doesNotMatch(textOf(idle.app.tree), /LIVE/)
  assert.equal(findAll(idle.app.tree, (n) => String(n.props.style?.animation || '').includes('enhance-pulse')).length, 0, 'no pulse while idle')
  const badge = findAll(idle.app.tree, (n) => n.props.title && /Session idle/.test(n.props.title))[0]
  assert.ok(badge)
  assert.match(badge.props.title, /not being updated right now/)

  const pt = JSON.parse(fs.readFileSync(new URL('../locale/pt.json', import.meta.url), 'utf8')).ui
  const localized = await panelWith(planState({ running: false, ui: { en: pt, pt } }), { lang: 'pt-BR' })
  assert.match(textOf(localized.app.tree), /INATIVA/)
})

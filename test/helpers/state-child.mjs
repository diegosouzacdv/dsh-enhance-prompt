// Second-OS-process helper for the multiprocess tests: loads the plugin on an
// existing profile (as its own process and its own in-memory state), folds one
// committed todo/write for the given session and disposes (flush to disk).
// Run: node --import ./test/shims/register.mjs test/helpers/state-child.mjs <profileDir> <sessionId> <content>
import fs from 'node:fs'

const [profileDir, sid, content] = process.argv.slice(2)
if (!profileDir || !sid || !content) {
  console.error('usage: state-child.mjs <profileDir> <sessionId> <content>')
  process.exit(2)
}
process.env.DSH_PROFILE_DIR = profileDir

const { apply } = await import('../../index.js')
const listeners = {}
const agentsById = new Map()
const agent = {
  id: sid,
  session: { id: sid, header: { cwd: '/proj' } },
  model: { current: () => ({ provider: 'p', model: 'm' }) },
  cancel() {},
}
agentsById.set(sid, agent)
const ctx = {
  llm: { stream: () => (async function* () { yield { type: 'finish' } })() },
  agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
  commands: { register: () => () => {} },
  webServer: { register: () => () => {} },
  workingDirectory: { get: () => '/proj' },
  subagents: { interrupt() {}, namesOf: () => ({ self: 'child' }) },
  systemPrompt: { context: () => () => {} },
  on(name, fn) { (listeners[name] ||= []).push(fn); return () => {} },
  inject() { return () => {} },
}
const dispose = apply(ctx, {})
for (const fn of listeners['session/event'] || []) fn({ id: sid }, { type: 'todo/write', data: { todos: [{ content, status: 'in_progress' }] } })
dispose()
// The test reads this line to tell a real child write from a silent no-op.
const saved = JSON.parse(fs.readFileSync(profileDir + '/enhance-prompt-state.json', 'utf8'))
const entry = saved.todoState.find(([id]) => id === sid)
console.log(JSON.stringify({ childPid: process.pid, session: sid, rows: entry ? entry[1].todos.map((t) => t.content) : [] }))

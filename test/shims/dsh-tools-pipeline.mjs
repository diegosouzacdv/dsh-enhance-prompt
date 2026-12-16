// Test shim for the DSH peer `@deepseek-ai/dsh-tools/pipeline`: `AgentToolRegistry`
// ported from dsh-tools/src/agent-tools.ts (tools an Agent sees only after `set()`).

class ToolEntries {
  constructor() {
    this.own = new Map()
    this.sources = []
  }

  register(tool) {
    this.own.set(tool.name, tool)
    return () => {
      if (this.own.get(tool.name) === tool) this.own.delete(tool.name)
    }
  }

  include(registry) {
    this.sources.push(registry)
    return () => {
      const index = this.sources.indexOf(registry)
      if (index >= 0) this.sources.splice(index, 1)
    }
  }

  get(name, scope) {
    const own = this.own.get(name)
    if (own) return own
    for (const source of this.sources) {
      const definition = source.get(name, scope)
      if (definition) return definition
    }
    return undefined
  }

  getAll(scope) {
    const out = []
    const seen = new Set()
    for (const tool of this.own.values()) {
      seen.add(tool.name)
      out.push(tool)
    }
    for (const source of this.sources) {
      for (const tool of source.getAll(scope)) {
        if (seen.has(tool.name)) continue
        seen.add(tool.name)
        out.push(tool)
      }
    }
    return out
  }
}

/** Registry whose entries are its registrations plus the entries of the registries it includes. */
export class NativeToolRegistry {
  constructor() {
    this.entries = new ToolEntries()
  }

  register(tool) {
    return this.entries.register(tool)
  }

  include(registry) {
    return this.entries.include(registry)
  }

  get(name, scope) {
    return this.entries.get(name, scope)
  }

  getAll(scope) {
    return this.entries.getAll(scope)
  }
}

/**
 * Tools each Agent sees only after `set(agent, names)`: before that, `get`
 * answers undefined for that Agent while the unscoped view lists everything.
 */
export class AgentToolRegistry extends NativeToolRegistry {
  constructor() {
    super()
    this.added = new WeakMap()
  }

  get(name, scope) {
    if (scope !== undefined && this.added.get(scope)?.has(name) !== true) return undefined
    return super.get(name, scope)
  }

  getAll(scope) {
    const all = super.getAll(scope)
    if (scope === undefined) return all
    const names = this.added.get(scope)
    return names === undefined ? [] : all.filter((tool) => names.has(tool.name))
  }

  set(agent, names) {
    const registered = new Set(super.getAll(agent).map((tool) => tool.name))
    const unknown = names.filter((name) => !registered.has(name))
    if (unknown.length > 0) {
      throw new Error(`cannot add unregistered tool${unknown.length > 1 ? 's' : ''} ${unknown.map((name) => `"${name}"`).join(', ')} to an Agent`)
    }
    this.added.set(agent, new Set(names))
  }
}

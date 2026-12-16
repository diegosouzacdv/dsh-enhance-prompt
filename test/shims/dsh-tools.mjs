// Test shim for the DSH peer `@deepseek-ai/dsh-tools` (the repo has no node_modules).
// Mirrors the public surface the plugin uses — `defineTool` with its argument
// validation and soft `presentCall`, plus the two error classes — on top of the
// JSON-schema subset the shim tool declares. Wired in by `test/shims/register.mjs`.

/** Invalid model arguments: the registry turns it into a tool error the model can fix. */
export class ToolArgsError extends Error {
  constructor(violations) {
    super('invalid tool arguments: ' + violations.join('; '))
    this.name = 'ToolArgsError'
    this.violations = violations
  }
}

/** The tool has nowhere to write: the caller owns no agent session. */
export class ToolContextUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolContextUnavailableError'
  }
}

function typeOf(value) {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

/** Validate `value` against the ParameterSchemaSpec subset; appends one message per violation. */
function validate(schema, value, at, out) {
  if (schema.enum) {
    if (!schema.enum.includes(value)) out.push(at + ' must be one of ' + schema.enum.join('|'))
    return
  }
  switch (schema.type) {
    case 'array': {
      if (!Array.isArray(value)) { out.push(at + ' must be an array'); return }
      value.forEach((item, index) => validate(schema.items, item, at + '[' + index + ']', out))
      return
    }
    case 'object': {
      if (typeOf(value) !== 'object') { out.push(at + ' must be an object'); return }
      const properties = schema.properties || {}
      for (const [key, property] of Object.entries(properties)) {
        if (!(key in value)) {
          if (property.required) out.push(at + '.' + key + ' is required')
          continue
        }
        validate(property, value[key], at + '.' + key, out)
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!(key in properties)) out.push(at + '.' + key + ' is not allowed')
        }
      }
      return
    }
    case 'string':
      if (typeof value !== 'string') out.push(at + ' must be a string')
      return
    case 'integer':
      if (!Number.isInteger(value)) out.push(at + ' must be an integer')
      return
    case 'number':
      if (typeof value !== 'number') out.push(at + ' must be a number')
      return
    case 'boolean':
      if (typeof value !== 'boolean') out.push(at + ' must be a boolean')
      return
    default:
  }
}

/** Define a first-party tool: a registry-ready definition that validates its arguments before `execute`. */
export function defineTool(options) {
  const violationsOf = (args) => {
    const out = []
    const root = { type: 'object', properties: options.parameters, additionalProperties: false }
    validate(root, args && typeOf(args) === 'object' ? args : {}, '', out)
    return out
  }
  const tool = {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: {
      schema: options.output.schema,
      render: (args, value) => options.output.render(args, value),
    },
    ...(options.host !== undefined ? { host: options.host } : {}),
    async execute(args, exec) {
      const violations = violationsOf(args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      return options.execute(args, exec)
    },
  }
  if (options.presentCall) {
    tool.presentCall = (args) => (violationsOf(args).length > 0 ? undefined : options.presentCall(args))
  }
  return tool
}

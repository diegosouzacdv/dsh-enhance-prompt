// Module-resolution hooks: route the DSH peer specifiers the plugin imports to the test shims.
const SHIMS = {
  '@deepseek-ai/dsh-tools': './dsh-tools.mjs',
  '@deepseek-ai/dsh-tools/pipeline': './dsh-tools-pipeline.mjs',
}

export async function resolve(specifier, context, nextResolve) {
  const shim = SHIMS[specifier]
  if (shim) return { url: new URL(shim, import.meta.url).href, shortCircuit: true }
  return nextResolve(specifier, context)
}

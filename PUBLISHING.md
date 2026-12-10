# Publishing Guide

## Plugin Market (Discover tab)

The plugin market index is at the root of this repository:

**Index URL**: `https://raw.githubusercontent.com/diegosouzacdv/dsh-enhance-prompt/master/market-index.json`

### How users add the index

1. Open DeepSeek Harness → **Settings** → **Plugins**
2. Find the **Plugin Indexes** section (or **Discover** tab)
3. Add the index URL above
4. The plugin will appear in the Discover tab for browsing and installation

### How to update the index after a new release

1. Push the new version to GitHub
2. Get the new commit SHA: `git rev-parse HEAD`
3. Update `market-index.json`:
   - Add a new entry to `versions[]` with the new version, timestamp, and commit SHA
   - Keep versions in descending SemVer order (newest first)
4. Commit and push

## npm Publication

### Prerequisites

- npm account with access to the `@diegosouzacdv` scope
- The package must NOT have `"private": true`

### Steps

1. **Update package.json** for npm:
   ```json
   {
     "name": "@diegosouzacdv/dsh-enhance-prompt",
     "private": false,
     "publishConfig": { "access": "public" }
   }
   ```

2. **Remove the local-only fields** (keep `dsh` section):
   - Remove `"private": true`
   - Change `"name"` from `@local/enhance-prompt` to `@diegosouzacdv/dsh-enhance-prompt`

3. **Publish**:
   ```bash
   npm login
   npm publish --access public
   ```

4. **Update market-index.json** to use npm source:
   ```json
   "source": {
     "type": "npm"
   }
   ```

### Note on Config Schema

The formal `Config` schema (using `@deepseek-ai/schemastery`) requires the package to be installed via npm (not linked directory) so that the dependency resolves correctly. When published to npm, add:

```json
"dependencies": {
  "@deepseek-ai/schemastery": "^3.19.0"
}
```

And re-add the Config export in `index.js`:

```js
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  detailLevel: z.string().default('deep'),
  provider: z.string().default(''),
  model: z.string().default(''),
  includeContext: z.boolean().default(true),
  maxContextMessages: z.number().default(10),
  systemPrompt: z.string().default(''),
})
```

This enables the Plugin Manager to show a configuration UI for the plugin.

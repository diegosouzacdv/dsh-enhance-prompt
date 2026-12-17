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

1. Publish the version to npm first — an index entry that points at a version the registry does not have cannot be installed.
2. Read the real publish time from the registry (format-1 entries carry no commit SHA):
   ```powershell
   npm view @diegosouzacdv/dsh-enhance-prompt time --json
   [DateTimeOffset]::Parse('<the new version's time>').ToUnixTimeSeconds()
   ```
3. Update `market-index.json`:
    - Add a new entry at the top of `versions[]` (descending SemVer order) with `version`, `publishTimestamp` (unix seconds),
      `source: { "type": "npm" }` and `engines.dsh`, copying the previous entry
4. Run `npm test` (it checks the format-1 rules) and DSH's validator as described below, then commit and push

### Rules the DSH market enforces on the index (format 1)

The market validates the whole document before listing anything and rejects it on the **first** violated rule
(DSH docs → *User guide* → *Plugin market* → *Index format reference*). Until v1.8.2 the index shipped
`metadata.sortKeys.popularity` without `order`, so every read failed with
`$.metadata.sortKeys.popularity.order must be "asc" or "desc"` and the plugin never appeared in Discover.

- `format` is `1`; `title` is required. A localized text is a string or an object keyed by language that contains `en`.
- Every `metadata.sortKeys` entry is `{ "title": <localized>, "order": "asc" | "desc" }` — `order` is the initial sort direction.
- A plugin's `metadata.category`, `metadata.labels` and `metadata.sortKeys` ids must be declared at the root;
  sort values are finite numbers or `null`; plugin names are unique; `versions` has at least one entry.

`npm test` asserts these rules offline (`market-index.json follows the format-1 rules…`). To run DSH's own
validator on the file, call `parseMarketIndex(json, url)` from the installed `@deepseek-ai/dsh-plugin-market-index`
package, with the DSH Electron as Node (`ELECTRON_RUN_AS_NODE=1`); it throws with the JSON path of the offending value.

## Community catalogs

The DSH catalogs (`dsh-plugin-catalog`, which also feeds the `dsh-market` plugin) are generated from the curated list
[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin). Listing there is a
pull request that adds **one** file — never edit the generated READMEs by hand:

| What | Value |
|---|---|
| File in that repo | `data/plugins/diegosouzacdv__dsh-enhance-prompt.yml` |
| Kept in this repo | `.github/catalog/awesome-dsh-plugin.yml` (the same content; edit both together) |
| `category` | `ui` (valid values are listed in that repo's `contributing.md`) |
| `description.en` | One line ending with a period; it is checked against the code — no superlatives |

### How to submit

1. The repository needs the `dsh-plugin` GitHub topic (`gh repo edit diegosouzacdv/dsh-enhance-prompt --add-topic dsh-plugin`)
   and must be at least one day old; `package.json` must declare `dsh.bundle`.
2. Fork the list, add the file under `data/plugins/` (copy it from `.github/catalog/awesome-dsh-plugin.yml`) and open a PR
   against its default branch — at most 3 entries per PR.
3. CI checks the shape (filename = `owner__repo.yml`, URL, category, description, `dsh.bundle`, repo age). A maintainer
   then reads the repository: the description must match what the code does.
4. Re-submit when the description changes; PRs that fix a description or move a category are welcome.

## npm Publication

### Release guard (`prepublishOnly`)

`npm publish` runs `prepublishOnly`: `npm run coverage` must pass and `node scripts/release-guard.cjs` must accept the release. The guard refuses `master`, `main`, `develop` and `staging`, a dirty working tree, and a `package.json` version with no matching `## [<version>]` heading in `CHANGELOG.md`. It runs on every publish, including the one inside `npm run release`.

The `release` script does not bump versions. Use `npm version <patch|minor|major>` (it commits and creates the tag), add the CHANGELOG section for that version, then run `npm run release` (`npm test`, `npm publish`, `git push --follow-tags`). Publishing still requires the npm account and 2FA; nothing is published automatically by the guard.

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

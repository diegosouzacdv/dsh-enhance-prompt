# ✨ Enhance Prompt + Task Plan — DeepSeek Harness Plugin

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.2-blue.svg)](CHANGELOG.md)
[![npm](https://img.shields.io/npm/v/@diegosouzacdv/dsh-enhance-prompt)](https://www.npmjs.com/package/@diegosouzacdv/dsh-enhance-prompt)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.2.0-green.svg)](https://github.com/deepseek-ai/deepseek-harness)

**🇺🇸 English** | [🇧🇷 Português](README.pt.md)

AI-powered prompt enhancement for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — plus a **live Task Plan** that goes far beyond Roo/Zoo Code's todo list.

- **Enhance Prompt**: transforms your brief prompt into a detailed, technically precise, **context-grounded** prompt using the same LLM already configured in your session.
- **Task Plan**: every prompt becomes a structured, weighted, dependency-aware task list that updates **in real time** as the model works — and survives app restarts.

---

## Features at a glance

### Prompt Enhancement
- **✨ One-click enhancement** — themed card button in the composer toolbar (next to Send)
- **Two modes** with visual toggle:
  - **Deep (D)** — full context grounding: workspace path, conversation history, specific file references, structured output, acceptance criteria
  - **Quick (Q)** — fast expansion without context injection
- **Context-aware** — generates **project-specific** enhancements (actual paths, modules, code), not generic advice
- **Error preservation** — error messages, warnings, and stack traces in your input are preserved **verbatim** in a marked block
- **Slash command** — `/enhance <text>` directly in the composer
- **Uses your session's model** — no separate API key; inherits provider/model from the composer
- **Undo** — Ctrl+Z restores your original prompt

### Task Plan (the part Roo/Zoo Code doesn't have)
- **📋 Live tracking** — the panel marks tasks `pending → in_progress → completed` in real time by folding the model's `todo_write` calls and the authoritative `todo/write` session events
- **⚖️ Weighted progress bar** — each task carries an LLM-estimated effort weight (1–5); the bar advances by **complexity**, not task count
- **⏱️ Time estimates** — per-task `~Xm` estimate and a `~Ym` total in the header
- **🔗 Dependency chips** — `⇠ T1,T2` chips with indentation; blocked tasks dim until their dependencies complete
- **🤖 Auto-correction / dynamic branching** — when a tool call fails or the agent errors, a `Debug: ...` task is auto-injected (orange, `auto` chip, max 3 per plan, deduplicated)
- **🚀 Auto plan on every prompt** — with the toggle ON, sending *any* prompt auto-generates a task plan in the background (~3–5 s), not just when you click ✨
- **➕ Merge, never replace** — enhancing again **adds** new tasks to the existing plan (dedup by content); only the model's own `todo_write` updates or the explicit **Clear** button can remove tasks
- **🔒 Per-session isolation** — each session sees only its own plan (exact `sessionId` via the slot's `inject` hook)
- **💾 Durable persistence** — plans, live statuses, and preferences are saved to `<profile>/enhance-prompt-state.json` (atomic writes, 7-day retention) and **survive app restarts**
- **🎨 Theme-aware** — every color uses DSH theme tokens (`--dsw-alias-*`); the plugin follows the applied light/dark theme with zero hardcoded colors
- **📐 5 panel positions** — horizontal below the prompt input (90% width, measured live) or floating vertical: left/right × top/bottom
- **📤 Export** — download the task log as **Markdown** or **JSON** (statuses, weights, estimates, dependencies, timestamps)
- **🗑️ Safe clear** — the ⌫ button asks for confirmation before wiping the plan and stopping the agent

---

## The Task Plan in detail

### How a plan is created

1. You type a prompt and click **✨** (or just send it, with the toggle ON).
2. The Host asks the LLM to produce the enhanced prompt **plus** a structured block:
   ```
   <task_list>
   {"tasks":[{"id":"T1","content":"...","weight":3,"estimate":20,"dependsOn":["T1"]}]}
   </task_list>
   ```
3. The block is parsed and stripped; the enhanced prompt gains a `## Task Management` section instructing the executing model to maintain that exact list with DSH's built-in `todo_write` tool (whole-list replacement, at most one `in_progress`).
4. The panel appears and starts polling the Host every 1.5 s.

### How live tracking works

```
model calls todo_write ──> tool/call event (instant mirror)
                         └> todo/write event (committed snapshot)
                                    │
              Host listener folds statuses into per-session state
                                    │
              GET /plugin/enhance-prompt?session=<id>  (1.5 s poll)
                                    │
              Panel: ○ pending → ● in_progress → ✓ completed
```

- **Two event sources**: `tool/call` (fires at call time — snappy UI) and `todo/write` (the authoritative committed snapshot from `@deepseek-ai/dsh-tool-todo`).
- **Auto-correction**: failed `tool/call` events (`isError`, `status:'error'`, `result.error`) and `agent/error` events inject pending `Debug: ...` tasks so the plan branches around failures automatically.
- **Graceful fallback**: if the LLM produces no valid `<task_list>` (trivial question, malformed JSON), you get the classic enhance-only behavior — the UI never breaks.

### Merge semantics

| Action | Effect |
|---|---|
| Enhance / send prompt while a plan exists | New tasks are **appended** (dedup by content); existing tasks keep their status |
| Model updates via `todo_write` | The model's list is authoritative; it may complete, reorder, or prune tasks |
| Error during execution | `Debug: ...` task auto-injected (max 3, deduplicated) |
| ⌫ Clear (with confirmation) | Wipes the session's plan **and** best-effort stops the agent |

### Persistence

State is written to `<DSH_PROFILE_DIR>/enhance-prompt-state.json`:

- Debounced (500 ms) **atomic writes** (tmp file + rename), final flush on plugin unload
- Versioned schema (`version: 1`); unreadable/corrupt files start fresh instead of crashing
- 7-day retention, pruned to the 50 most recent sessions
- Close the app, reopen it — your tasks come back exactly where they stopped

---

## UI guide

### Composer card

```
┌─────────────────────┐
│ [D]  ✨  [✓tasks]   │   ← theme-colored card (brand-primary glow)
└─────────────────────┘
```

| Control | Action |
|---|---|
| **D / Q** | Toggle Deep ↔ Quick enhancement mode |
| **✨** | Enhance the current draft (spinner while working; click again to cancel) |
| **✓ (checklist)** | Task Plan ON (green) / OFF (gray) — persisted |

### Task Plan panel

```
✦ Task Plan ●LIVE ▾ [████████████░░] 5/9+1 · 62% · ~95m  [▁][⌫][MD][{}][×]
  ✓ T1 Setup project structure                    ~5m  ●●
  ● T2 Implement CRUD routes               ⇠T1   ~30m ●●●●
  ○ T3 Add validation                      ⇠T2   ~20m ●●●
  ○ T4 Debug: fix failing edit call  [auto]            ●
```

| Element | Meaning |
|---|---|
| `●LIVE` / `PLAN` | Green pulse = statuses come from the model's real `todo_write`; `PLAN` = generated plan, not yet executed |
| `▾ / ▸` | Expand/collapse (alone on the left) |
| Progress bar | **Weighted** by task complexity; green when 100% |
| `5/9+1` | completed/total (+in-progress) |
| `~95m` | Sum of time estimates |
| `▁ ◢ ◥ ◤ ◣` | Cycle panel position: bottom / right-bottom / right-top / left-top / left-bottom (persisted) |
| `⌫` | Clear all tasks — **asks for confirmation**, then stops the agent |
| `MD` / `{}` | Export task log as Markdown / JSON |
| `×` | Dismiss the panel until the next plan update |
| `⇠T1` | Dependency chip (task blocked until T1 completes) |
| `[auto]` | Task auto-injected by error detection |
| `●●●` | Effort weight (1–5) |

---

## Installation

### Option 1: Plugin Market (Discover tab)

1. DeepSeek Harness → **Settings** → **Plugins** → add this index URL:
   ```
   https://raw.githubusercontent.com/diegosouzacdv/dsh-enhance-prompt/master/market-index.json
   ```
2. Open the **Discover** tab → **Enhance Prompt + Task Plan** → **Install**

### Option 2: From GitHub (local directory)

```bash
git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
```
Then **Settings** → **Plugins** → **Add plugin** → select the cloned directory. Refresh the page (Ctrl+R) if the button doesn't appear.

### Option 3: From npm

```bash
dsh plugin install @diegosouzacdv/dsh-enhance-prompt
```

---

## Usage

1. Type your prompt in the composer (e.g., "fix the login bug")
2. Click **✨** — or just send it with the Task Plan toggle ON
3. Review the enhanced prompt — edit if needed — and send
4. Watch the **Task Plan** panel track the model's progress live
5. Export with **MD** / **{}** when done; **⌫** to cancel everything

### Mode toggle

| Mode | Behavior | Best for |
|------|----------|----------|
| **Deep (D)** | Injects workspace + conversation context; 5–12 granular tasks with dependencies | Complex tasks, debugging, investigations |
| **Quick (Q)** | Fast expansion, no context; 3–6 macro tasks | Simple clarifications, quick rewrites |

---

## HTTP API (Host web route)

All routes live under `/plugin/enhance-prompt`:

| Method | Purpose | Body / Query | Response |
|---|---|---|---|
| `POST` | Enhance a prompt (+ generate/merge Task Plan) | `{ text, sessionId?, detailLevel?, taskPlan? }` | `{ enhanced, tasks[], mode, taskPlan, rev }` |
| `GET` | Live Task Plan state (**strict per-session**) | `?session=<sessionId>` | `{ planId, rev, mode, tasks[], todos[], source, updatedAt }` or `{ planId: null }` |
| `PATCH` | Report the Task Plan toggle preference | `{ sessionId, taskPlan }` | `{ ok: true }` |
| `DELETE` | Clear the session's plan + stop agent (best-effort) | `?session=<sessionId>` | `{ cleared }` |

Security: JSON-only bodies (415), 100 KB cap (413), 3 s rate limit on enhancement, 120 s LLM timeout, input sanitization, CORS headers, 409 when no session is available.

---

## Configuration

Edit the plugin's `config` in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: enhance-prompt
      name: '@diegosouzacdv/dsh-enhance-prompt'
      config:
        detailLevel: deep        # 'quick' | 'deep' (default: deep)
        provider: ''             # LLM provider override (empty = session default)
        model: ''                # LLM model override (empty = session default)
        includeContext: true     # conversation+workspace context (deep mode only)
        maxContextMessages: 10   # max recent messages as context
        systemPrompt: ''         # override the system prompt (empty = built-in)
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `detailLevel` | `string` | `"deep"` | `"deep"` = full context grounding; `"quick"` = fast expansion |
| `provider` | `string` | `""` | LLM provider override (empty = session's current provider) |
| `model` | `string` | `""` | LLM model override (empty = session's current model) |
| `includeContext` | `boolean` | `true` | Include conversation + workspace context (deep mode only) |
| `maxContextMessages` | `number` | `10` | Maximum recent messages as context |
| `systemPrompt` | `string` | `""` | Custom system prompt (empty = built-in Deep/Quick prompts) |

Client-side preferences (Task Plan toggle, panel position) are stored in the browser's `localStorage`.

---

## Comparison: vs Zoo Code / Roo Code

| Aspect | Zoo/Roo Code | This Plugin |
|--------|--------------|-------------|
| Task list trigger | AI decides / manual request | **Every prompt** (toggle ON) or ✨ click |
| Status tracking | AI-managed, approval dialogs | **Real-time** fold of `todo_write` + `todo/write` events |
| Task shape | Flat `{content, status}` | **Weighted** (1–5) + **time estimates** + **dependencies** |
| Progress | Task count | **Weighted by complexity** |
| Dependencies | None | `dependsOn` graph with blocked-task dimming |
| Error handling | None | **Auto-injected Debug tasks** on tool/agent failures |
| Re-planning | AI replaces the list | **Merge** — new tasks accumulate; only the model or explicit Clear removes |
| Scope | Single chat | **Strict per-session isolation** |
| Persistence | Session only | **Durable JSON** — survives restarts (7-day retention) |
| Export | None | **Markdown + JSON** audit logs |
| UI placement | Chat-embedded | 5 positions, theme-aware, collapsible |
| Prompt enhancement | Generic expansion | **Context-grounded**, 15-rule system prompt, error preservation |
| LLM | Separate provider config | **Session's current model** |

---

## Architecture

```
enhance-prompt/
├── index.js              # Host: command + web routes + LLM streaming + event listeners + persistence
├── client.js             # Client: composer card + Task Plan panel (React, theme tokens)
├── package.json          # Bundle manifest (dsh.bundle + dsh.client)
├── cordis.patch.yml      # Plugin registration
├── market-index.json     # Plugin Market index (format 1)
├── README.md             # English docs (this file)
├── README.pt.md          # Portuguese docs
├── CHANGELOG.md          # Version history
├── PUBLISHING.md         # npm + market publication guide
├── LICENSE               # MIT
├── icon.svg              # Plugin icon
├── locale/
│   ├── en.json           # English metadata
│   └── pt.json           # Portuguese metadata
└── docs/
    ├── DETAIL.md         # Plugin Manager detail page
    └── TECHNICAL.md      # Technical deep-dive (PT) — architecture, flows, DSH docs used
```

### Host (`index.js`)

- `/enhance` slash command (`ctx.commands`)
- Web routes: `POST`/`GET`/`PATCH`/`DELETE /plugin/enhance-prompt` (`ctx.webServer`)
- `enhanceText()` — sanitization, rate limiting, model resolution, context building, streamed LLM call, `<task_list>` parsing with graceful fallback
- Event listeners (`ctx.on`):
  - `session/event` → `tool/call` (todo_write mirror + failed-call detection), `todo/write` (authoritative snapshot), `user/message` (auto plan)
  - `agent/error` → auto Debug task injection
- Durable state: `todoState` + `taskPlanPrefs` Maps, debounced atomic JSON persistence in the profile directory

### Client (`client.js`)

- `conversation.input.right` slot — the composer card (D/Q, ✨, Task Plan toggle)
- `conversation.composer.dock` slot — the Task Plan panel (full-width row below the composer info, width measured live from the input card via ResizeObserver; side layouts portal to `document.body`)
- Session identity via the slot's `inject: sessionId => props` hook
- All styling through DSH theme tokens (`--dsw-alias-*`) + `color-mix()`

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Button doesn't appear | Refresh the page (Ctrl+R); check the plugin is enabled in Settings → Plugins |
| "No LLM provider/model configured" | Select a model in the composer's model selector |
| "No active session found" | Open a workspace/session first |
| "Rate limited" | Wait 3 s between manual enhancements (auto plans bypass this) |
| "LLM request timed out" | Model took >2 min — try Quick mode or a faster model |
| Panel shows another session's plan | Shouldn't happen (strict isolation) — refresh the page |
| Tasks lost after restart | Check `<profile>/enhance-prompt-state.json` exists and is writable |
| Host code changes not applied | Host modules are cached — restart the app (client changes only need F5) |
| "cannot get required service" | Reinstall the plugin (Remove → Add plugin) |

## Development

```bash
git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
# DSH → Settings → Plugins → Add plugin → select the directory

# After editing index.js (Host): restart the app (ESM cache)
# After editing client.js (Client): F5
```

## Publishing

See [PUBLISHING.md](PUBLISHING.md). `npm run release` auto-bumps the patch version, publishes, commits, and pushes.

## License

[MIT](LICENSE) © 2026 Diego Souza

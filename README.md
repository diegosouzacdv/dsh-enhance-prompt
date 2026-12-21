# ✨ Enhance Prompt + Task Plan — DeepSeek Harness Plugin

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.4-blue.svg)](CHANGELOG.md)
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
- **Undo** — Ctrl+Z (⌘Z on macOS) restores your original prompt after an enhancement (one-shot; a new ✨ replaces the snapshot; works when the composer exposes the `useInput` hook — the DOM-fallback mode has no undo; other focused text fields keep their own Ctrl+Z)
- **Session switch while enhancing** — if you change sessions while ✨ is running, the request keeps going and the enhanced prompt lands in the session where you clicked it (never in the one you switched to). Coming back while it is still running shows the spinner and Cancel again; a draft you edited meanwhile still asks before being replaced

### Task Plan (the part Roo/Zoo Code doesn't have)
- **📋 Live tracking** — the panel marks tasks `pending → in_progress → completed` in real time by folding the model's `todo_write` calls and the authoritative `todo/write` session events
- **⚠️ Stale-plan caveat** — when a turn ends as completed with tasks still pending/in progress, the panel shows "list may be out of date" until the next `todo_write`; the model gets one reminder per stale state (also via `agent.inject` on `complete` personas). Statuses are never auto-completed
- **⚖️ Weighted progress bar** — each task carries an LLM-estimated effort weight (1–5); the bar advances by **complexity**, not task count
- **⏱️ Time estimates** — per-task `~Xm` estimate and a `~Ym` total in the header
- **🔗 Dependency chips** — `⇠ T1,T2` chips with indentation; blocked tasks dim until their dependencies complete
- **🤖 Auto-correction / dynamic branching** — when a tool call fails (`tool/result` with `isError`) or the agent errors **and the model is already tracking a live list**, a `Debug: ...` task is auto-injected (orange, `auto` chip, max 3 per plan, deduplicated). Cancellations and policy denials are ignored
- **🚀 Smart auto plan** — with the toggle ON (**default ON**) and `autoPlan: smart` (default), a substantial direct prompt (40+ chars, not a confirmation, not a command, no plan already running) gets a small **plan-only** background call (no rewritten prompt, Quick context, lowest reasoning effort, output cap). `autoPlan: always` plans every direct prompt; `off` disables it. The prompt you sent is **not** modified: the instructions reach the model as durable dynamic context (`ctx.systemPrompt.context`) until it starts tracking with `todo_write`. Injected context, reminders and agent-to-agent messages never trigger a plan
- **🌎 Works in any preset** — a preset that mounts no DSH todo tool (e.g. `minimal`) gets a plugin-provided `todo_write` with the exact same name, schema and `todo/write` event as `@deepseek-ai/dsh-tool-todo`, shown only to sessions whose own preset lacks it (a preset's own tool always wins). And when a persona is marked **complete** (`source.complete`, the whole prompt replaced — every dynamic context dropped), the plan travels **directly to the agent's inbox** as an injected message, once per plan revision. Standard sessions behave exactly as before; without the optional `@deepseek-ai/dsh-tools` peer the plugin degrades to committed tracking only
- **🗂️ Smart collapse** — in the bottom layout, Quick plans start collapsed (progress bar only) and Deep plans start expanded; click the header to toggle
- **🌳 Subagent hierarchy** — tasks of a subagent show up as **sub-tasks of the parent's active task**, recursively (a subagent of a subagent nests one level deeper), with an agent chip and indentation. Works up to 10,000 levels / rows
- **♾️ Up to 10,000 tasks** per plan, per live list and per composed tree (the panel renders a 400-row window around the active task and exports everything)
- **🔗 Sticky plan↔task matching** — each todo is linked to its planned task once (exact, then fuzzy, one-to-one) and the link is kept, so the model can reword or reorder without losing weight and dependencies
- **📖 Log-backed** — on the first panel request of a session the live list is reconciled with the last `todo/write` in the session log
- **➕ Merge, never replace** — enhancing again **adds** new tasks to the existing plan (dedup by content); only the model's own `todo_write` updates or the explicit **Clear** button can remove tasks. The one exception: a ✨ repeated **before you send** (double click, second try) re-rolls the previous enhancement's tasks instead of stacking a second plan
- **🔒 Per-session isolation** — each session sees only its own plan (exact `sessionId` via the slot's `inject` hook)
- **💾 Durable persistence** — plans, live statuses, and preferences are saved to `<profile>/enhance-prompt-state.json` (atomic writes, 7-day retention) and **survive app restarts**
- **🎨 Theme-aware** — every color uses DSH theme tokens (`--dsw-alias-*`); the plugin follows the applied light/dark theme with zero hardcoded colors
- **📐 5 panel positions, resizable** — horizontal below the prompt input (90% width, measured live; the full dock width when no card is measurable) or floating vertical: left/right × top/bottom (a 310px card whose header wraps, so every control stays reachable; the wrapped line is centred). **Drag the corner or the free edges** of a floating panel to resize it — the size is clamped to the viewport, saved in `localStorage`, shared by the four floating positions, and a double-click on a handle restores the default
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
- **Any preset, any persona**: the plan instructions normally travel as durable dynamic context. Where that cannot reach the model — a preset that mounts no todo tool, or a `complete: true` persona that drops every context — the plugin supplies the `todo_write` tool itself and/or hands the `## Task Management` section to the agent's inbox as a user message (once per plan revision, until the model's `todo_write` acknowledges it). The injected message never triggers a new plan.
- **Auto-correction**: failed `tool/call` events (`isError`, `status:'error'`, `result.error`) and `agent/error` events inject pending `Debug: ...` tasks so the plan branches around failures automatically.
- **Graceful fallback**: if the LLM produces no valid `<task_list>` (trivial question, malformed JSON), you get the classic enhance-only behavior — the UI never breaks.

### Merge semantics

| Action | Effect |
|---|---|
| Enhance / send prompt while a plan exists | New tasks are **appended** (dedup by content); existing tasks keep their status |
| ✨ again before the enhanced prompt is sent (double click, second try) | **Replaces** the tasks the previous ✨ added — that prompt was never sent, so its plan was never in play (same plan, re-rolled; the model's own todos and earlier plans stay). Unreadable session log → the normal merge |
| Model updates via `todo_write` | The model's list is authoritative; it may complete, reorder, or prune tasks |
| Error during execution | `Debug: ...` task auto-injected (max 3, deduplicated; only when a live list exists). The model's next `todo_write` replaces the list and may drop it |
| Auto plan (any direct message, toggle ON) | Same merge as a manual enhance, in the background; 5 s cooldown per session. A generation that produces no tasks is free: no usage is recorded and the cooldown/hourly cap are not consumed |
| Model clears its list (`todo_write` with `[]`) | The panel hides and the planned tasks are dropped |
| Subagent starts | Its todo list is linked under the parent's active task (kept on resume) |
| ⌫ Clear (with confirmation) | Wipes the session's plan **and** best-effort stops the agent; the clear is durable — a restart keeps it cleared until the model writes a new list |

### Persistence

State is written to `<DSH_PROFILE_DIR>/enhance-prompt-state.json`:

- **Atomic writes** (per-process tmp file + rename); the model's `todo/write` and every stored plan are flushed **immediately**, so a hard kill never loses them. Other changes (usage counters, toggle preferences) are debounced (500 ms) and flushed on plugin unload
- The profile directory is created when missing; several instances (even separate processes) on one profile **merge** on save under a lock file (`enhance-prompt-state.json.lock`, stale locks are taken over after 5 s): the newer entry wins and ids cleared on purpose stay gone. Every panel `GET` also re-reads the file: what another instance saved (list, Clear, links, usage) shows on the next poll (≤1.5 s) without a restart — there is no push channel between processes
- Versioned schema (`version: 1`); unreadable/corrupt files start fresh instead of crashing
- **Clear is durable** (`clearedLogs`): DELETE records a per-session watermark = the session log's length at the wipe, plus a SHA-256 digest of the covered prefix. After a restart the first GET ignores `todo/write` entries below that watermark; a newer write (or any live `todo/write`) consumes it. A log rewritten from outside invalidates the digest (fail-closed); DSH's own compaction only appends events and never rewrites the prefix. If the log was unreadable at clear time the watermark fails closed
- 7-day retention (applied when the file is loaded), pruned to the 200 most recent top-level sessions (subagent sessions leave with their root)
- Stores plans, live statuses, clear watermarks and the per-session toggle preference; the auto-plan cooldown is in memory only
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
| **D / Q** | Toggle Deep ↔ Quick enhancement mode (not persisted: always starts on Deep) |
| **✨** | Enhance the current draft (spinner while working; click again to cancel) |
| **✓ (checklist)** | Task Plan ON (green) / OFF (gray) — persisted in `localStorage`, default ON. OFF hides the panel and gives classic enhance-only behavior. While ON, DSH's own `todo_write` checklist card is hidden from the conversation (the panel shows that list); OFF brings the card back at once — option `hideNativeTodoCard` |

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
| `●LIVE` / `IDLE` / `PLAN` | `●LIVE` (green pulse) = the session is running and statuses come from the model's real `todo_write`; `IDLE` = same model-sourced list, but the session is not running (static badge); `PLAN` = generated plan, not yet executed |
| `▾ / ▸` | Expand/collapse (alone on the left) |
| Progress bar | **Weighted** by task complexity; green when 100% |
| `5/9+1` | completed/total (+in-progress) |
| `~95m` | Sum of time estimates |
| `▁ ◢ ◥ ◤ ◣` | Cycle panel position: bottom / right-bottom / right-top / left-top / left-bottom (persisted) |
| `⌫` | Clear all tasks — **asks for confirmation**, then cancels the agent and its subagents (`agent.cancel`). The panel only hides after the host confirms the DELETE; a failure keeps the plan and shows the error |
| `↳` + chip | Sub-task of a subagent (chip = agent name; indentation = depth) |
| `MD` / `{}` | Export task log as Markdown / JSON |
| `×` | Dismiss the panel until the next manual enhance (not persisted; a page reload shows it again) |
| `⇠T1` | Dependency chip (task blocked until T1 completes) |
| `[auto]` | Task auto-injected by error detection |
| `●●●` | Effort weight (1–5) |
| Hover tooltips | Every action button (`▾/▸`, layout, `⌫`, `MD`, `{}`, `×`), the resize handles, the header, the LIVE/PLAN badge, the progress bar and the numeric stats label (`5/9+1 · 62% · ~95m`) show a localized `title` legend on hover; `aria-label` ids stay stable |

---

## Installation

Requires DeepSeek Harness `>=0.3.0-rc.3` and Node.js `>=20.3` (declared in `engines`).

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

### Task Plan tracking in presets without tools (optional, e.g. `minimal`)

The ✨ card, the panel and `/enhance` install themselves. What is **opt-in** is the model-facing `todo_write` in presets that mount no DSH todo tool: the tool service only exists inside a preset's scope, so the plugin also needs a row **inside that preset**. In your profile patch (`~/.dsh/profiles/<profile>/cordis.patch.yml`), override the preset and append the plugin with `shimOnly: true`. The preset row replaces its plugin list wholesale, so copy the preset's current plugin list from your existing override (or the app defaults) and add the last row:

```yaml
- id: preset-minimal
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: minimal
    plugins:
      # ...the preset's own plugin rows, unchanged...
      - id: enhance-prompt-shim
        name: '@diegosouzacdv/dsh-enhance-prompt'
        config:
          shimOnly: true
```

**Why this row is a manual step in _your_ profile and not something the bundle ships:** a bundle cannot append a row to a shipped preset. A patch entry with an `id` and no `insert` replaces that row's whole `config` — the DSH upgrade guide itself says "copy that declaration's complete `config` from the installed `@deepseek-ai/dsh-web-app` bundle's `presets/<name>.patch.yml`" — so the only way to add a plugin to `minimal` is to restate its complete plugin list. If the bundle did that, every user's `minimal` would be frozen at the list we copied: a later DSH upgrade renaming or adding a preset package would be silently undone, and your own `cordis.patch.yml` (applied after every bundle layer) would override it anyway. One row in your profile keeps the preset yours.

Restart the app. If tracking still doesn't start, read the diagnostics snapshots in the profile folder — `enhance-prompt-shim-diag-preset.json` (preset instance) and `enhance-prompt-shim-diag.json` (root instance). `peer: true` + `registered: true` is the healthy state; `peerSource` shows how the DSH tool package resolved (`bundle` from the app installation, `bare` via the peer, `none` = tracking off).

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
| **Deep (D)** | Injects workspace + conversation context; 5–8 granular tasks with dependencies | Complex tasks, debugging, investigations |
| **Quick (Q)** | Fast expansion, no context; 3–5 macro tasks | Simple clarifications, quick rewrites |

The composer's D/Q button always sends its own mode with each ✨ request. The `detailLevel` config only sets the default for the `/enhance` command and for auto plans.

Deep context = working directory + session workspace + the last `maxContextMessages` user/assistant messages (user and latest assistant messages truncated to 600 chars, older assistant messages to 300).

### `/enhance` command

`/enhance <text>` runs the same enhancement and returns the result as a chat row. It does **not** create or update a Task Plan panel, although the returned text still carries the `## Task Management` section.

---

## HTTP API (Host web route)

All routes live under `/plugin/enhance-prompt`:

| Method | Purpose | Body / Query | Response |
|---|---|---|---|
| `POST` | Enhance a prompt (+ generate/merge Task Plan) | `{ text, sessionId, detailLevel?, taskPlan? }` | `{ enhanced, tasks[], mode, taskPlan, rev, context, usage, usageTotals }` (`rev` is `null` when no plan was stored; `context` = `{ workspace, messages }` actually used; `usage` = provider-reported tokens of this call) |
| `GET` | Live Task Plan state (**strict per-session**) | `?session=<sessionId>&since=<stamp>` | `{ planId, rev, mode, tasks[], todos[], source, updatedAt, stamp, rows[], usage, panel }` (`rows` = composed list with subagent sub-tasks and `depth`), `{ unchanged: true }` when `since` matches, or `{ planId: null, tasks: [], todos: null, rows: [] }` when there is no plan |
| `PATCH` | Report the Task Plan toggle preference | `{ sessionId, taskPlan }` | `{ ok: true }` |
| `DELETE` | Clear the session's plan + stop agent (best-effort) | `?session=<sessionId>` | `{ cleared, descendants }` (also clears and cancels subagents) |
| `OPTIONS` | Preflight (same-origin, no CORS headers) | — | `204` |

Errors on `POST`: `415` wrong content type, `413` body over 100 KB, `400` invalid JSON/empty text or missing/invalid `sessionId`, `404` unknown `sessionId` while other sessions live, `409` no live session at all, `500` any enhancement failure (including rate limiting and LLM timeout, reported in `error`). `PATCH` returns `400` on invalid JSON. Other methods get `405`.

Security and limits: 100 KB body cap, **one manual enhancement per 3 s (global, not per session)**, 120 s LLM timeout (also on `/enhance`), 10,000-char input cap, **owner-only** (`403` for any other principal), explicit `auth: 'required'` host route admission, no CORS headers (same-origin route). A client cancel aborts the LLM call, and a session runs one manual enhancement at a time. `POST` requires an explicit live `sessionId`; it never uses another (or the most recent) agent's session.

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
        # --- cost controls ---
        autoPlan: smart          # 'smart' | 'always' | 'off'
        autoPlanDetailLevel: quick # 'quick' | 'deep'
        autoPlanMinChars: 40     # smart: minimum prompt length
        autoPlanMaxPerHour: 30   # per session (0 = unlimited)
        autoPlanProvider: ''     # cheaper provider/model for auto plans (empty = session model)
        autoPlanModel: ''
        reasoningEffort: lowest  # 'lowest' | 'default' | a model effort id
        maxOutputTokens: 4096    # enhance output cap
        autoPlanMaxOutputTokens: 1536
        maxContextChars: 4000    # Deep conversation context budget (0 = unlimited)
        temperature: null        # optional
        panel: on                # 'on' | 'off' (hide this panel)
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `detailLevel` | `string` | `"deep"` | `"deep"` = full context grounding; `"quick"` = fast expansion. Default for `/enhance` and auto plans (the composer D/Q button overrides it per request) |
| `provider` | `string` | `""` | LLM provider override (empty = session's current provider) |
| `model` | `string` | `""` | LLM model override (empty = session's current model) |
| `includeContext` | `boolean` | `true` | Include conversation + workspace context (deep mode only) |
| `maxContextMessages` | `number` | `10` | Maximum recent messages as context |
| `systemPrompt` | `string` | `""` | Custom system prompt for both modes (empty = built-in Deep/Quick prompts). The `<task_list>` instructions are still appended |
| `autoPlan` | `string` | `"smart"` | `smart` = only prompts that can use a plan (length floor: `autoPlanMinChars`); `always` = every direct prompt, no length floor; `off` = never |
| `autoPlanDetailLevel` | `string` | `"quick"` | Context for auto plans (`quick` = none) |
| `autoPlanMinChars` | `number` | `40` | `smart`: shorter prompts are skipped |
| `autoPlanMaxPerHour` | `number` | `30` | Auto plans per session per hour; `0` = unlimited |
| `autoPlanProvider` / `autoPlanModel` | `string` | `""` | Route used for auto plans (empty = session model) |
| `reasoningEffort` | `string` | `"lowest"` | Reasoning effort for plugin calls: the least the model offers, `default` (model default) or an effort id |
| `maxOutputTokens` / `autoPlanMaxOutputTokens` | `number` | `4096` / `1536` | Output caps (never above the model's own default cap) |
| `maxContextChars` | `number` | `4000` | Character budget of the Deep conversation context; oldest messages are dropped first |
| `temperature` | `number` | unset | Optional sampling temperature |
| `panel` | `string` | `"on"` | `off` hides the Task Plan panel (DSH's own `todo_write` card stays visible) |
| `hideNativeTodoCard` | `boolean` | `true` | While the Task Plan panel is on, hide DSH's own `todo_write` checklist card from the conversation — the panel already shows that list, with progress, sub-tasks and usage. `false` keeps the card. Switching the Task Plan off brings the card back at once |

The shipped `cordis.patch.yml` registers the plugin with an empty `config: {}`, so all defaults apply until you edit it.

Client-side preferences are stored in the browser's `localStorage`: `dsh-enhance-prompt-taskplan` (toggle), `dsh-enhance-prompt-task-layout` (panel position) and `dsh-enhance-prompt-task-size` (`{"width","height"}` of the floating panels, written on resize; absent = default). The toggle is also reported to the Host per session and persisted in `enhance-prompt-state.json`.

**Native `todo_write` card:** every `todo_write` call makes DSH draw a checklist card in the conversation. With the Task Plan on, that card is a second copy of what the panel shows, so the plugin hides it (a keyed view on the `tool.call.toolview` slot registered under DSH's own, dropped the moment the Task Plan goes off — no reload). It is hidden only while the panel can replace it: `hideNativeTodoCard: false` or `panel: off` keeps the card, and the ✓ toggle OFF shows it again.

---

## Token usage (read this before leaving auto plans on)

The plugin spends tokens of **your session's model** on its own calls. Estimates (≈3.6 chars/token; measured by building the real prompts, not by calling a provider):

| Action | Input | Output | Notes |
|---|---|---|---|
| ✨ Enhance, Deep | ~1.3–2.3k | ~0.5–1.5k | measured ≈2.2k with a long history; conversation context is capped at `maxContextChars` (default 4,000) |
| ✨ Enhance, Quick | ~0.46k | ~0.5–1.5k | no context |
| Auto plan (default `smart`, Quick, plan-only) | ~0.35k | ~0.15–0.3k | only substantial prompts, never confirmations, never while a plan is running |
| `## Task Management` in your prompt | +~250 | n/a | stays in history until compaction |
| `todo_write` by the model | n/a | ~25 per task per call | the tool replaces the whole list; the plugin asks for batched updates |

Built-in controls (all in `cordis.patch.yml`): the **lowest reasoning effort** the model offers, an **output cap** (`maxOutputTokens` 4096, `autoPlanMaxOutputTokens` 1536), plan-only auto calls (no rewritten prompt is generated), one call at a time per session, a 30/hour cap, and cancellation that really stops the LLM call. The panel header shows `⚡` with the tokens these calls used (provider-reported). **These calls are not counted by DSH's session token meter**, which only reads `assistant/message` usage, so use the `⚡` counter. Set `autoPlan: off` to disable background plans entirely.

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
├── index.js              # Host: command + web routes + LLM streaming + event listeners + auto plan + persistence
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
├── test/
│   ├── host.test.mjs     # Host scenario tests against a fake Cordis context
│   ├── coverage.test.mjs # Host branch/limit/failure tests (100% of index.js)
│   └── client.test.mjs   # Client tests: client.js in a vm with a mini React (100% of client.js)
├── locale/
│   ├── en.json           # English metadata + served ui.* strings
│   └── pt.json           # Portuguese metadata + served ui.* strings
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
- Durable state: `todoState` + `taskPlanPrefs` Maps, atomic JSON persistence in the profile directory (immediate flush for todo/write and plans, debounced for the rest, merge-on-save across instances)

### Client (`client.js`)

- `conversation.input.right` slot — the composer card (D/Q, ✨, Task Plan toggle)
- `conversation.composer.dock` slot — the Task Plan panel (full-width row below the composer info, width measured live from the input card via ResizeObserver; side layouts portal to `document.body`)
- Session identity via the slot's `inject: sessionId => props` hook
- Dynamic UI strings: one `GET ?ui=1` per mount reads the `ui.*` keys served on the route answers (pt for `pt*` navigator languages, en otherwise); failures keep the embedded strings
- All styling through DSH theme tokens (`--dsw-alias-*`) + `color-mix()`

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Button doesn't appear | Refresh the page (Ctrl+R); check the plugin is enabled in Settings → Plugins |
| "No LLM provider/model configured" | Select a model in the composer's model selector |
| "No active session found" | Open a workspace/session first |
| "Rate limited" | Wait 3 s after the last *successful* manual enhancement (global limit; auto plans bypass it). Shown as an error message, HTTP 500 |
| "An enhancement is already running for this session" | One manual enhancement per session at a time; cancel the running one (✨ again) or wait |
| "Resposta cortada pelo limite de saída" (red hint after ✨) | The reply hit `maxOutputTokens`; raise it (the dangling `<task_list>` is already removed from your prompt). The hint **persists until the next ✨ call** — it is a warning, not the 5 s error bubble |
| Auto plans use too many tokens | Set `autoPlan: off`, or `autoPlanModel` to a cheaper model; check the `⚡` counter in the panel header |
| ✨ asks to confirm about references | The editor's `@` chips become plain text when the enhanced prompt replaces the draft |
| Panel stays on `PLAN` after an auto plan | Expected until the model first calls `todo_write`: it receives the instructions as dynamic context, but may choose not to track a trivial request |
| Deep mode ignores the conversation | Check the host log for `deriveMessages()/snapshotEvents() unavailable`; the enhance response reports `context.messages` |
| Panel frozen on a stale progress (e.g. `PLAN 0/6` while tasks are done) | The panel could not reach the Host. Open the browser console (F12): the plugin logs `[enhance-prompt] Task Plan poll failed: HTTP <status> <body>` / the rejection / `malformed body` on every failing poll and keeps the last state until the Host recovers; the host log carries the matching `[enhance-prompt] Task Plan GET failed …` with the stack |
| Side panel's header buttons are cut off (older versions) | Fixed: the header wraps in the side layouts. On an older build, reset the position from the console: `localStorage.removeItem('dsh-enhance-prompt-task-layout')` and press F5 |
| Floating panel is the wrong size / I want the default back | Double-click any resize handle (corner or edge), or run `localStorage.removeItem('dsh-enhance-prompt-task-size')` and press F5. The size is always clamped to the viewport, so a panel can never go off-screen |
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

# Full suite: host/client unit tests + all system suites (no DSH needed)
npm test
# The two large generated suites alone (enhance + taskplan)
npm run test:system
# Coverage on the unit/persistence/http suites (index.js and client.js at 100%); the two large generated suites above run in npm test, not here
npm run coverage
```

CI (`.github/workflows/ci.yml`) runs `npm test` and `npm run coverage` on Node 24 for pushes, pull requests and manual dispatch.

## Publishing

See [PUBLISHING.md](PUBLISHING.md). Bump the version with `npm version` (which commits and tags), add its `## [x.y.z]` CHANGELOG section, then run `npm run release`. `prepublishOnly` runs `npm run coverage` and `scripts/release-guard.cjs`, which refuses a protected branch, a dirty working tree or a version without a CHANGELOG heading; the release command pushes with `--follow-tags`.

## License

[MIT](LICENSE) © 2026 Diego Souza

# Enhance Prompt

Transforms your brief prompt into a detailed, technically precise prompt using AI before you send it — and turns it into a **live Task Plan** that tracks the model's progress in real time.

Requires DeepSeek Harness `>=0.3.0-rc.3` and Node.js `>=20.3`. The plugin's HTTP route declares explicit `auth: 'required'` host admission and is owner-only: an authenticated non-owner principal gets 403 (a missing peer is intentionally not rejected by the plugin).

## How to use

1. Type your prompt in the composer as usual
2. Click the ✨ sparkle button (in the card next to the Send button)
3. Wait for the AI to generate the enhanced version
4. Review the enhanced prompt in the composer — edit it if needed
5. Send it as usual
6. The **Task Plan panel** appears in its own row below the prompt input: watch tasks flip from pending → in progress → completed live while the model works

You can also type `/enhance <your prompt>` directly in the composer. The result appears as a chat row and does not create a Task Plan panel.

Switching sessions while an enhancement is running is safe: it keeps going and the enhanced prompt is delivered to the session where you clicked ✨ when you return — never to the session you switched to. If you come back before it finishes, the spinner and Cancel button reattach; if you edited that session's draft meanwhile, it asks before replacing it.

## Task Plan (live todo tracking)

Every enhancement also produces a structured task breakdown (`<task_list>` JSON, parsed and stripped host-side). The enhanced prompt instructs the executing model to maintain that exact list with DSH's built-in `todo_write` tool; the plugin listens to session events and mirrors every `todo_write` call into the panel in real time.

Beyond a flat checklist (Roo/Zoo Code style), the Task Plan adds:

- **Weighted progress bar** — each task carries an effort weight (1–5) estimated by the LLM; the bar advances by complexity, not by task count
- **Time estimates** — `~Xm` per task and a `~Ym` total in the header
- **Dependency chips** — tasks show `⇠ T1,T2` when they depend on others; blocked tasks render dimmed until their dependencies complete
- **Auto-correction** — when a tool call (`tool/result` with `isError`) or the agent fails while a live list exists, a `Debug: ...` task is injected (max 3 per plan)
- **Smart collapse (D/Q)** — in the bottom layout, Quick plans (3–5 macro tasks) start collapsed to the progress bar; Deep plans (5–8 granular tasks) start expanded
- **Smart auto plan** — with the Task Plan toggle ON (the default), a substantial direct prompt gets a small plan-only background call (never for confirmations or while a plan is running; `autoPlan: off` disables it). The `⚡` counter in the panel header shows the tokens these calls used. The sent prompt is not modified: the instructions reach the model as dynamic context until it starts tracking with `todo_write` (the panel shows `PLAN` until then)
- **Works in any preset** — presets without DSH's todo tool (e.g. `minimal`) get a plugin-provided `todo_write` with the same schema and events, and sessions whose persona is marked complete (prompt contexts dropped) receive the plan directly in the agent's inbox. Setup: one extra `shimOnly` row for the preset in the profile patch (see the README)
- **Merge, never replace** — enhancing again adds new tasks to the existing plan; only the model's `todo_write` or the ⌫ button removes tasks. A ✨ repeated before you send re-rolls the unsent plan instead of stacking a second one
- **One list, not two** — while the Task Plan is on, DSH's own `todo_write` checklist card is hidden from the conversation (the panel already shows that list); switch the Task Plan off and the card comes back at once, or keep it always with `hideNativeTodoCard: false`
- **LIVE / IDLE badge** — green pulse while the session is running and the state comes from the model's actual `todo_write` calls; a static `IDLE` badge when the session is not running; `PLAN` while it still shows the generated plan
- **Stale-plan caveat** — if a completed turn ends with tasks still pending/in progress, the panel shows a localized "list may be out of date" chip until the next `todo_write`. The model gets one reminder per stale state (`agent.inject` when the persona is complete); statuses are never auto-completed
- **Hover legends** — the action buttons, header, LIVE badge, progress bar and the numeric stats label (`2/8+1 · 21% · ~380m`) show a localized `title` tooltip on hover (aria-label ids stay stable)
- **5 panel positions, resizable** — below the input, or floating left/right × top/bottom (persisted; the side cards wrap their header so no button is ever clipped, and the wrapped line is centred). Drag the corner or the free edges of a floating panel to resize it: viewport-clamped, saved in `localStorage`, shared by the four floating positions; double-click a handle for the default size
- **Subagent hierarchy** — a subagent's tasks appear as sub-tasks of the parent's active task, recursively (up to 10,000 levels / rows)
- **Persistence** — plans survive app restarts (`<profile>/enhance-prompt-state.json`, 7-day retention) and are reconciled with the session log; a ⌫ Clear is durable too (a watermark + prefix digest keeps older log entries ignored after a restart, while a newer `todo_write` still starts a new list; DSH compaction only appends, so it never invalidates the digest). Every panel GET re-reads the shared file, so another instance's newer save shows on the next poll without a restart. A failed Clear keeps the panel and shows the error
- **Export** — `MD` and `{}` buttons download the task log (statuses, weights, estimates, dependencies, timestamp) as Markdown or JSON

If the model produces no valid task list (trivial question, malformed JSON), the plugin falls back gracefully to the classic enhance-only behavior — the UI never breaks.

## What it does

The plugin sends your prompt to the configured LLM with a specialized system prompt that instructs the model to:

- Preserve your original intent exactly
- Add technical details, constraints, and requirements you likely want but didn't state
- Structure complex tasks with clear sections
- Add quality criteria and acceptance conditions
- Include edge cases and error handling when relevant
- Preserve error messages and stack traces verbatim
- Keep the same language as your original prompt

## Context-aware enhancement

In Deep mode the plugin includes the working directory, the session workspace and your recent conversation (last 10 messages by default, truncated to 600 characters, or 300 for older assistant messages) as context. This helps the AI generate enhancements that reference your actual project.

## Configuration

Edit the plugin's config in `cordis.patch.yml`:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `detailLevel` | string | `deep` | Default for `/enhance` and auto plans; the composer's D/Q button overrides it per request |
| `systemPrompt` | string | Built-in | Override the system prompt used for enhancement (both modes) |
| `provider` | string | Session default | LLM provider for enhancement |
| `model` | string | Session default | LLM model for enhancement |
| `includeContext` | boolean | `true` | Include conversation history (deep mode only) |
| `maxContextMessages` | number | `10` | Max recent messages as context |
| `autoPlan` | string | `smart` | `smart` \| `always` \| `off` — background plan per direct prompt |
| `reasoningEffort` | string | `lowest` | Reasoning effort of the plugin's calls (`default` leaves the model's own) |
| `maxOutputTokens` | number | `4096` | Output cap of enhancements (auto plans: `autoPlanMaxOutputTokens`, 1536) |
| `maxContextChars` | number | `4000` | Character budget of the Deep conversation context |
| `panel` | string | `on` | `off` hides the Task Plan panel (DSH's own `todo_write` card stays visible) |
| `hideNativeTodoCard` | boolean | `true` | While the Task Plan panel is on, hide DSH's own `todo_write` checklist card from the conversation |

### Detail Levels

- **Deep (D)**: Full context grounding — includes workspace path, conversation history, specific file references, structured output format, and acceptance criteria. Best for complex tasks.
- **Quick (Q)**: Fast expansion — just clarifies and adds technical detail to the prompt without context. Best for simple tasks or when you want a quick enhancement.

Toggle between modes using the **D/Q button** in the card next to the ✨ button. The composer always starts on Deep.

## Undo

Press Ctrl+Z (Cmd+Z on Mac) after enhancement to restore your original prompt. The undo is one-shot (each ✨ replaces the snapshot) and works when the composer exposes the `useInput` hook; in the DOM-fallback mode there is no undo. Other focused text fields keep their own Ctrl+Z.

## Limitations

- Prompts over 10,000 characters are truncated before enhancement
- Manual enhancements are limited to one every 3 seconds (global, not per session)
- The enhancement quality depends on the configured LLM model
- Changes to the Host code (`index.js`) require restarting the app

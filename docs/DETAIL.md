# Enhance Prompt

Transforms your brief prompt into a detailed, technically precise prompt using AI before you send it — and turns it into a **live Task Plan** that tracks the model's progress in real time.

## How to use

1. Type your prompt in the composer as usual
2. Click the ✨ sparkle button (between the model selector and the Send button)
3. Wait for the AI to generate the enhanced version
4. Review the enhanced prompt in the composer — edit it if needed
5. Send it as usual
6. The **Task Plan panel** appears above the composer: send the prompt and watch tasks flip from pending → in progress → completed live while the model works

You can also type `/enhance <your prompt>` directly in the composer.

## Task Plan (live todo tracking)

Every enhancement also produces a structured task breakdown (`<task_list>` JSON, parsed and stripped host-side). The enhanced prompt instructs the executing model to maintain that exact list with DSH's built-in `todo_write` tool; the plugin listens to session events and mirrors every `todo_write` call into the panel in real time.

Beyond a flat checklist (Roo/Zoo Code style), the Task Plan adds:

- **Weighted progress bar** — each task carries an effort weight (1–5) estimated by the LLM; the bar advances by complexity, not by task count
- **Dependency chips** — tasks show `⇠ T1,T2` when they depend on others; blocked tasks render dimmed until their dependencies complete
- **Smart collapse (D/Q)** — Quick mode generates 3–6 macro tasks and collapses the panel to the progress bar; Deep mode generates 5–12 granular tasks with dependencies and expands automatically
- **LIVE badge** — green pulse when the state comes from the model's actual `todo_write` calls; `PLANNED` while it still shows the generated plan
- **Export** — `MD` and `{}` buttons download the final task log (statuses, weights, dependencies, timestamp) as Markdown or JSON for audit

If the model produces no valid task list (trivial question, malformed JSON), the plugin falls back gracefully to the classic enhance-only behavior — the UI never breaks.

## What it does

The plugin sends your prompt to the configured LLM with a specialized system prompt that instructs the model to:

- Preserve your original intent exactly
- Add technical details, constraints, and requirements you likely want but didn't state
- Structure complex tasks with clear sections
- Add quality criteria and acceptance conditions
- Include edge cases and error handling when relevant
- Keep the same language as your original prompt

## Context-aware enhancement

By default, the plugin includes your recent conversation history (last 10 messages) as context for the enhancement. This helps the AI understand what you've been working on and generate more relevant enhancements.

## Configuration

Edit the plugin's config in `cordis.patch.yml`:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `detailLevel` | string | `deep` | `quick` = fast expansion without context; `deep` = full context-grounded enhancement |
| `systemPrompt` | string | Built-in | Override the system prompt used for enhancement |
| `provider` | string | Session default | LLM provider for enhancement |
| `model` | string | Session default | LLM model for enhancement |
| `includeContext` | boolean | `true` | Include conversation history (deep mode only) |
| `maxContextMessages` | number | `10` | Max recent messages as context |

### Detail Levels

- **Deep (D)**: Full context grounding — includes workspace path, conversation history, specific file references, structured output format, and acceptance criteria. Best for complex tasks.
- **Quick (Q)**: Fast expansion — just clarifies and adds technical detail to the prompt without context. Best for simple tasks or when you want a quick enhancement.

Toggle between modes using the **D/Q button** next to the ✨ enhance button in the composer.

## Undo

Press Ctrl+Z (Cmd+Z on Mac) after enhancement to restore your original prompt.

## Limitations

- Very long prompts (>2000 characters) may be truncated when passed to the command
- The enhancement quality depends on the configured LLM model
- The command result appears as a row in the chat (serves as a record)

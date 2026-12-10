# Enhance Prompt

Transforms your brief prompt into a detailed, technically precise prompt using AI before you send it.

## How to use

1. Type your prompt in the composer as usual
2. Click the ✨ sparkle button (between the model selector and the Send button)
3. Wait for the AI to generate the enhanced version
4. Review the enhanced prompt in the composer — edit it if needed
5. Send it as usual

You can also type `/enhance <your prompt>` directly in the composer.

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

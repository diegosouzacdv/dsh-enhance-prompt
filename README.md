# Enhance Prompt — DeepSeek Harness Plugin

AI-powered prompt enhancement for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Transforms your brief prompt into a detailed, technically precise, context-grounded prompt before you send it.

![neon card with D toggle and yellow sparkle button](docs/preview.svg)

## Features

- **✨ One-click enhancement** — button in the composer toolbar (next to Send)
- **Two modes**:
  - **Deep (D)**: Full context grounding — workspace path, conversation history, specific file references, structured output
  - **Quick (Q)**: Fast expansion — clarifies and adds technical detail without context
- **Context-aware** — reads your session's conversation history and workspace to generate project-specific enhancements
- **Error preservation** — error messages and warnings in your input are preserved verbatim
- **Slash command** — type `/enhance <text>` directly in the composer
- **Uses your session's model** — no separate API key needed
- **Undo support** — Ctrl+Z restores your original prompt

## Installation

### From GitHub (local directory)

1. Clone the repository:
   ```bash
   git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
   ```

2. Open DeepSeek Harness → **Settings** → **Plugins** → **Add plugin**

3. Select the cloned directory (`dsh-enhance-prompt/`)

4. The plugin activates immediately. Refresh the page if the button doesn't appear.

### From npm (when published)

```bash
# In the DSH plugin manager or via CLI
dsh plugin install @diegosouzacdv/dsh-enhance-prompt
```

## Usage

1. Type your prompt in the composer
2. Click the **✨** button (or press `/enhance <text>`)
3. Review the enhanced prompt — edit if needed
4. Send as usual

### Mode Toggle

Click the **D/Q** button next to ✨ to switch modes:
- **D** (blue glow) = Deep mode with full context
- **Q** (purple glow) = Quick mode without context

## Configuration

Edit the plugin's `config` in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: enhance-prompt
      name: '@local/enhance-prompt'
      config:
        detailLevel: deep        # 'quick' or 'deep' (default: deep)
        provider: ''             # LLM provider override (empty = session default)
        model: ''                # LLM model override (empty = session default)
        includeContext: true     # Include conversation history (deep mode only)
        maxContextMessages: 10   # Max recent messages as context
        systemPrompt: ''         # Override the system prompt (empty = built-in)
```

## How It Works

1. **Client** (browser): Reads the draft text from the Lexical editor via MutationObserver
2. **HTTP**: Sends the text to the Host via `POST /plugin/enhance-prompt`
3. **Host**: Resolves the session's LLM provider/model, builds context (workspace + conversation), streams the enhancement
4. **Client**: Replaces the draft with the enhanced text via `inputActions.setDraft()`

## Production Limits

| Limit | Value |
|-------|-------|
| Max prompt length | 10,000 chars (truncated beyond) |
| Max HTTP body | 100 KB |
| LLM timeout | 120 seconds |
| Rate limit | 1 request per 3 seconds |

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Button doesn't appear | Refresh the page (Ctrl+R). Check that the plugin is enabled in Settings → Plugins |
| "No LLM provider/model configured" | Select a model in the composer's model selector |
| "No active session found" | Open a workspace/session first |
| "Rate limited" | Wait 3 seconds between enhancements |
| "LLM request timed out" | The model took >2 min. Try Quick mode or a faster model |
| "Server returned invalid response" | Check the Host logs for errors. Try again |
| Enhanced text is generic (not project-specific) | Ensure you're in Deep mode (D). Check that the session has conversation history |

## Development

```bash
# The plugin is a linked directory — edits are picked up on reinstall
# Remove and reinstall to apply Host-side changes:
# Plugins → Remove → Add plugin → select directory

# Client-side changes may be picked up by HMR (refresh page if not)
```

## License

[MIT](LICENSE)

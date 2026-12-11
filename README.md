# ✨ Enhance Prompt — DeepSeek Harness Plugin

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.2.0-blue.svg)](CHANGELOG.md)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.2.0-green.svg)](https://github.com/deepseek-ai/deepseek-harness)

AI-powered prompt enhancement for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Transforms your brief prompt into a detailed, technically precise, **context-grounded** prompt before you send it — using the same LLM already configured in your session — and turns it into a **live Task Plan** that tracks the model's progress in real time.

---

## Features

- **✨ One-click enhancement** — neon card button in the composer toolbar (next to Send)
- **📋 Task Plan with live tracking** — every enhancement generates a structured task list; a panel above the composer marks tasks pending → in progress → completed **in real time** as the model works (folds the model's `todo_write` calls from session events)
- **Weighted progress bar** — tasks carry an LLM-estimated effort weight (1–5); progress advances by complexity, not task count
- **Dependency graph chips** — `⇠ T1,T2` chips with indentation; blocked tasks dim until dependencies complete
- **Smart collapse (D/Q)** — Quick: 3–6 macro tasks, collapsed bar; Deep: 5–12 granular tasks, expanded list
- **Export** — download the final task log as Markdown or JSON for audit
- **Two modes** with visual toggle:
  - **Deep (D)** 🔵 — Full context grounding: workspace path, conversation history, specific file references, structured output format, acceptance criteria
  - **Quick (Q)** 🟣 — Fast expansion: clarifies and adds technical detail without context injection
- **Context-aware** — reads your session's conversation history and workspace to generate **project-specific** enhancements (not generic advice)
- **Error preservation** — error messages, warnings, and stack traces in your input are preserved **verbatim** in the enhanced output
- **Slash command** — type `/enhance <text>` directly in the composer
- **Uses your session's model** — no separate API key needed; inherits provider/model from the composer's model selector
- **Undo support** — Ctrl+Z restores your original prompt after enhancement
- **Production hardened** — timeout, rate limiting, body size limits, input sanitization, graceful fallback when the task list is malformed

## UI

The plugin renders a **neon-glow card** in the composer's right toolbar:

```
┌──────────────┐
│  [D]   ✨   │   ← Deep mode: blue neon glow
└──────────────┘

┌──────────────┐
│  [Q]   ✨   │   ← Quick mode: purple neon glow
└──────────────┘
```

- **D/Q button**: toggles between Deep and Quick enhancement modes
- **✨ button**: triggers the enhancement (yellow glowing sparkle icon)
- **Hover**: scale effect + yellow tint on the sparkle
- **Loading**: spinner animation on the sparkle icon
- **Disabled**: dimmed when the composer is empty

## Installation

### Option 1: From GitHub (local directory)

1. Clone the repository:
   ```bash
   git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
   ```

2. Open DeepSeek Harness → **Settings** → **Plugins** → **Add plugin**

3. Select the cloned directory (`dsh-enhance-prompt/`)

4. The plugin activates immediately. **Refresh the page** (Ctrl+R) if the button doesn't appear.

### Option 2: From Plugin Market (Discover tab)

1. Open DeepSeek Harness → **Settings** → **Plugins**
2. Add this index URL:
   ```
   https://raw.githubusercontent.com/diegosouzacdv/dsh-enhance-prompt/master/market-index.json
   ```
3. The plugin appears in the **Discover** tab — click **Install**

### Option 3: From npm (when published)

```bash
dsh plugin install @diegosouzacdv/dsh-enhance-prompt
```

## Usage

1. Type your prompt in the composer (e.g., "procurar bug no mcp")
2. Click the **✨** button (or type `/enhance <text>`)
3. Review the enhanced prompt in the composer — edit if needed
4. Send as usual

### Mode Toggle

Click the **D/Q** button to switch modes:

| Mode | Glow | Behavior | Best for |
|------|------|----------|----------|
| **Deep (D)** | 🔵 Blue | Injects workspace + conversation context, generates structured output with file references | Complex tasks, debugging, investigations |
| **Quick (Q)** | 🟣 Purple | Fast expansion without context injection | Simple clarifications, quick rewrites |

## How It Works

```
┌─────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Browser    │     │   DSH Host       │     │   LLM Provider  │
│  (Client)    │     │  (Web Route)     │     │  (your model)   │
└──────┬──────     └────────┬─────────┘     └────────┬────────┘
       │                     │                        │
       │  1. Read draft      │                        │
       │  (MutationObserver) │                        │
       │                     │                        │
       │  2. POST /plugin/   │                        │
       │     enhance-prompt  │                        │
       │────────────────────>│                        │
       │                     │  3. Resolve agent      │
       │                     │     + model selection  │
       │                     │                        │
       │                     │  4. Build context      │
       │                     │     (workspace + conv) │
       │                     │                        │
       │                     │  5. Stream LLM call    │
       │                     │───────────────────────>│
       │                     │                        │
       │                     │  6. Stream response    │
       │                     │<───────────────────────│
       │                     │                        │
       │  7. JSON response   │                        │
       │<────────────────────│                        │
       │                     │                        │
       │  8. setDraft(text)  │                        │
       │  (replace composer) │                        │
       │                     │                        │
```

### Deep Mode Context Injection

In Deep mode, the plugin injects two context blocks before the user's prompt:

1. **Workspace context**: current working directory, session workspace path
2. **Conversation context**: last N messages (user + assistant) from the session log

The system prompt instructs the LLM to **ground** the enhancement in this context — referencing actual file paths, module names, and code structures instead of generating generic advice.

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
        maxContextMessages: 10   # Max recent messages as context (default: 10)
        systemPrompt: ''         # Override system prompt (empty = built-in)
```

### Config Reference

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `detailLevel` | `string` | `"deep"` | `"deep"` = full context grounding; `"quick"` = fast expansion |
| `provider` | `string` | `""` | LLM provider override (empty = use session's current provider) |
| `model` | `string` | `""` | LLM model override (empty = use session's current model) |
| `includeContext` | `boolean` | `true` | Include conversation + workspace context (deep mode only) |
| `maxContextMessages` | `number` | `10` | Maximum recent messages to include as context |
| `systemPrompt` | `string` | `""` | Custom system prompt (empty = use built-in Deep/Quick prompts) |

## Production Limits & Security

| Protection | Value | Behavior |
|------------|-------|----------|
| Max prompt length | 10,000 chars | Truncated with `…[truncated]` marker |
| Max HTTP body | 100 KB | HTTP 413 response |
| LLM timeout | 120 seconds | Abort with clear error message |
| Rate limiting | 1 req / 3 seconds | "Rate limited" error with wait time |
| Content-Type | `application/json` required | HTTP 415 for wrong type |
| CORS | `Allow-Origin: *`, `POST, OPTIONS` | Preflight handled |
| Input sanitization | Trim + length cap | Empty input rejected |
| No session | HTTP 409 | Clear "open a session first" message |

## Comparison: Enhance Prompt vs ZooCode (RooCode)

| Aspect | ZooCode | This Plugin |
|--------|---------|-------------|
| Enhancement prompt | 1 generic line | 15-rule structured system prompt |
| Context awareness | Optional, last 10 msgs | **Default on**, workspace + conversation |
| Project specificity | Generic (any project) | **Grounded** in actual files, modules, paths |
| Error preservation | Not handled | **Verbatim** preservation in marked block |
| Modes | Single | **Deep** (context) + **Quick** (fast) |
| LLM integration | Separate provider config | Uses **session's current model** |
| Access | Button only | Button + `/enhance` slash command |
| Undo | Ctrl+Z | Ctrl+Z (native Lexical) |

## Architecture

```
enhance-prompt/
├── index.js              # Host: /enhance command + web route + LLM streaming
├── client.js             # Client: neon card UI + MutationObserver + fetch
├── package.json          # Bundle manifest (dsh.bundle + dsh.client)
├── cordis.patch.yml      # Plugin registration in the profile
├── market-index.json     # Plugin Market index (format 1)
├── PUBLISHING.md         # Guide for npm + market publication
├── README.md             # This file
├── CHANGELOG.md          # Version history
├── LICENSE               # MIT
├── .gitignore            # Protection against accidental secret commits
├── icon.svg              # Plugin icon (blue sparkles)
├── locale/
│   ├── en.json           # English metadata + UI labels
│   └── pt.json           # Portuguese metadata + UI labels
└── docs/
    └── DETAIL.md         # Plugin Manager detail page
```

### Host (`index.js`)

- Registers `/enhance` slash command via `ctx.commands`
- Registers `POST /plugin/enhance-prompt` web route via `ctx.webServer`
- Core `enhanceText()` function:
  - Sanitizes input (trim + length cap)
  - Rate limits (3s cooldown)
  - Resolves provider/model from agent's session
  - Builds context (workspace + conversation history)
  - Streams LLM response with 120s timeout
  - Returns enhanced text

### Client (`client.js`)

- Registers React component in `conversation.input.right` slot
- MutationObserver watches the Lexical editor for draft changes
- Reads draft from DOM on button click
- Sends `POST /plugin/enhance-prompt` with text + sessionId + detailLevel
- Resilient JSON parsing (text → parse with error handling)
- Sets enhanced text via `inputActions.setDraft()`

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Button doesn't appear | Refresh page (Ctrl+R). Check plugin is enabled in Settings → Plugins |
| "No LLM provider/model configured" | Select a model in the composer's model selector |
| "No active session found" | Open a workspace/session first |
| "Rate limited" | Wait 3 seconds between enhancements |
| "LLM request timed out" | Model took >2 min. Try Quick mode or a faster model |
| "Server returned invalid response" | Check Host logs. Try again |
| Enhanced text is generic | Ensure Deep mode (D). Check session has conversation history |
| "cannot get required service" | Reinstall the plugin (Remove → Add plugin) |

## Development

```bash
# Clone and install as linked directory
git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
# Then: DSH → Settings → Plugins → Add plugin → select directory

# After editing Host code (index.js):
# Plugins → Remove → Add plugin → select directory

# After editing Client code (client.js):
# Usually picked up by HMR; refresh page if not
```

## Publishing

See [PUBLISHING.md](PUBLISHING.md) for:
- Plugin Market index setup (Discover tab)
- npm publication steps
- Config schema activation (schemastery)

## License

[MIT](LICENSE) © 2026 Diego Souza

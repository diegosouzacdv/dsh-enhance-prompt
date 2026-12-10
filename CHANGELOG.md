# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-10

### Added
- Detail level toggle (D/Q button) — switch between Deep and Quick modes
- Quick mode: fast expansion without context grounding
- Deep mode: full context grounding (workspace + conversation history)
- Per-request detailLevel override via HTTP API
- Neon card UI with mode-colored glow (blue=Deep, purple=Quick)
- Yellow glowing sparkle icon with hover scale effect
- English tooltips for all controls

### Fixed
- `chunk.kind` → `chunk.type` (LLM stream chunks use `.type` property)
- `buildWorkspaceContext` scoping bug (`ctx` was undefined outside `apply()`)
- "cannot get required service in inactive context" — services now captured at activation time
- JSON parsing resilience — reads text first, then parses with error handling
- Error/warning messages now preserved verbatim in enhanced output (Rule 15)

### Security
- HTTP body size limit (100 KB) to prevent DoS
- Content-Type validation (must be `application/json`)
- CORS headers on the web route
- Input sanitization (trim + max length 10,000 chars)
- Rate limiting (1 request per 3 seconds)
- LLM timeout (120 seconds) to prevent infinite hangs

## [1.0.0] - 2026-12-09

### Added
- Initial release
- `/enhance` slash command
- Web route `POST /plugin/enhance-prompt`
- Composer button in `conversation.input.right` slot
- Context-aware enhancement (conversation history + workspace)
- Locale support (en, pt)
- Plugin detail document
- Original sparkle icon

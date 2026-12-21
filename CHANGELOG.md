# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Task Plan "stale" observability + closing nudge** — a `turn/end` whose `reason.kind` is `completed` with pending/in_progress todos now sets `staleAt` + `staleWriteAt` (the last write's `updatedAt`) without changing any status. GET exposes `stale`/`staleAt`; the panel shows a localized "list may be out of date" chip while it is true. A new `todo/write` clears `staleAt`, `staleWriteAt` and `staleNudgedAt`, and increments the monotonic `todoRev` (also in the tree stamp, closing the same-ms collision hole). The model gets one reminder per stale state: via `systemPrompt.context`, or through `agent.inject` for `complete: true` personas; `staleNudgedAt` is the hard once-only gate and new completed turn with pending work re-arms it. No status is auto-completed.

### Changed
- **Task Management prompt now requires closing the list** — `taskManagementBody` and the plugin's `todo_write`-shim description say to call `todo_write` whenever a task changes status and, before the final answer of every turn, to mark finished work completed (never leave finished work in_progress), record blockers truthfully and not resend a truly unchanged list.

### Fixed
- **The LIVE badge no longer pulses for an idle session** — `GET` now exposes `running` from the DSH Agent lifecycle status (`running`/`idle`) and the tree stamp includes it, so the client repaints when the status flips. The header shows the pulsing green `LIVE` badge only while the session is running; a live list from an idle session shows a static neutral `IDLE` (PT `INATIVA`) badge with its own tooltip. `PLAN` is unchanged.

## [1.10.2] - 2026-12-18

### Fixed
- **Corrected npm artifact for the 1.10.1 release** — the npm `1.10.1` tarball was produced from the pre-merge tree (PR #17), so it still carried the old route indentation. `1.10.2` ships the corrected master tree: explicit `auth: 'required'` on `webServer.register`, the original owner-only `peer` check preserved (`peer && peer.principal?.kind !== 'owner'`; a missing peer is intentionally not rejected by the plugin), TC3 unchanged, and the route formatting restored. `engines.dsh` stays `>=0.3.0-rc.3` (an attempt to require the still-unreleased stable `>=0.3.0` was reverted because the installed DSH 0.3.0-rc.3 then refused to load the plugin after restart). No functional change beyond the 1.10.1 scope.

## [1.10.1] - 2026-12-18

### Fixed
- **An enhancement survives a session switch and lands in its origin input** — DSH keys the strict-session input slot by session and remounts it on a switch; the unmount cleanup used to abort the in-flight fetch, so the Host saved the Task Plan but the enhanced prompt was lost when you came back. The request is now tracked per `sessionId` outside the component (`enhanceRuns` / `enhanceInbox` / `enhanceWatchers` in `client.js`): unmount no longer aborts it; the mounted watcher of the origin session consumes the result, otherwise the result waits in an in-memory inbox for that same session's next mount and never crosses to another session. Returning while it is still running reattaches the spinner and Cancel handle; the existing edit confirmation, blocked-phase discard and Ctrl+Z snapshot still apply. Only an explicit Cancel aborts.
- **Explicit host route admission for `/plugin/enhance-prompt` (catalog security notice)** — `webServer.register` now declares `auth: 'required'` explicitly instead of relying on the host default, and `engines.dsh` is now `>=0.3.0-rc.3` (was `^0.3.0-rc.3`) so hosts that ignore `WebRoute.auth` cannot install it. The existing owner check is unchanged (`peer && peer.principal?.kind !== 'owner'`): a missing `peer` is still not rejected by the plugin (TC3 continues to expect the request to reach content-type validation), while a present non-`owner` principal gets 403. The awesome-dsh-plugin disclosure can be removed.

## [1.10.0] - 2026-12-17

### Fixed
- **A ⌫ Clear now stays cleared after a restart** — the session log still held the old `todo/write` snapshots, so the first GET of a fresh host re-imported the deleted plan. DELETE now persists a per-session watermark (`clearedLogs`) for the root and its subagents; reconciliation ignores log entries below it and consumes it on a newer write. A missing watermark (log unreadable at clear time) fails closed, and a stale `todoState` covered by the mark is dropped on load.
- **Clear watermark is now fingerprint-guarded (B3 follow-up)** — a watermark stores a SHA-256 of the exact event prefix it covers; a compacted/rewritten log or an old mark without a digest invalidates it and reconciliation fails closed (with a warning) until a live `todo/write`. An overlapping-writer test on one profile verifies the mark from writer A survives writer B's save and that a restart drops the stale state.
- **A late request finally no longer drops the newer abort controller** — an aborted enhance that settled after a second enhance had started did `abortRef.current = null`; the second request could then no longer be cancelled. The finally now clears the slot only while the controller is still its own.
- **A failed ⌫ Clear keeps the panel and reports the error** — the DELETE is awaited and checked; a non-OK answer or a rejected fetch shows the localized `panel.clearFailed` message (`role="alert"`) plus the HTTP status/reason, keeps the current rows, and does not cancel the plan. A second click while a DELETE is in flight is ignored; the panel hides only after a successful answer.
- **Switching sessions no longer renders the previous session's plan** — the poll effect now resets the snapshot, the dismissed revision and any clear error before the first GET of the new `sessionId`.
- **Ctrl+Z is no longer hijacked from other text fields** — the undo listener now ignores editable fields outside the composer (they keep their native undo), keeps the snapshot intact for blocked shortcuts, and calls `preventDefault()` when it does restore the draft.
- **A1 — flaky lock test (`TC-017..020`) fixed deterministically** — root cause: the test measured `performance.now()` around real fs work and asserted `<120 ms`; under `node --test` file concurrency an event-loop/scheduler stall pushed the uncontended save to 540 ms although the lock loop never waited. The test now counts `Atomics.wait` calls (0 uncontended/stale/EACCES, 20 on a fresh foreign lock), so it no longer depends on wall-clock scheduling.
- **A2 — POST requires an explicit live `sessionId`** — the route no longer falls back to the most recent agent: missing/empty/non-string → 400, unknown while live sessions exist → 404, no live sessions at all → the historical 409. This prevents another session's model/conversation from being used and its plan store from being written under the wrong session. The versioned HTTP/coverage/host tests were updated; raw JSON probes had their byte/chunk boundaries preserved while gaining a `sessionId`.
- **A4 — the two omitted system suites now run in `npm test`** — `system-test.enhance.test.mjs` (217 TCs) and `system-test.taskplan.test.mjs` (231 TCs) were outside every script; `test:system` was added too. The enhance harness now understands a `{ t: 'failure' }` chunk as a thrown stream failure, and the two formerly failing TCs (123/217) pass with the B2 usage fix: `npm run test:system` = 448/448.
- **B1 — `countDirectUserMessages` counts only `user/message`** — it previously counted any session event without `source.kind` (`todo/write`, `tool/call`, `turn/start`), which could make an unsent plan look sent and turn a v1.8.2 supersede into a merge. Regression covers interleaved non-user events.
- **B2 — an empty model response is counted in usage** — `enhanceText` threw "The model returned an empty response." before `addUsage`; a billed call with no text (refusal/content filter/malformed stream) stayed invisible. Both reported and unreported usage are now counted exactly once.
- **B4 — all visible UI copy goes through the served dictionaries** — `uiText`/`uiTemplate` localize titles, aria labels, confirms, errors, warnings and row hints; embedded English fallbacks remain. Removed four dead `ui` keys (`button.tooltip`, `error.empty`, `error.failed`, `error.noModel`) and added matching en/pt keys for every new string (`panel.clearFailed` stays). A Portuguese full-dictionary test covers the card and the panel; internal ids (`clear`, `toggle`, …) stay as stable aria-label selectors. 59 legacy TCs (68 regex expectations) in `system-test.client.test.mjs` now match the English fallback.
- **B5 — supported DSH/Node ranges declared** — `engines.dsh: "^0.3.0-rc.3"` (the live runtime read with `cordis_inspect Runtime.getVersion`) and `engines.node: ">=20.3"`; requirements documented and the TECHNICAL header updated from 1.6.2 / DSH 44.7.0.
- **B6 — swallowed bookkeeping failures are logged** — `catch {}` in the session/event handler, the workspace and conversation context builders and the auto-plan scheduler now `console.warn` with the event type/session and cause, keeping the same fail-safe behavior (four-path regression).
- **B7 — release/publish guard and accurate docs** — added `scripts/release-guard.cjs` and `prepublishOnly: npm run coverage && node scripts/release-guard.cjs`; it refuses protected branches (`master`/`main`/`develop`/`staging`), a dirty tree and a package version with no `## [x.y.z]` CHANGELOG heading. `release` now pushes `--follow-tags`; README/README.pt/PUBLISHING no longer claim an automatic patch bump (use `npm version` first). Unit-tested.
- **C2 — reconciliation retries after a transient log read** — `reconcileFromLog` no longer marks a session as reconciled before `snapshotEvents()` succeeds; a first-GET cold-log throw retries on the next GET. A consumed clear watermark marks the session reconciled only after a live write so a stale pre-clear log cannot overwrite it.
- **C3 — in-flight auto plans abort on dispose** — `scheduleAutoPlan` receives a lifetime `AbortSignal`; dispose aborts it and suppresses the disposed-instance warning, so a gated auto plan resolved after unload cannot call `storePlan`/`saveStateNow` (regression with a controllable stream).
- **C4 — panel polling is gated** — no `setInterval` while Task Plan is OFF or the host reports `panel: off`; polling pauses on `document.hidden` via `visibilitychange`, resumes with an immediate poll, and cleans up the listener. Regression covers hidden/visible, toggle OFF/ON and panel-off.
- **C8 — dead code and misleading shim diagnostics** — removed the unused `looseDepth` compose field, `shimDiag.shown` is now `shimShownFor.size` (not a counter incremented on every `turn/start`), and malformed dsh-tools exports record `unexpected exports from the <source> dsh-tools` instead of the string `"null"` in `peerError`.
- **Panel hover legends for the header stats and badges** — the action buttons already had a localized `title` (toggle, layout, clear, export-md, export-json, close, the resize handles and the composer-card buttons). The header row (expand/collapse), the LIVE/PLAN badges, the progress bar and the numeric stats label (`2/8+1 · 21% · ~380m`) now carry a legend too: `panel.statsTitle`, `panel.liveTitle`, `panel.planTitle` in en/pt. Stable `aria-label` ids (`toggle`, `clear`, `export-md`, …) are unchanged.
- **Another process's saved state shows on the next GET** — a GET now re-reads the shared profile file (`syncStateFromDisk`) before composing the panel and adopts newer `todoState`, `clearedLogs`, `subagentLinks`, `usageStats` and missing `taskPlanPrefs` entries by their own stamps. A state newer than a local Clear mark supersedes it (the other instance carried the session past the Clear); ids forgotten without a mark stay forgotten, and a malformed file only warns and never fails the GET. Tests cover a newer write from a second instance, the real child OS process's write being read by the still-running parent, Clear propagation and a newer write ending that Clear.
- **`repository.url` in the npm-normalized form** — package.json now uses `git+https://github.com/diegosouzacdv/dsh-enhance-prompt.git`, so `npm publish --dry-run` no longer prints the `npm pkg fix` normalization warning.

### Added
- **A3 — CI workflow** (`.github/workflows/ci.yml`): Node 24, `npm test` (unit + all system suites) and `npm run coverage` on push, pull request and manual dispatch, read-only token and concurrency cancellation.
- **CI workflow validated on Linux** — the workflow's exact commands ran under WSL Ubuntu with Node 24.22.3: `npm test` 1574/1574 and `npm run coverage` at 100% for `index.js` and `client.js`. That run found the one Windows-only assertion (`bundleToolSpecifiers` expected backslashes); it now derives its path from the current platform. On GitHub the CI then passed on push (run 50182755862) and on PR #12 (run 50183168472); PR #12 was merged into master.
- **A1/B3/B4/B7 tests** — deterministic lock-wait counters, SHA-256 watermark guard, overlapping writers, en/pt key parity and usage, Portuguese UI dictionary, release-guard cases; `npm test` now also runs both large generated system suites.
- **B3-guard pre-digest mark test** — a state file seeded with a `clearedLogs` entry without `digest` (old mark) makes the first GET fail closed with `clear watermark invalidated by a rewritten session log`, and a live `todo/write` recovers the list.
- **B3-multiprocess real OS-process test** — `test/helpers/state-child.mjs` is spawned with `spawnSync` as a child `node` process on the same profile: it applies the plugin, folds a `todo/write` for its own session and disposes. The test asserts a distinct pid, the child entry on disk, the parent's next save merging both sessions without loss, and a fresh `apply` reading both.
- **B3-guard DSH compaction shape test** — appends `compaction/start`, a log-only `compaction/summary`, a `user/message` checkpoint with `surfaceOp: { op: 'replace' }` and `compaction/end` after a Clear; the raw prefix still matches the digest (DSH compaction does not rewrite the log), and a later `todo/write` is accepted at the watermark boundary.

### Changed / Contract
- `POST /plugin/enhance-prompt` now **requires** `sessionId`: missing/invalid → 400, unknown with live sessions → 404, no live sessions at all → 409. This is an intentional tightening of the route contract described above; there is no fallback to the most recent agent anymore.
- The served `ui` dictionaries changed: the four dead keys above were removed and ~40 keys were added for the now-localized UI (same key set in en and pt; `panel.clearFailed` preserved). Internal aria-label ids remain stable.
- `package.json` gains `engines` (`dsh: ^0.3.0-rc.3`, `node: >=20.3`), `test:system`, and `prepublishOnly`; `release` pushes with `--follow-tags`.
- No exported function signature changed (`apply`, `bundleToolSpecifiers`, `loadDshTools`, `inject` unchanged). `shimDiag.shown` now means the number of agents shown the shim; `peerError` is a real message for malformed exports.

### Known limitations
- **Log rewriting:** DSH's own compaction is append-only on the raw log (see the compaction-shape test), so its SHA-256 prefix guard stays valid there. A log rewritten/truncated from outside the host still fails closed with a warning (no resurrection) and needs a live `todo/write`; a destroyed list cannot be reconstructed. The digest requires the log events to be JSON-serializable.
- **Multi-process:** the lock/`mergeWithDisk` path is tested with two overlapping `apply` instances on the same state file and with a real second OS process. Each GET re-reads the shared file and adopts newer stamps, so an already-saved write from another process shows on the next poll without a restart (tested with the real child OS process and by a live Clear/revive pair). There is no push channel: an unsaved change waits for its save, and toggle preferences carry no timestamp (a disk value is adopted only when this instance has none). At most one poll interval (1.5 s) of lag.
- **System-test generator:** the stale ignored `.agents/system-test/` generator was deleted during this release. It would have reintroduced the old optimistic Clear expectations (TC-085/149/151/169) and the old Portuguese fallback texts replaced in B4; the versioned test is the authoritative copy.
- Polling now stops while hidden; a session opened in a hidden tab shows data only after it becomes visible (an immediate poll then runs). Internal aria-label ids remain English/stable selectors while their visible titles are localized.
- **Coverage scope:** `npm run coverage` measures the unit/persistence/http suites only (`index.js` and `client.js` stay at 100% lines/branches/functions); the two large generated suites — enhance (217 TCs) and taskplan (231 TCs) — run in `npm test` and `npm run test:system`, not in the coverage command. `prepublishOnly` runs `npm run coverage` (647/647) and `node scripts/release-guard.cjs` (OK) before every publish; a dry-run first validated the hook (npm then stopped on the already-published 1.9.0), and the 1.10.0 release ran it live.

## [1.9.0] - 2026-12-17

### Added
- **DSH's own `todo_write` card is hidden while the Task Plan panel is on** — every `todo_write` call made DSH draw a checklist card in the conversation, a second and poorer copy of what the panel shows (no progress, sub-tasks or usage), and neither DSH's todo tool nor its tool UI has an option to hide it. The plugin now shadows it: `tool.call.toolview` is a keyed slot where entries for the same key coexist by `priority` and the lowest live one renders, so a view registered under the shipped one (`priority: -1`) replaces it, and dropping the registration puts DSH's card back — the card follows the Task Plan toggle at once, with no reload. It is hidden only while the panel can replace it: the new option `hideNativeTodoCard: false` keeps the card, and `panel: off` keeps it too. The option reaches the Client with the plugin row config and, as a safety net, on every GET answer (`hideNativeTodoCard`, next to `panel`). Should another plugin already shadow `todo_write` at the same priority, the slots service refuses the registration naming the occupant: the plugin warns once on the console and leaves the native card alone (BR-159)

### Docs
- README (en/pt) and DETAIL: the `hideNativeTodoCard` option and what the ✓ toggle now does to DSH's card
- TECHNICAL: the keyed-slot shadow (priority rule, same-priority error), the Client-side option flow, the GET options and a new pitfall
- `cordis.patch.yml`: the two UI options in the config comment

### Tests
- 9 new tests — 4 Client scenarios (the shadow registered under the shipped view and dropped/restored by the toggle without a reload; `hideNativeTodoCard: false`, `panel: off` and a Task Plan that starts off; the GET payload correcting the options; a refused registration reported once), 1 host test (the option on every GET shape) and 4 system-test TCs (BR-159: happy, fail, boundary, invalid). `npm test` now runs 1095 tests; `npm run coverage` keeps **100% lines/branches/functions** for `index.js` and `client.js`

## [1.8.2] - 2026-12-17

### Fixed
- **A ✨ repeated before sending no longer stacks a second plan** — clicking ✨ twice (or enhancing the same draft again) stored a second plan beside the first: the merge dedupes by exact content, so the model's re-phrased tasks never collided and the first plan's tasks stayed pending forever, although the model had only been told about the second list. A manual enhance now **supersedes** the tasks added by the manual enhance before it in the same session as long as no prompt was sent in between (counted from the durable session log; injected messages do not count). The plan keeps its id (same plan, re-rolled), the model's own todos and earlier plans stay, and once the enhanced prompt is sent the documented merge applies as before. Without `session.snapshotEvents()` or with an unreadable log the behavior is the plain merge, with the cause logged
- **`market-index.json` is accepted by the DSH Plugin Market again** — the market validates the whole document before listing anything, and the index shipped `metadata.sortKeys.popularity` without the required direction, so every read failed with `$.metadata.sortKeys.popularity.order must be "asc" or "desc"` and the plugin never showed up in Discover. The key now declares `"order": "desc"`; the file was re-validated with the installed DSH validator (`parseMarketIndex`), and `npm test` asserts the format-1 rules offline so it cannot regress silently

### Docs
- README (en/pt) and DETAIL: the new merge-semantics row; TECHNICAL: the supersede rule, the `lastManual` state field and a new pitfall
- README (en/pt), TECHNICAL and the package `cordis.patch.yml`: why the `shimOnly` preset row stays a manual profile step — a patch entry with an `id` replaces the row's whole `config`, so a bundle cannot append to a shipped preset without freezing its plugin list
- PUBLISHING: the format-1 rules the market enforces on `market-index.json` and how to run DSH's own validator
- PUBLISHING: a catalog section — the community `awesome-dsh-plugin` list, its entry file kept in `.github/catalog/` and the submission checklist

### Tests
- 7 new tests — 5 host scenarios (second ✨ without sending replaces the plan, a sent prompt keeps the merge, injected messages do not count as sending, only the unsent plan is dropped, the decision survives a host restart and degrades to merge without a log), 1 coverage test (unreadable log keeps the merge and warns) and 1 host test that checks `market-index.json` against the format-1 rules. `npm test` now runs 1086 tests; `npm run coverage` keeps **100% lines/branches/functions** for `index.js` and `client.js`

## [1.8.1] - 2026-12-16

### Fixed
- **Task Plan tracking now works for real in presets without tools** — v1.8.0 shipped the mechanism; live testing exposed three deployment blockers, all fixed here:
  - **Peer resolution from the running app bundle**: `loadDshTools()` now tries absolute `file:` URLs into `<exe dir>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools` **first** (the layout every desktop install has — the host itself loads from the asar) and falls back to the bare `@deepseek-ai/dsh-tools` specifier (unit tests, hosts that reroute imports). Two facts made the bare specifier alone unworkable in production: npm's public peer package does not expose `./pipeline` (only the bundle's 0.3.0 build does), and a junction-linked plugin resolves imports by *realpath* — walking up from the real directory, where there is no `node_modules`
  - **The shim mounts in the agent-preset scope**: `ctx.tools` only exists inside a preset's scope, so the root instance never saw the service it registered against. The plugin's preset row now runs a `shimOnly` composition that mounts just the `todo_write` registry (no commands, route or listeners — the root row keeps the ✨ card, the panel and `/enhance`); both instances share the state file and the session log, and the preset's own tool still shadows the shim, so standard sessions are untouched
  - **Boot timing**: Cordis only starts a plugin once every service in its static `inject` resolves, and the preset row must not declare `tools` there (the root instance would wait forever) — so the preset instance waits for the service with `ctx.inject(['tools'], …)`, the same runtime contract `dsh-tool-fs` uses for `attachments`: the callback runs synchronously when the service already exists, otherwise when it arrives; `dispose` cancels the pending wait

### Added
- **Mount diagnostics**: each instance writes a snapshot file on mount — `enhance-prompt-shim-diag.json` (root) and `enhance-prompt-shim-diag-preset.json` (preset) in the profile folder — recording `peer`, `peerError`, `peerSource` (`bundle` | `bare` | `none`), `toolsService`, `registered`, `shown` and `knownAgents`. Support answer to "why is the panel not tracking?": read the profile folder; `peer: true` + `registered: true` is healthy

### Docs
- README (en/pt): recipe to enable Task Plan tracking in presets that mount no `dsh-tool-todo` (e.g. `minimal`) via one `shimOnly` row in the profile patch; TECHNICAL: preset-scope and boot-timing mechanics plus three new pitfalls (junction realpath, preset scope, inject timing)

### Tests
- 7 new host tests (`shimOnly` mounts only the `todo_write` shim, waits without `ctx.tools`, mounts once the tools service arrives and syncs pre-existing agents, disposal cancels the pending wait; three mount-diagnostics tests — written, missing tools service, unwritable profile dir) and 5 coverage tests (bundle specifiers, bundle-first resolution, bundle-miss fallback to the bare peer, turn/start re-sync without an agents service, throwing cancel wait). `npm test` now runs 1079 tests; `npm run coverage` keeps **100% lines/branches/functions** for `index.js` and `client.js`

## [1.8.0] - 2026-12-16

### Added
- **Task Plan tracking in any preset**: presets that mount no `@deepseek-ai/dsh-tool-todo` (e.g. `minimal`) now get a plugin-provided `todo_write` — same name, schema, description, `todo/write` event and model result as DSH's own tool — built with `defineTool` from the new **optional peer** `@deepseek-ai/dsh-tools` and offered through an `AgentToolRegistry` included once in `ctx.tools`. A session only sees it when its own preset layer does not provide `todo_write` (the preset's own tool shadows an inherited one, so standard sessions are untouched); the per-agent decision is (re)evaluated on `agent/created` and at every `turn/start` — before the turn's tools are captured — so a preset switch on a blank session flips the shim in both directions. Invalid lists are rejected with the same value rules as dsh-tool-todo (trimmed, non-empty, unique content) and a call without an owning agent answers `ToolContextUnavailableError`, before anything is written
- **Plan delivery by inbox under a complete persona**: sessions whose latest `system/message` carries `source.complete === true` (the persona replaced the whole prompt, so every dynamic context is dropped) now receive the pending plan tasks as an injected user message (`agent.inject`, source kind `enhance-prompt:task-plan`, notice form) — once per plan revision, until the model's `todo_write` acknowledges them. The injected message never triggers an auto plan; after a host restart the complete mode is read once from the session log. Standard personas keep the dynamic prompt context and manual enhances keep the instructions inside the prompt itself
- **Graceful degradation**: where `@deepseek-ai/dsh-tools` is absent (older hosts, bare runs), `loadDshTools()` resolves `null` and the plugin loads exactly as before — committed `todo/write` tracking only. The package is declared as an optional peer dependency, which the DSH resolver requires in order to route it for linked plugins

### Tests
- Loader-hook shims for the DSH tool peers (`test/shims/`, wired into `test` and `coverage` via `--import ./test/shims/register.mjs`): scenario tests for the shim (per-agent visibility, preset shadowing, `turn/start` resync, execution and validation) and the inbox delivery (complete persona, once per revision, log read after restart, no injection for standard sessions or toggle off, no-`ctx.tools` fallback); coverage tests for every guard branch (failing `tools.get`/`include`, no `get`, throwing getter, `set` failure, log read failure, inject failure with retry, no pending plan, agent without `inject`, malformed peer exports, singular summary). `npm test` now runs 1067 tests; `npm run coverage` keeps **100% lines/branches/functions** for `index.js` and `client.js`

## [1.7.0] - 2026-12-16

### Added
- **Resizable floating panels**: in the four side layouts (`right-bottom`, `right-top`, `left-top`, `left-bottom`) the user can now drag the **corner** (width + height) or the **free edges** (vertical edge = width, horizontal edge = height) to resize the Task Plan panel. The anchors stay in the corners, so the panel only ever grows inward; only the edges that actually move get a handle (in `right-bottom` those are the left and top edges, and the corner sits top-left). The size is **clamped to the viewport** (width 220–`vw−28`, height 160–`vh−70`), so a panel can never go off-screen
- **The size is remembered**: one size shared by the four floating layouts, saved to `localStorage` as `dsh-enhance-prompt-task-size` on `pointerup` (not on every move), restored on the next mount; a corrupt or missing entry falls back to the default, and a throwing storage never breaks the drag. A **double-click on any handle** restores the default size (310 × `min(64vh, 560px)`)
- Regression test (`test/client.test.mjs`): handles present only in the side layouts and on the free edges; corner/edge drags with the right axis, direction and clamps; persistence on `pointerup`; reset on double-click; restoration in every side layout; corrupt/throwing storage

## [1.6.5] - 2026-12-16

Fix cycle from the live v1.6.4 check of the Task Plan panel (branch `fix/task-panel-side-layout-header-overflow`).

### Fixed
- **Side layouts clipped the panel header**: in `right-bottom`, `right-top`, `left-top` and `left-bottom` the panel is a fixed 310px-wide, `overflow: hidden` card, but the header was a `nowrap` flex row holding the title, mode, toggle, progress bar, counters and five buttons — every one `flexShrink: 0`. The trailing controls (layout, ⌫, MD, `{}`, ×) were cut off, so the user lost the only way back to the bottom layout. The header now **wraps** in the four floating layouts (`flex-wrap: wrap` + 6px `row-gap`); the bottom layout keeps its single row (live check, item g)
- **Wrapped header line stuck to the left**: with the header wrapping, the second line (counters, `⚡` and the buttons) hugged the left edge of the side card. The side layouts now centre it (`justify-content: center`); the first row is unaffected because the progress bar (`flex: 1`) already fills it, and the bottom layout keeps its title on the left
- **The panel swallowed poll failures silently**: a non-2xx answer from the GET route was parsed as JSON, and its `{"error": …}` body (no `planId`) was taken for "no plan" — **hiding the panel**; a rejected fetch only kept the last snapshot with nothing in the console. The poll now reports `HTTP <status> <body>` / the rejection / a malformed body on the console (`[enhance-prompt] Task Plan poll …`), keeps the last state and the `since` stamp, and recovers on the next good answer
- **The GET route could answer 500** (a bare `{ error }` from the route-level catch) and froze the live panel on a stale `0/6` snapshot; the cause was swallowed twice (`lastTodoWriteFromLog` and `reconcileFromLog` had bare `catch {}`). The GET path is now self-contained: any unexpected throw is **logged with its stack** and answered with a usable **200** (empty plan), and a failing session-log read (cold/half-restored session right after a host restart) logs its message instead of vanishing

### Added
- Regression tests: header wraps in the four side layouts and stays `nowrap` in `bottom` (`test/client.test.mjs`); a 500 / rejected fetch / malformed body keeps the panel, warns once per failing poll and recovers (`test/client.test.mjs`); a throwing `snapshotEvents()` and a malformed `session` query still answer 200 with the cause logged (`test/host.test.mjs`)

## [1.6.4] - 2026-12-15

Client UI and packaging verified rule by rule by a full system-test cycle (skill `system-test` 1.2.0, 2026-12-15): 43 rules, 473 declarative browser tests, 16/16 mutation tests killed — plus the docs/test fixes found by the previous cycle.

### Fixed
- **Docs disagreed with the code on the auto-plan length floor**: `autoPlan: always` plans **every** direct prompt (no length floor — the "8+ chars" claim was wrong); the `smart` filter floor is `autoPlanMinChars` (default **40**, minimum 8 — not 8). Updated `README.md`, `README.pt.md` and `docs/TECHNICAL.md` (event table and limits table)
- **Panel footer without a measurable composer card** stretched to `90%` of nothing and deformed the panel: the fallback is now **100%** of the dock width (BR-135)
- **The "response cut by the output cap" hint vanished after 5 s**, like error bubbles: it now **persists until the next ✨ call** (error messages keep the 5 s auto-clear) (BR-147)

### Added
- Regression assertions for the documented slot `inject` session-identity hook of the composer card (`client.js`): `client.js` is back to **100% lines/branches/functions** in `npm run coverage` (suite now at 104 tests)
- **Undo for ✨**: the pre-enhance draft is snapshotted and a `document` keydown listener restores it — **Ctrl+Z** (or **Cmd+Z**) brings back your original prompt after the enhancement (one-shot; the next ✨ replaces the snapshot; works when the client drives the editor via `useInput` — no undo in the DOM-fallback mode). `README.md`/`docs/DETAIL.md` already promised it — now it is real (BR-154)
- **Localized UI strings**: the host serves `ui: { en, pt }` (read from the shipped locale files) on every GET response — the Task Plan panel applies it from the poll payload and the ✨ card fetches `GET ?ui=1` once per mount; the locale is picked by `navigator.language` (`pt*` → pt), with the embedded strings as fallback; `locale/*.json` gained `spark.tooltip` and `panel.title` (BR-156)
- **Declarative system-test suite for the client** (`test/system-test.client.test.mjs`, 473 TCs, part of `npm test`): every slot, preference, poll, render and enhance path probed in a `vm` with a fake React/DOM; mutation proof 16/16 killed; `README.pt.md`, `docs/TECHNICAL.md` and `docs/DETAIL.md` synced

## [1.6.3] - 2026-12-11

Published to npm without changelog notes (docs/test state between 1.6.2 and the system-test cycles). Superseded by 1.6.4.

## [1.6.2] - 2026-12-12

Persistence hardening and full test coverage.

### Fixed
- **Last `todo/write` lost on a hard kill**: the debounced (500 ms) save left a window where an app kill dropped the model's latest list. `todo/write` and stored plans are now flushed immediately (usage counters and toggle preferences keep the debounce and are flushed on unload)
- **Silent persistence failure on a fresh profile**: when `<profile>/` did not exist the save failed without a trace and nothing was ever stored. The directory is now created (`mkdirSync` recursive)
- **Several instances on one profile overwrote each other** (last writer won): each save now merges with the file (newer entry wins, entries past retention dropped, ids cleared on purpose are not re-imported, toggle preferences from the file are kept) and the temp file name is unique per process
- **Read-merge-write race between processes**: the merge runs under a lock file (`enhance-prompt-state.json.lock`, created atomically with `O_EXCL`; 20 attempts x 10 ms; a lock older than 5 s is taken over; if it cannot be obtained the save proceeds unlocked instead of being lost). A test with two real processes writing 80 sessions loses none

### Added
- `test/coverage.test.mjs` (branch, limit and failure paths) and `test/client.test.mjs` (`client.js` in a `vm` with a mini React, fake DOM, timers and fetch): **100% lines, branches and functions** of `index.js` and `client.js` (100 tests). `npm run coverage` prints the table
- A few provably unreachable defensive guards carry an inline `/* node:coverage ignore next */` note with the reason (comments only, no logic change)

## [1.6.1] - 2026-12-12

General bug-hunt round (code re-read, fuzzing of the host with malformed LLM output and events, 10k-row performance probe).

### Fixed
- **LLM errors were swallowed**: the DSH 44 `finish` chunk carries the failure in `reason.failure`; real provider errors (invalid key, context window…) showed up as "empty response". They are now reported, and failed or cancelled calls are still counted in the usage counter
- **Truncated replies**: with the output cap, a reply cut inside `<task_list>` leaked half a JSON block into the draft. Every block (and any dangling one) is now stripped, task text never carries the protocol tags, a reply with only a task list is an explicit error, and `truncated` is returned and shown as a hint
- **⌫ came back**: clearing the plan was undone by the next poll (reconciliation re-read the log). It stays cleared until the model writes a new list
- **Plans appended to a finished plan never reached the model**: instructions are now tracked per session (`dueTasks`) and delivered until the model's next `todo_write`
- **✨ overwrote edits made while waiting**: the client confirms when the draft changed, discards the result when the message was already sent or locked
- Smart auto plan: an instruction that merely starts with "ok"/"pode"/"continue" is no longer a confirmation (acknowledgements are ≤ 8 words); an auto-injected `Debug:` item no longer blocks planning; a never-started plan stops blocking after 30 minutes
- The `⚡` counter no longer goes stale behind `since=<stamp>`; malformed POST bodies (`null`, `[]`, `{"text":5}`) get `400` instead of `500`; `PATCH` has the 100 KB cap

### Added
- 8 more host tests (34 total)

## [1.6.0] - 2026-12-12

Cost, cancellation and security audit of the enhance flow against the DSH 44.7.0 source.

### Cost (token usage)
- **Smart auto plan** (`autoPlan: smart`, default): only substantial direct prompts (40+ chars), never confirmations or slash commands, never while a plan is running or waiting; one call at a time per session and a 30/hour cap (`autoPlanMaxPerHour`). `always` and `off` are available
- **Plan-only auto calls**: a dedicated planner prompt (no rewritten prompt is generated), Quick context by default and a small output cap — about 0.5–0.6k tokens (≈0.35k in + ≈0.2k out) instead of ~4.6k per message
- **Lowest reasoning effort + output cap** on every plugin call, resolved with `llm.prepareCall` and the model's own metadata (`reasoningEffort`, `maxOutputTokens`, `autoPlanMaxOutputTokens`, `temperature`); falls back to a plain stream when the controls are rejected
- Budgeted Deep context (`maxContextChars`, default 4,000; user messages 600 chars, assistant 300), smaller default plans (3–5 / 5–8 tasks) and `todo_write` guidance that asks for batched updates
- **Usage tracking**: the provider `usage` chunk is read; `usage`/`usageTotals` in the response, per-session counters (persisted) and a `⚡` chip in the panel header. These calls are not counted by DSH's session token meter, which only reads `assistant/message`
- `autoPlanProvider`/`autoPlanModel` to run auto plans on a cheaper route

### Fixed
- **Cancel really cancels**: closing the response aborts the LLM call (`AbortSignal.any` of client, timeout and caller); no tokens are burned after a cancel
- **`/enhance` timeout**: the 120 s timeout was ignored whenever the command passed its own signal
- **Rate limit** counts from the last successful call; one manual enhancement per session at a time
- Overlapping auto plans for the same session (cooldown was shorter than the call)
- The draft is read through `useInput` (semantic text, `phase`, reference chips) with the DOM only as fallback; the button is disabled while the editor is read-only and asks before converting `@` chips to plain text
- `taskPlanPrefs` is bounded

### Security
- Owner-only route (`403` for any other principal kind) and no CORS headers (same-origin route with `auth: required`)

### Added
- `panel: off` option; single documented `system` field for the one-shot call; 26 host tests

## [1.5.0] - 2026-12-12

Audit against the DeepSeek Harness docs and the installed DSH 44.7.0 source.

### Fixed
- **Rejected lists no longer show up**: `tool/call` is log-only and committed *before* `todo_write` validates its input; the panel now follows only the committed `todo/write` snapshot
- **Auto-correction actually fires**: failures are read from `tool/result` (`message.isError` / `error.code`), not `tool/call`; cancellations, policy denials and `todo_write` validation errors are ignored
- **Cleared lists**: `todo_write` with `[]` hides the panel and drops the plan (it used to show the old plan, all pending)
- **⌫ really stops the agent**: `agent.cancel({ kind: 'user' })` (+ `ctx.subagents.interrupt` for subagents); `agent.stop()`/`interrupt()` never existed
- **Deep context works**: conversation comes from `session.deriveMessages()` (fallback `snapshotEvents()`); `session.events`/`log`/`readEvents()` do not exist. Injected context is skipped and the response reports `context`
- **Auto plan ignores injected messages**: only `user/message` with `source.kind === 'user'` triggers a plan
- **Dependency chips stay correct** when ids collide on re-planning (`dependsOn` is remapped); duplicate task texts are dropped (the `todo_write` tool rejects duplicates) and dependencies only point to earlier tasks

### Added
- **Subagent hierarchy**: a subagent's tasks are sub-tasks of the parent's active task, recursively, up to 10,000 levels/rows (`subagent/start`)
- **Limits raised to 10,000** tasks per plan / live list / composed tree (was 40 / 60); the panel renders a 400-row window and polls with `since=<stamp>`
- **Sticky plan↔todo matching**: exact, then fuzzy one-to-one; the link (`planTaskId`) is persisted
- **Auto plan reaches the model** through `ctx.systemPrompt.context` (durable, cache-safe) instead of leaving the panel stuck on `PLAN`
- **Reconciliation with the session log** on the first panel request of each session
- Host tests (`npm test`, fake Cordis context)

### Changed
- Top-level session limit raised from 50 to 200; subagent sessions are not counted and leave with their root

## [1.4.1] - 2026-12-11

### Added
- **Durable Task Plan persistence**: plans, live statuses, and the per-session toggle preference are saved to `<profile>/enhance-prompt-state.json` (debounced atomic writes, flushed on unload, 7-day retention, versioned schema) — closing the app no longer loses your tasks; they come back exactly where they stopped

## [1.4.0] - 2026-12-11

### Added
- **Auto Task Plan on every prompt**: with the Task Plan toggle ON, sending ANY prompt in the session auto-generates a task plan in the background (host listens to `user/message` events; 5s cooldown per session; fire-and-forget, never surfaces errors). The client reports the toggle preference per session via `PATCH /plugin/enhance-prompt`
- Enhance click still works as before (and merges into the auto plan)

### Changed
- **Theme tokens everywhere**: every color in the client now uses DSH theme tokens (`--dsw-alias-brand-primary`, `state-success/warn/error/idle`, `bg-layer-1/overlay`, `label-primary/secondary`, `border-l1/l2`) with `color-mix()` for glows/opacity — the plugin follows the applied theme (light/dark) with zero hardcoded colors

## [1.3.0] - 2026-12-11

### Added
- **Auto-correction / dynamic branching**: the host now watches `tool/call` events with error markers (`isError`, `status:'error'`, `result.error`) and `agent/error` events; when a session has an active plan, it auto-injects pending `Debug: ...` tasks (orange, `auto` chip, capped at 3 per plan, deduplicated)
- **Time estimates**: the LLM now returns `estimate` (minutes, 1–480) per task; the panel shows `~Xm` per task and `~Ym` total in the header; exports include estimates
- **Task-symbol toggle**: the Task Plan on/off button in the neon card now uses a real checklist/task glyph (green when ON)

### Improved (from official DSH docs: todo subsystem, system-prompt, context, hooks)
- Live tracking now folds the authoritative `todo/write` snapshot event in addition to `tool/call` (instant mirror), per the `@deepseek-ai/dsh-tool-todo` contract
- Task Management instructions now state the whole-list-replacement contract explicitly and the safe single-`in_progress` discipline

## [1.2.2] - 2026-12-11

### Added
- **Task Plan toggle in the neon card** (checklist button right of the ✨): ON (green) = enhancements generate/merge the live task list; OFF (gray) = classic enhance-only behavior, panel hidden. Persisted in localStorage
- **Clear-all button (`⌫`)** in the panel header: cancels the whole development plan server-side (`DELETE /plugin/enhance-prompt`) — the only way tasks get wiped; enhancing now always merges/updates existing tasks instead of replacing them

### Fixed
- **Panel width/position**: the Task Plan now renders as its own full-width row below the composer info row (same width as the prompt input), instead of being squeezed beside the stats row — the dock is forced to wrap and the panel takes `order: 99; width: 100%`

## [1.2.1] - 2026-12-11

### Fixed
- **Per-session isolation**: `GET /plugin/enhance-prompt` no longer falls back to the most recent plan — a session only ever sees its own Task Plan (the panel entry now receives the exact `sessionId` via the slot's `inject` hook)
- **Merge instead of replace**: enhancing again while a plan exists ADDS the new tasks (dedup by content) instead of wiping the plan; live `todo_write` todos accumulate new pending tasks; only the model's own `todo_write` updates can remove tasks

### Changed
- **Compact panel**: smaller rows/icons/paddings (the 1.2.0 panel was too large)
- **Panel position selector** (button in the header, persisted in localStorage): horizontal below the prompt input (same width, in `conversation.composer.dock`) or vertical floating on left/right × top/bottom (portaled to `document.body`)
- Side layouts auto-expand; bottom layout keeps the D/Q smart collapse

## [1.2.0] - 2026-12-10

### Added — Task Plan (live todo tracking, inspired by Roo/Zoo Code's Task Todo List, and beyond)
- Every enhancement now also generates a structured task list (`<task_list>` JSON block, parsed and stripped host-side)
- **Live tracking**: the enhanced prompt instructs the executing model to maintain the list via DSH's built-in `todo_write`; the host folds every `todo_write` call from `session/event` (`tool/call`) into per-session state, and the panel updates pending → in_progress → completed in real time (1.5 s poll over `GET /plugin/enhance-prompt`)
- **Task Plan panel** above the composer (`conversation.input.dock` slot): neon card matching the D/Q mode color, LIVE/PLANNED badge, per-task status icons (pulsing yellow in-progress, glowing green completed)
- **Weighted progress bar**: each task carries an LLM-estimated effort weight (1–5); the bar advances by complexity, not task count
- **Dependency chips**: `dependsOn` renders as `⇠ T1,T2` chips with indentation; blocked tasks render dimmed until dependencies complete
- **Smart collapse**: Quick mode → 3–6 macro tasks, panel collapsed to the bar; Deep mode → 5–12 granular tasks, expanded
- **Export**: MD and JSON buttons download the task log (statuses, weights, dependencies, timestamp) for audit
- `## Task Management` section auto-appended to the enhanced prompt so the model keeps the plan alive with `todo_write`

### Robustness
- Graceful fallback: malformed or missing `<task_list>` → classic enhance-only behavior, UI never breaks
- Event listener is fully wrapped in try/catch — never interferes with the session feed
- Task Plan state map pruned to 50 sessions; cleared on plugin dispose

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

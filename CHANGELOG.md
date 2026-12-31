# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Per-profile default model settings now use the model picker footer, with matching Set default and Follow profile default buttons beside the current default model and thinking-level summary instead of a separate card above the model list. On narrow screens, the two default buttons use equal intrinsic widths and are centered as a compact group, the default model summary gets a full-width line, and confirmation actions stay right-aligned on the next line.

### Fixed

- Creating a session with per-profile default model settings no longer fails with `invalid_params` on canonical gateways: the adapter now maps the legacy `reasoning_effort` option to canonical `reasoning` while preserving the standalone request format.
- Follow profile default now keeps the blue active style after saving a default; only the Set default button enters the gray saved state.

## [0.3.0] - 2026-12-31

### Added

- The model picker now keeps thinking levels visible above a separately scrolling model list, supports favorite-pinned models and per-profile default model/thinking-level settings for new sessions, and offers only the thinking levels declared by the selected model when the gateway provides those capabilities.

## [0.2.11] - 2026-12-27

### Changed

- Opening a session on Hermes 1.0.x canonical gateways is much faster over
  remote tunnels: tapping a session row immediately opens the chat view with a
  loading indicator (plus a row spinner and an in-place error/retry state).
  Sessions now attach with a lightweight message-less resume and fetch a recent
  first page of display history via `session.transcript`; scrolling up loads
  older pages on demand. Reconnects restore only currently viewed chat sessions
  with recent pages instead of re-downloading full transcripts for every
  session ever opened in the process.

### Fixed

- Large session histories no longer stall initial rendering with quadratic
  timeline array copying, and chat bubbles / native Markdown views are memoized
  to reduce redundant re-parsing. Session-list requests now fetch the namespace
  map and own/foreign lists in parallel instead of scanning on every focus.
- Links in chat messages now open in a new browser tab on Web and in the system browser on Windows and macOS, without navigating away from the app.

## [0.2.10] - 2026-12-19

### Fixed

- Assistant messages now render TeX math written as `$...$`, `$$...$$`,
  `\(...\)` or `\[...\]` as vector formulas on mobile, desktop and Web, while
  preserving currency text, code blocks and Markdown source copying.

## [0.2.9] - 2026-12-18

### Added

- Session-list filter category and sort order are now remembered separately
  for each profile.

### Changed

- Session-list sorting now offers four orders: most recent activity (the
  default), least recent activity, newest creation and oldest creation.
  Canonical list requests also ask for picker fields so activity sorting uses
  the gateway's `last_active_at` value.

### Fixed

- Canonical session lists now merge the gateway's live feed with the stored history, so an in-flight session stays visible and openable after leaving it or restarting the app instead of disappearing until the turn finishes.

## [0.2.8] - 2026-12-16

### Changed

- Chat headers now open the existing rename dialog from the session title and
  the model picker from the model subtitle, while keeping the overflow menu.

### Fixed

- Hermes v1.0.x canonical gateways now work for creating and resuming chats:
  the client no longer sends the legacy-only `cols` create parameter or an
  empty title (also rejected by canonical title validation), and it requests
  the display projection so stored assistant text, tool names,
  arguments, results, and edit diffs render instead of blank tool cards.
- Added a connection-level canonical compatibility layer for prompt submission,
  interrupts, approval/clarify responses, usage reads, rename/delete, model and
  reasoning changes, including profile routing and revision/execution fences.
  Image attachments now use the explicit canonical attachment list, so removed
  images cannot be resent by the legacy implicit queue. Legacy gateways keep
  their original wire behavior.
- Session-list loading now shows only the top pull-to-refresh indicator; the
  duplicate blue spinner in the empty-state area has been removed.
- Model picker loading on multiplex canonical gateways now routes
  `model.options` and `config.get` to the session's owning profile instead of
  failing with `not_found`.
- Model and reasoning changes now retry once with the fresh revision and
  execution generation returned by canonical `revision_conflict` /
  `stale_generation` refusals. Retries never loop, and an older request cannot
  overwrite a newer selection or roll the fences back.
- Plain text prompts no longer send an empty canonical `attachments` array,
  which the server rejects as `invalid_params`; attachments are sent only when
  the list is non-empty.
- Newly created sessions now appear immediately in the current profile's list,
  so they can be reopened even when canonical gateways emit no
  `sessions.changed` event. Session lists also force an authoritative refresh
  on mount and whenever Android navigation returns to the list, covering
  sessions created by another client.
- Desktop direct connections to a loopback Hermes v1.0.x gateway now fall back
  to the persisted local `webapp/session-token` when the home page has no
  embedded token. Remote direct connections still require a manual token.

## [0.2.7] - 2026-12-15

### Changed

- Scheduled-task rows now surface every action inline — pause/resume, run
  now, run history, edit, delete — replacing the "⋯" overflow menu; tapping
  the row still opens the editor. Chinese copy no longer uses "调度": the
  scheduled badge reads 已执行 and the pause/resume actions read 暂停执行 /
  恢复执行 (English labels unchanged).
- Cron run history: the list-row preview now wraps to fill the row instead of
  clipping to a single line, and the script-only run detail scrolls when its
  content exceeds the viewport instead of being cut off. The run title (e.g.
  `FAILED · <error>`) also wraps fully instead of clamping to one line.

### Fixed

- SSH connections to a Hermes v1.0.4+ gateway no longer fail with "Could not
  obtain the remote session token". The gateway Webapp stopped embedding
  `__HERMES_SESSION_TOKEN__` in its page, so the SSH transport now falls back
  to reading the gateway's persisted browser credential
  (`<hermes home>/webapp/session-token`) over the existing SSH session. The
  lookup also works under zsh's unmatched-glob rules (the default macOS login
  shell).
  Direct-mode connections have no SSH file channel and still need that token
  filled in manually on v1.0.4+.
- Session history now appears again on Hermes v1.0.4+ gateways. Their
  `session.list` defaults to live sessions only; the app now requests
  `scope: "stored"` for both its own and other profiles' lists, so stored
  sessions are listed again.

## [0.2.6] - 2026-11-07

### Fixed

- Cron run details for script-only (`no_agent`) jobs now open instead of
  failing with "failed to load". These runs never create a chat session — the
  server reports them with a `cron_output:{job_id}:{file}` id and at most a
  180-character summary — but the detail panel treated that id as a session id
  and called the read-only messages endpoint, which always returned 404. The
  panel now recognizes such runs (declared `source` with an id-prefix
  fallback), skips the endpoint, and renders the run metadata, the summary,
  and a notice that script jobs do not produce chat sessions.

## [0.2.5] - 2026-10-25

### Fixed

- Background-process **batch** completion notifications (server rows tagged
  `display_kind="process_complete"`, e.g. "2 background processes completed…")
  no longer render as messages sent by the user. They are shown as centered
  timeline notices like single-process notifications: the collapsed bar shows
  the process count ("Background processes finished (2)") and tapping it reveals
  every nested Command/Output report. The gateway only declares this kind for
  batches (single completions still arrive undeclared), so the shape fallback
  now also recognizes the batch header family — existing stored rows render
  correctly without any data migration.
- The cron run-detail replay now maps every server-declared machine notice
  (`process_complete`, `async_delegation_complete`, `internal_notification`,
  model/personality switches, auto-continue) to a system row instead of a user
  bubble, reusing the same classifier as the chat timeline.

## [0.2.4] - 2026-10-18

### Changed

- The model picker is now confirm-based. Tapping a model or a thinking level
  only moves the selection (checkmark / highlight) instead of writing the
  config and closing the sheet immediately. A new Cancel/OK footer applies the
  changes with the existing `config.set` calls — each one only when its value
  actually differs, so a model and a thinking level can be switched in one
  confirmed step — and then closes the sheet. Cancelling, tapping the backdrop,
  or pressing Android back writes nothing.

## [0.2.3] - 2026-10-17

### Added

- Messages typed while a reply is still streaming can now be queued instead of
  interrupting the current turn: a "Queue" button sits above the interrupt button
  (stacked vertically so the input keeps its full width on narrow screens), and
  the input's default send action queues while the AI is busy. Queued messages
  are shown above the input box with a per-message cancel control, are sent one
  by one (with the server's `queued` drain semantics) as soon as the current turn
  ends or the user taps Interrupt, and survive disconnects and app restarts
  (persisted per profile + durable session id).

### Fixed

- Drafts in the message box are now stored under the session's durable identity
  (profile + stored session id) instead of the live session id. The gateway
  recycles idle live sessions (orphan reap / idle TTL / restart), and
  `session.resume` then returns a *new* live id — with the old key the draft was
  read back from a different entry and appeared lost after restarting the app.
- The streaming scroll-follow smoke was still clicking the pre-i18n label for the
  jump-to-bottom button ("↓ 回到底部"), so its first scenario had been failing
  since the i18n migration renamed it.

## [0.2.2] - 2026-10-16

### Added

- Chat images can be tapped to open a full-screen original-image viewer on
  mobile, desktop, and web, with close-button, Android back, and Escape support.
- The attachment panel now has an "Original image" checkbox alongside the single
  photo picker. It uploads the untouched bytes and original filename extension
  (up to the server's 25 MB limit) instead of re-encoding to JPEG; compressed
  upload remains the default, and session-recovery reuploads preserve the mode.

### Fixed

- Background-process notifications injected by the server no longer render as
  messages sent by the user. They are shown as centered timeline notices with
  the notification headline, expandable to the full command/output text, both in
  the chat timeline and in the cron run detail view. Cron job prompts and skill
  injections (which share the `[IMPORTANT: ` envelope) keep their user bubbles.
- Android: fixed a crash when the main activity was recreated while returning
  from the background. `MainActivity` now follows the required
  react-native-screens setup (`super.onCreate(null)`), preventing the OS from
  restoring a saved `ScreenStackFragment` and triggering
  `Screen fragments should never be restored`.

## [0.2.1] - 2026-10-07

### Fixed

- Desktop (macOS/Windows) and web: the rename-session dialog no longer closes
  itself when clicking the session-title text field. The dialog card and its
  outside-press backdrop are now siblings, so clicks on non-pressable children
  (text input) no longer bubble into the backdrop's press handler — an
  react-native-web press-semantics issue; native builds were unaffected.

## [0.2.0] - 2026-10-07

### Added

- About page (mobile: profile list header + connection home footer; desktop:
  profile home header): shows the app name, version number (sourced from
  `package.json`), a short description, tappable GitHub repository / Releases /
  issue links, and the license. External links open via the system browser —
  Electron goes through a new `desktop:openExternal` IPC (main-process
  `shell.openExternal`, http/https only); native and plain-browser builds use
  `Linking.openURL`.
- Android background keep-alive: an SSH tunnel connection now survives the app
  being backgrounded (foreground service with a low-importance persistent
  notification, started/stopped with the connection).
- Composer drafts are persisted per session: text survives reconnects
  (including live-session id migration), leaving and re-entering a session,
  and process death. Drafts are pruned when the session is deleted.

### Fixed

- Model picker no longer breaks or crashes the app while another session is
  streaming: the picker now loads once per open instead of re-fetching on every
  store update, and an Android native-modal teardown race is avoided.
- Session list no longer falsely shows "no sessions" after a connection drop:
  the refresh waits for the connection to be ready, loading/error states are
  surfaced, and the list re-fetches automatically once reconnected. Opening a
  session during a flaky window self-heals instead of failing with code 1006.
- Internal agent events (async-delegation completion, notifications, model /
  personality switches, auto-continue) are no longer rendered as user bubbles;
  they render as expandable system marker lines.
- Occasional crash when returning to the foreground mid-stream: rendering is
  gated while the app is in the background (events are buffered and replayed
  once), an error boundary is installed at the native entry, and uncaught JS
  errors are logged before rethrow.
- Bold/italic markers wrapped around quoted text next to CJK characters now
  render correctly (e.g. `是**"重点"**。` previously stayed literal).
  CommonMark flanking rules require the char before an opening `**` to be
  whitespace or punctuation when the char after it is punctuation, but CJK
  characters are letters, so the delimiter run was rejected. New
  `fixCjkEmphasis` preprocessing pass (`src/utils/cjkEmphasis.ts`) inserts a
  zero-width space on the mismatched side before rendering, applied in both
  `MarkdownText` implementations (native + web/desktop). Code fences and
  inline code spans are left untouched.
- Expanded thinking/reasoning cards now render Markdown (previously plain
  text, so `**bold**` markers were shown verbatim).
- Streaming thinking/reasoning preview (collapsed) now anchors to the latest
  output: `thinkingTail` takes the measured preview width and slices a tail
  window sized to fit exactly two lines (CJK/ASCII aware), so the newest text
  is always visible at the end of line two. Previously the fixed 200-character
  window far exceeded two lines and `numberOfLines` tail truncation (the only
  direction supported by Android multiline and react-native-web line-clamp)
  ellipsized the newest output away, making the visible text appear to slide
  left and shrink while showing stale content.

## [0.1.0] - 2026-09-16

First tagged release of HermesChat — a cross-platform client for Hermes Agent
(`hermes serve` / `hermes dashboard`), speaking the official WS JSON-RPC + REST
protocol with no server-side modifications. Ships as an Android app, a
Windows/macOS desktop app (Electron), and a browser build for development.

### Added

#### Connections

- Two connection modes: an **SSH tunnel** to a remote machine running the
  Hermes gateway (self-built native SSH module with port forwarding on
  Android; `ssh2` in the Electron main process on desktop), and **direct**
  connections to an already-running gateway on the LAN.
- Multiple connection profiles with form validation, a single-choice
  auto-connect default, and credentials (private keys / passphrases) persisted
  locally on device.

#### Chat

- Multi-profile, multi-session chat with streaming output: text,
  thinking/reasoning, tool calls, and errors.
- Markdown rendering in assistant messages, including horizontally scrollable
  tables and images. Desktop/web supports drag-select that copies **Markdown
  source** plus a right-click "copy Markdown / plain text" menu; mobile has a
  long-press full-screen text selection layer with "copy all".
- Tool call cards with red/green diff rendering and `+N −M` badges for file
  edits; collapsible thinking blocks that show a live tail while streaming and
  collapse to a one-line preview when done.
- **Clarification cards** for agent questions (single or batch): a
  draft-style flow where selections/text stay local until a single
  "submit answers" action, answered cards keep their chronological position in
  the timeline, and history renders them as read-only answered cards.
- Permission **approval cards** for tool use.
- Slash command palette with completion (`/model` opens the in-app model
  picker, plus `/title`, `/reasoning`, `/help`, …); command output renders as
  system lines.
- Model picker with **reasoning-effort switching** (8 levels), available both
  in the picker and via `/reasoning`. The chat header shows
  model · context usage · reasoning effort and actively re-syncs when
  re-entering a session.
- In-chat message search (hit counter, next/prev jumping, highlighted hit) and
  session list search by title/summary.
- Session management: rename/delete from the chat menu, live title refresh,
  chat/automation/all filters, sort by recent activity or creation time.
- Cross-profile (e.g. QQ-sourced) conversations open **read-only** and derive
  a writable copy into the current profile on first send (session fork).
- Attachments: images (compressed before upload), files, and **voice input**
  (recorded on device, transcribed via the gateway STT endpoint). Profile
  avatars and nicknames are editable.
- Scroll behavior during streaming: auto-follow while pinned to the bottom,
  paused when scrolling up to read, a "back to bottom" pill, and
  snap-to-bottom on send.

#### Scheduled tasks (Cron)

- Cron job management backed by the dashboard REST API: browse with status
  badges and human-readable schedules, pause/resume, run now, per-run history
  with a read-only transcript replay, and a create/edit form with a schedule
  builder (interval / daily / weekly / monthly / one-off / raw cron) and
  delivery-target selection.

#### Desktop

- Windows/macOS Electron app sharing the same UI layer: responsive
  three/two/one-column layout, attachment dialogs, paste/drag-drop, voice
  recording, unfocused notifications, custom confirm dialogs, and keyboard
  shortcuts (Enter to send, Esc, Ctrl+N).
- Background resilience: app-suspension blockers plus periodic health probes
  so SSH connections survive long background idle periods.

#### i18n & project infra

- English and Simplified Chinese UI with a follow-system / manual language
  toggle (persisted), enforced by a dictionary-key CI check.
- GitHub Actions CI (TypeScript / ESLint / Jest / i18n check), bilingual
  README, SECURITY.md, CONTRIBUTING.md (DCO), issue/PR templates, and a mock
  gateway with Playwright smoke tests for regression coverage.

### Fixed

Notable issues resolved during the 0.1 development cycle:

- Sessions with a pending clarification failed to open with
  "iterator method is not callable" (the server sends a single pending object
  where the client expected a list).
- Sessions could vanish and sends could fail with "session not found" after
  the SSH tunnel dropped and the server recycled the live session. The app now
  follows the new session id after resume and auto-recovers in-flight sends,
  including recreating brand-new empty sessions that were never persisted.
- Clarification cards stayed pinned at the very bottom of the chat and each
  answer was sent immediately; answers are now drafted and submitted together,
  and the agent's follow-up output renders below the card.
- On Android, the input area could stay expanded after dismissing the keyboard
  while the agent was streaming (native IME-visibility reconciliation added).
- Thinking/tool cards could not be expanded with mouse clicks while content
  was streaming on web/desktop.
- The `/reasoning` slash command silently had no effect on the live session
  (it ran in a server worker subprocess); the client now intercepts it and
  applies the change through the config API.
- Tables in assistant messages could not be dragged horizontally on Android.
- Avatars showed a dark rounded-corner outline and replayed a fade-in
  animation on every list switch.
- Occasional "rpc not connected" errors when tapping a session right after a
  reconnect.
- Noticeable jump/jitter when first scrolling up in long chats.
- Re-entering a session mid-turn could lose thinking blocks and tool cards.
- Desktop: the window could appear blank/frozen after long background periods
  on macOS (App Nap), the window title stuck on a stale value, text
  drag-selection was blocked on message bubbles, and clipboard writes were
  silently denied.
- Deleting a cross-profile session reported "session not found" while the row
  stayed visible (delete is now routed to the database that physically owns
  the row).
- Voice transcription could hang forever on a half-open tunnel (timeouts
  added to all REST calls).

### Security

See [SECURITY.md](SECURITY.md) for reporting guidelines and known limitations
of this release: the APK is signed with the public debug keystore, desktop
packages are unsigned, and LAN tunnel/direct traffic is plaintext HTTP/WS by
design.

[Unreleased]: https://github.com/CobyLee66/HermesChat/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/CobyLee66/HermesChat/compare/v0.2.11...v0.3.0
[0.2.11]: https://github.com/CobyLee66/HermesChat/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/CobyLee66/HermesChat/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/CobyLee66/HermesChat/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/CobyLee66/HermesChat/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/CobyLee66/HermesChat/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/CobyLee66/HermesChat/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/CobyLee66/HermesChat/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/CobyLee66/HermesChat/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/CobyLee66/HermesChat/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/CobyLee66/HermesChat/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/CobyLee66/HermesChat/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/CobyLee66/HermesChat/releases/tag/v0.2.0
[0.1.0]: https://github.com/CobyLee66/HermesChat/releases/tag/v0.1.0

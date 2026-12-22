# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/), versions: [SemVer](https://semver.org/). Git tags: `vX.Y.Z`.

## [0.6.3] — 2026-12-22

### Fixed
- A quick action ending in parallel no longer marks the Mac idle while a long one still runs, in the same thread or in another thread on this Mac: the HUD goes back to the running action. `release` is ignored while the thread still acts.
- Parallel updates of the HUD state are written one after another; before, one could be lost, leaving an old step on screen until its deadline (about 2 minutes).
- «Стоп» on the HUD between two actions stops the BB turn at once (host signal `hudStop`), not at the thread's next Mac action. Access stays. A click left over from a finished turn is dropped.
- «Стоп» pressed while an action's answer was being prepared now stops the turn too, and the old step no longer comes back over «Остановлено».
- An action starting in the moment the idle overlay process exits is shown.
- The «Стоп» tooltip said it revokes access; it does not since 0.6.0.

### Changed
- The host side of the HUD lives in `hud.ts`. `hud.test.ts` runs the real overlay script on a fake macOS with a virtual clock.

## [0.6.2] — 2026-12-22

### Fixed
- The session HUD (step and «Стоп») no longer hangs on screen while the agent works without the Mac. It was cleared only at the end of the turn or after 2 minutes. Now the host marks each action as running (for its whole timeout, so a long action keeps the HUD up) and as finished; after 8 s with the Mac idle the HUD says «Компьютер свободен» and hides, and the next action brings it back. An action that ends with an error tells the HUD too (`idle`), so it cannot stay «running».

### Added
- `release` on `mac_action`, `mac_screenshot`, `mac_applescript` (and the agent RPC): true on the last Mac action before server work hides the HUD right after it. Host RPC `release {session}`.
- `hud.test.ts`: the HUD rules run in the tests exactly as the overlay runs them.

## [0.6.1] — 2026-12-19

### Changed
- Pinned Cua Driver raised 0.54.0 → 0.77.1 (sha256 for darwin-arm64 and darwin-x86_64 from the release's `SHA256SUMS`; archive layout checked). 0.77.1 is what the owner's Mac already runs with this plugin, so the «не проверено» notice goes away there; Macs on an older driver get «Обновить до 0.77.1».

## [0.6.0] — 2026-12-19

### Changed
- «Стоп» no longer revokes access. The HUD button, a BB thread stop during a Mac action and `bb mac-computer-use stop` cut the action in flight short and stop the current turn; the Mac stays closed to the thread only until that turn ends (thread idle or a new message; a 10-minute safety net). The thread and BB keep their access for the next turn: nothing is written to the stop lists, `cua-driver revoke` is not called, the queue is not held, Browser Relay is not blocked. The agent gets `INTERRUPTED_BY_USER`.
- A HUD click with nothing running is taken by that thread's next call (as before), but a click older than 2 minutes is dropped, so it cannot interrupt a later turn.
- Cua Driver is pinned: the plugin installs and offers only the release it was checked with (`driver.ts`, now 0.54.0), with its sha256 pinned per target as well as checked against the release's `SHA256SUMS`. A newer GitHub release is shown as «not checked», without a button. Raising the driver is a new plugin version, so a plugin update is what offers the driver update. Nothing updates the driver by itself.

### Added
- `bb mac-computer-use revoke --thread thr_… [--machine <Mac>]` and settings RPC `revoke`: the old 0.5.0 Stop — abort, stop the turn, revoke on the Mac and in the driver, hold the queue until «Разрешить снова» (`resume`). Host RPC `revoke {session}`; host `stop {session}` now only aborts.
- `bb mac-computer-use driver [--check] [--json]`: the checked, installed (per Mac) and latest GitHub driver versions; `--check` exits 1 when something needs doing.
- When a Mac's driver is not the checked release, the agent hears it once per thread (and in `mac_tool_info status`) and is told to offer the update, not to do it.
- `scripts/release-check.sh` checks the pinned sha256 against the release and says when GitHub has a newer driver.

### Compatibility
- Stops recorded by 0.5.0 (`stopped-sessions.json`, the shared `bb-agent-stop/stopped-threads.json`, the BB `stopped-threads` record) stay revocations: they are listed under «Доступ к Mac отозван» and lifted only by «Разрешить снова». Upgrading gives no thread its access back.

## [0.5.0] — 2026-11-25

### Fixed
- The HUD's «Стоп» button still got no clicks: the overlay asked for events with the JXA constant `$.NSEventMaskAny`, which bridges to 0 and matches nothing. It now passes the mask as a number (checked on a MacBook: with 0 no event arrives, with 4294967295 it does).
- Stop now cuts the action in flight short: a running driver call (a `run_steps` batch too) is killed and the driver daemon stopped (the only way to end a running batch, checked on a MacBook: a 10-step batch ended at the moment of the stop instead of running 22 s; the daemon restarts on the next call); a running AppleScript helper is killed. Before, Stop was checked only before a call.
- Stopping a thread in BB now reaches the Mac: the tools pass the call's cancel signal to the Mac, which aborts the action and blocks the thread until an explicit resume.
- A stop no longer expires after 12 hours: it lasts until «Allow again».
- An AppleScript that timed out kept running in the helper; it is now killed.

### Added
- `bb mac-computer-use stop --thread thr_… [--machine <Mac>]`: abort the thread's actions in flight, revoke its access on the Mac (also inside the driver: `cua-driver revoke --session`) and stop its turn in BB. `resume` lifts it (a thread cannot lift its own stop), `stopped` lists stops. Settings RPC `stop`/`resume` by `{hostId, threadId}`; host RPC `stop {session}`.
- Queue hold: while a thread is stopped, messages from agents, automations and the system to it wait (`message.dispatch` hook); the user's own messages go through. «Allow again» releases the queue.
- Shared stop list on the Mac (`~/Library/Application Support/bb-agent-stop/stopped-threads.json`), read and written by Browser Relay as well: one stop blocks the thread's browser calls through the relay too. A HUD Stop click also stops the BB thread, which ends its terminal commands.

## [0.4.3] — 2026-11-23

### Fixed
- The session HUD's «Стоп» button and dragging the HUD did nothing: the overlay loop ran the run loop without handing mouse events to its windows. It now dispatches NSApp events itself.

## [0.4.2] — 2026-11-19

### Fixed
- One pointer only: the drawn agent arrow is gone; a soft blue glow sits under the real system pointer with the «BB · <agent>» label (the system pointer is never hidden, so it cannot get stuck invisible).

### Performance
- Plugin overhead per call: ~1.0–1.7 s → ~0.2 s inside BB (driver ~0.12 s): cached Mac lookup, app identity, goal and driver health; the journal is written in the background; the target app is not re-activated on every step.
- Pointer glide 0.45 s → 0.3 s.
- Skill: batch known steps in one `run_steps` addressed by name (no snapshot), narrow window trees with `query`, skip `list_windows` when `run_steps` can find the app.

## [0.4.1] — 2026-11-18

### Changed
- Session HUD instead of a caption that blinked: a translucent bar above the Dock stays visible for the whole agent session with live progress (spinner, step number, current step, elapsed time) and a Stop button; it hides when the agent's turn ends (`thread.idle` / `thread.failed` / `thread.archived`), on Stop, after 2 minutes without actions or when the host process dies. Drag it anywhere; the position is remembered.
- Agent pointer: a drawn blue arrow with an «BB · <agent>» label rides on the real pointer for the whole session (no more circle).
- Pointer glide is a real 60 fps animation (ease-in-out, ~0.45 s) instead of a few jumps.
- Live check on a MacBook Pro: pointer glide measured at 453–456 ms, the app came to the front, the HUD stayed above the Dock for the whole session and closed on the turn end; Chrome → ya.ru → search succeeded in 5 agent calls without pictures (~78k context tokens, mostly the fixed system prompt); overlay ~4 % CPU and ~67 MB while visible, no process when idle.
- Visible mode brings the target app to the front before acting (the bare foreground delivery used to restore the previous app); «Don't touch my mouse» still never activates anything.

## [0.4.0] — 2026-11-18

### Added
- Visible mode v2: the **real pointer** glides to each action point before the action (`delivery_mode: "foreground"`), with a small soft halo that rides on the pointer.
- Compact translucent two-line caption (goal / current step) with a small Stop button; smart placement never covers the action target; dark (default), light and accent themes (setting «Оформление плашки»).
- Per-computer «Don't touch my mouse»: background delivery with the driver's own cursor.
- `mac_screenshot` for a window returns the element tree only; a downscaled window picture only with `image: true`. Skill: «picture only when needed» order.

### Changed
- Overlay is one process at most (pid file), event-driven: it exits ~8 s after hiding, when its parent host worker dies, or when replaced; leftover 0.3.x overlay processes are stopped.

### Measured (MacBook Pro, Apple silicon, Sonnet agent, task «open Chrome → ya.ru → search»)
- Real pointer mode: 5 calls, 0 pictures, ~36 s end to end, context ~69k tokens (mostly the fixed system prompt).
- «Don't touch my mouse»: 6 calls, 1 window picture (the search field was not yet in the first tree), ~42 s, context ~84k tokens.
- Overlay: one process, ~0.1 % CPU and ~66 MB RSS while visible; it exits ~8 s after the last action, so nothing runs when idle.

### Fixed
- The driver's agent cursor glow from 0.3.2 only appeared during the driver's own pointer animations and was easy to miss; v2 highlights the real pointer instead.

## [0.3.6] — 2026-11-18

### Added
- Discoverable agent RPC (`agent_status`, `agent_applescript`, `agent_action`) for sessions that do not list the `mac_*` tools, such as a Codex session started before an update. Same access policy, Stop agent and journal; call with `bb plugin rpc call mac-computer-use <method> --input-file …`.

### Changed
- The skill no longer suggests calling `cua-driver` or `osascript` from `bb terminal` as a fallback.

## [0.3.5] — 2026-11-18

### Added
- Access entries keep stable machine traits (BB machine name, salted SHA-256 of the Mac hardware UUID) and move to their Mac automatically after a BB reinstall with new host IDs — only on an unambiguous hardware match. Name-only or ambiguous matches only show a one-click «Bind to this computer». Rebinds and binds are journaled.
- Test for the «restore with new IDs» scenario.

## [0.3.4] — 2026-11-18

### Added
- `mac_applescript`: AppleScript runs inside a small ad-hoc signed background helper, «BB Automation» (built on the Mac with `osacompile`), so macOS Automation prompts name it instead of the BB host process ("node"). Respects the per-computer access policy, app allowlist, Stop agent and the action journal.
- Settings: an explanation of «… wants to control …» prompts and where to change the choice (Privacy & Security → Automation).

### Changed
- Ladder for agents: command line without driving other apps → Accessibility actions → AppleScript via the helper → GUI. Agents must not run `osascript` against other apps from `bb terminal`.

## [0.3.3] — 2026-11-18

### Added
- Two-line caption: «BB · <project> — Goal: <goal>» and «Now: <step>». New `goal` argument (remembered per thread; default: the thread title).
- «Stop agent» button on the caption: revokes GUI access for that thread's session immediately (12 h or until «Allow again» in Settings); agents get a clear refusal. The button is reachable by mouse and Accessibility (VoiceOver) without taking focus.
- Settings: list of stopped agents with «Allow again».

## [0.3.2] — 2026-11-18

### Added
- Visible mode: the driver's agent cursor (glow, click ripple) plus a click-through, non-activating caption overlay «BB · <project>: <step>» that fades out after a few seconds.
- Optional `step` argument on `mac_action` and `mac_screenshot` for the caption; readable defaults by tool and app.
- Per-computer settings «Show agent actions» (on by default) and «Bring window to front» (off by default).

## [0.3.1] — 2026-11-18

### Added
- `THIRD_PARTY_NOTICES.md`: licenses of bundled and runtime dependencies, scaffolded UI components and the separately installed Cua Driver; trademark notice.

## [0.3.0] — 2026-11-18

### Added
- Command-line-first ladder for agents (shell/osascript → AppleScript, Shortcuts, APIs, Accessibility → GUI) in the skill, tool descriptions and READMEs.
- Required `why_gui` argument on `mac_screenshot` and `mac_action`; the reason is echoed in the result and kept in a GUI action journal on the settings screen.
- Separate «coordinate mouse» permission: with it off, agents act only on UI elements (no x,y clicks, drags, cursor moves or foreground delivery).

### Changed
- Settings wording: the plugin grants GUI access; command access through `bb terminal` is governed by BB.

## [0.2.0] — 2026-11-18

### Added
- Settings screen «Computers and access»: per-computer on/off, screen and mouse/keyboard switches, app allowlist.
- Cua Driver install/update from settings, verified by SHA-256 and Developer ID team `YCK386LBJ7`; update swaps the app bundle and keeps the previous copy in the Trash.
- macOS permission status and a button that opens the driver's permission guide.
- Connection check with a live screenshot thumbnail.
- One driver session per BB thread, so window snapshots and element tokens survive between tool calls.
- Compact tool help in `mac_tool_info`.

### Fixed
- Driver daemon auto-start (status text was read from the wrong stream).
- Machine lookup by name with a non-breaking space or em dash in the name; unique partial names also match.
- With an app allowlist, `list_windows` requires an allowed `app` or `pid` instead of listing every window.

## [0.1.0] — 2026-11-18

### Added
- Agent tools `mac_screenshot`, `mac_action`, `mac_tool_info` over Cua Driver; screenshots downscaled to JPEG; deny list for risky driver tools.

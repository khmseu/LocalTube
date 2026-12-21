# Kontextprotokoll

## Purpose and coverage

This is the chronological project context; the current view is in [Wissensstand](./Wissensstand.md).

- Project: LocalTube.
- Documentation started: 2026-12-21.
- Coverage: current conversation and the inspected artifacts below; earlier conversations have not been reconstructed.

## Sources

| ID | Source | Coverage and limitations |
| --- | --- | --- |
| SRC-001 | Current conversation, 2026-12-21 | User request; durable summary recorded here. |
| SRC-002 | [video-indexer.ts](../apps/backend/src/video-indexer.ts), [server.ts](../apps/backend/src/server.ts) | Scanner and rescan invocation inspected on 2026-12-21. |
| SRC-003 | [server.test.ts](../apps/backend/tests/server.test.ts) | Existing scan and multi-root tests inspected and run on 2026-12-21. |
| SRC-004 | [Multi-root plan](../plans/localtube-multi-root-video-sources-plan.md) | Existing plan notes that the scanner was already recursive; earlier discussions unavailable. |
| SRC-005 | [App.tsx](../apps/frontend/src/App.tsx), [App.css](../apps/frontend/src/App.css), [frontend tests](../apps/frontend/tests/app.test.tsx), [server.ts](../apps/backend/src/server.ts), [backend tests](../apps/backend/tests/server.test.ts) | Relevant watch page, detail API and tests inspected and updated 2026-12-21. |
| SRC-006 | [App.tsx](../apps/frontend/src/App.tsx), [server.ts](../apps/backend/src/server.ts), current conversation | Audio playback diagnosis on 2026-12-21. Three sample streams were probed over HTTP; browser/system audio output was not verified. |
| SRC-007 | [App.tsx](../apps/frontend/src/App.tsx), [server.ts](../apps/backend/src/server.ts), backend/frontend tests, [README.md](../README.md) | Catalog sorting implementation and targeted verification on 2026-12-21. |

## Entries

### KP-001 - Recursive video roots

- Documented and event date: 2026-12-21.
- Capture: current conversation and artifact inspection.
- Sources: SRC-001 through SRC-004.
- Related: REQ-001, DEC-001.

#### Background

The user believed video roots might be treated as flat directories and requested recursion if so (user statement).

#### Findings and outcome

The scanner already descends into directories and the rescan calls it for each configured root (verified in SRC-002). It skips entries that are neither directories nor regular files, including symbolic links. Existing API tests cover one nested level, including across two roots; both passed (SRC-003). No scanner change was necessary. The README was clarified to describe the existing behavior.

#### Uncertainty and next step

The reason for the user's impression and any specific missing directories are unknown. Deeper nesting and symlinks were not separately exercised in this turn. If the user reports a concrete omission, investigate that case rather than assuming a flat scanner.

### KP-002 - Full path on the watch page

- Documented and event date: 2026-12-21.
- Capture: current conversation and artifact inspection.
- Sources: current conversation, SRC-005.
- Related: REQ-002, DEC-002.

#### Request and implementation

The user requested the full exact file path in small text at the end of a video's page. The prior detail response exposed only a path relative to the root. The implementation adds an absolute `fullPath` to the detail response, keeps the existing `path` unchanged, and displays the full path after the tag editor with wrapping for long paths.

#### Compatibility and verification

This is an additive detail API field; no persisted schema or version changes. Older clients can continue using `path`; the new UI explicitly reports an unavailable path if an older backend omits the new field. Targeted tests passed for distinct matching relative paths in two roots, including a relative configured root, and for display and the older-backend fallback. Workspace typecheck passed. Frontend tests required disabling Node 26's experimental web storage; a visual browser check was not performed.

### KP-003 - No audible sound during playback

- Documented and event date: 2026-12-21.
- Capture: current conversation and source/runtime inspection.
- Sources: SRC-006.
- Related: REQ-003, OBS-001, Q-001.

#### User report

The user reported that videos have no sound, then clarified that this affects all videos and that the browser's audio control appears greyed out. The screenshot showed the watch player at 0:00. This report does not by itself establish the cause.

#### Findings and correction

An earlier response attributed missing sound to an incorrect stream MIME type. That was not a sufficient diagnosis and is superseded by this investigation. The current watch-page `<video>` has controls and is not marked `muted`; the separate browse-preview video is muted. The backend stream route serves the original source bytes with byte-range support and an extension-derived content type. Using `ffprobe` against the running HTTP stream, three sampled catalog videos (including both matching screenshot-title entries) each exposed an H.264 video stream and an AAC audio stream at 44.1 kHz, stereo. The source files and stream therefore contain audio in these samples.

Browser automation could not launch because the available Playwright browser lacked its configured Chrome binary. Audible output on the user's browser, site/tab mute state, and operating-system output device/volume were not verified. No code change was made because current evidence does not show the application removing or muting the audio.

#### Next step and unresolved cause

Check browser/site/tab mute state, OS output device and volume, then try the same file in another browser or outside LocalTube. If silence persists only in LocalTube after those checks, capture the browser's media/console diagnostics and inspect the actual player's `muted`, `volume`, `error`, and ready state. The original cause remains open (Q-001).

### KP-004 - Warning for VS Code's internal browser

- Documented and event date: 2026-12-21.
- Capture: current conversation, browser identification, implementation and tests.
- Sources: current conversation, [App.tsx](../apps/frontend/src/App.tsx), [frontend tests](../apps/frontend/tests/app.test.tsx), [README](../README.md).
- Related: REQ-003, REQ-004, DEC-003, Q-001; updates the next step in KP-003.

The user realized they were using VS Code's internal browser and suspects it does not support audio tracks. They requested a warning on video pages. This remains a hypothesis, not a confirmed general limitation of every VS Code version.

The integrated browser in this session reported a user-agent containing `Code/1.151.1` and `Electron/43.8.13`. The watch page now matches VS Code/Electron identifiers and displays a warning that audio may not play, advising users to open the page in a regular browser. User-agent detection is heuristic; other variants or future versions may differ.

The frontend integration suite passed 19 tests, including positive VS Code/Insiders and negative Chrome/other Electron identifiers; frontend typecheck and production build also passed. After rebuilding, the warning was observed above the player in the actual integrated browser. No audible playback comparison in an external browser was performed, so the precise cause of the reported missing sound remains open.

### KP-005 - Full path unavailable with an older backend build

- Documented and event date: 2026-12-21.
- Capture: current conversation and live API/build inspection.
- Sources: current conversation, [backend source](../apps/backend/src/server.ts), [frontend source](../apps/frontend/src/App.tsx), running local API and compiled backend.
- Related: REQ-002, DEC-002, Q-002; adds deployment status to KP-002.

The user asked why the watch page reports an unavailable file path when the video itself plays. A live request for the current video returned a relative `path` but no `fullPath`, while a byte-range stream request succeeded. The stream can resolve its file server-side without sending the full path in the detail response. The current backend source returns `fullPath`, but the inspected compiled backend detail handler does not; the running API therefore behaves like the older build. The frontend shows its intended compatibility fallback when `fullPath` is missing.

The previous turn rebuilt only the frontend. Rebuilding and restarting the backend should apply the source change, but this was not performed or verified during this question-only turn. The user should reload the page and verify the full path after restart.

### KP-006 - Sort catalog by file date

- Documented and event date: 2026-12-21.
- Capture: current conversation, source inspection, implementation and tests.
- Sources: SRC-007.
- Related: REQ-005, DEC-004.

The user requested an option to sort by file date. The catalog already indexes each file's modification time as `mtime_ms`. The sort selector and API now support `sort=filedate`, ordered newest first by that timestamp, with title and relative path as deterministic tie-breakers. The choice of newest-first direction is an implementation interpretation; the request did not specify direction.

The backend catalog ordering test verifies newest-first order and stable ordering for equal timestamps; the frontend test verifies selecting the option updates the query and resets pagination. Backend tests (27), frontend tests (19; Node 26 web-storage flag disabled), and workspace typecheck passed. `git diff --check` passed.

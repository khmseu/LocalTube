# Wissensstand

## Maintenance and coverage

- Project: LocalTube, repository root.
- Updated: 2026-12-21 (Europe/Berlin).
- Sources inspected: current conversation, `README.md`, `apps/backend/src/video-indexer.ts`, relevant parts of `apps/backend/src/server.ts`, `apps/frontend/src/App.tsx`, `apps/frontend/src/App.css`, backend and frontend tests, and `plans/localtube-multi-root-video-sources-plan.md`.
- Earlier conversations were not reconstructed; this is not a complete project history.
- History: [Kontextprotokoll](./Kontextprotokoll.md).

## Goal and boundaries

LocalTube is a local video catalog and playback application. Its README describes setup and architecture.

## Knowledge map

| Topic | Source |
| --- | --- |
| Scanning and extensions | [video-indexer.ts](../apps/backend/src/video-indexer.ts) |
| Rescanning configured roots | [server.ts](../apps/backend/src/server.ts) |
| Setup | [README.md](../README.md) |
| Existing multi-root plan | [Plan](../plans/localtube-multi-root-video-sources-plan.md) |

## Requirements and decisions

| ID | Requirement or finding | Evidence status | Agreement | Source |
| --- | --- | --- | --- | --- |
| REQ-001 | Videos under configured roots should be discovered recursively. | User statement | Requested | Current conversation; KP-001 |
| DEC-001 | Preserve the existing recursive scanner rather than replace it. | Verified in source | No separate user decision | `video-indexer.ts`; KP-001 |
| REQ-002 | Show the full exact video file path in small text at the end of the watch page. | User statement | Requested | Current conversation; KP-002 |
| DEC-002 | Add `fullPath` to video details while preserving the relative `path`; show an unavailable message with older backends. | Implemented | Implementation choice | `server.ts`, `App.tsx`; KP-002 |
| REQ-003 | Audio should be audible during playback when the source video contains an audio stream. The user reports that all videos are silent. | User statement | Requested | Current conversation; KP-003 |
| OBS-001 | Three sampled streams (the screenshot match and two other catalog entries) contain H.264 video and AAC stereo audio. The watch player is not marked muted; the backend serves the source bytes without transcoding. This does not establish that the user's browser or system is outputting audio. | Verified, limited sample | Diagnostic finding; cause unresolved | `App.tsx`, `server.ts`; KP-003 |
| REQ-004 | Warn on video watch pages when using VS Code's internal browser, because the user suspects it does not support audio tracks. | User statement | Requested | Current conversation; KP-004 |
| DEC-003 | Show a conditional, non-definitive audio warning and suggest opening the page in a regular browser. Detection uses the VS Code/Electron user-agent. | Implemented | Implementation choice | `App.tsx`, `README.md`; KP-004 |
| REQ-005 | Add a file-date sorting option to the catalog. | User statement | Requested | Current conversation; KP-006 |
| DEC-004 | Interpret file date as indexed file modification time and sort newest first, with title and relative-path tie-breakers. | Implemented and tested | Implementation choice; direction not explicitly specified | `App.tsx`, `server.ts`; KP-006 |

## Open questions and risks

- Q-001: Is VS Code's internal browser responsible for the reported missing audio? The user suspects so, but audible playback in another browser and the exact cause remain unverified.
- Q-002: The currently running backend omits the watch-page `fullPath` field. The checked backend build predates that field; rebuilding and restarting the server is needed to verify the current source behavior in the live app.
- The earlier MIME-type explanation does not explain the sampled MP4 files: their streams already contain AAC audio. Symlinks encountered within roots are not followed; the user has not requested changing that behavior.

## Status and evidence

- Implemented before this turn: the scanner walks nested directories and rescan invokes it for each configured root.
- Verified 2026-12-21: the existing scan and multi-root rescan tests passed (2 tests). Both use one nested directory level.
- Documentation now states recursion and symlink behavior. Deeper nesting and symlink handling were inspected in code, not independently tested this turn.
- The watch page displays `fullPath` after tags; the detail API resolves each stored root and relative path to an absolute path. Existing `path` is unchanged. The added response field is backward-compatible for clients ignoring unknown fields; the newer UI displays an explicit unavailable message with an older backend.
- REQ-005: Add file-date sorting to the catalog. Implemented as newest-first using indexed file modification time (`mtime_ms`), with title and relative path tie-breakers. The direction was not specified by the user; this implementation choice is recorded under KP-006.
- Verified 2026-12-21: the targeted backend multi-root detail test, two frontend path/fallback tests, and workspace typecheck passed. Frontend tests used `NODE_OPTIONS=--no-experimental-webstorage` for Node 26 compatibility. No visual browser check was performed.
- Verified 2026-12-21: the watch `<video>` has controls and no `muted` attribute; only browse previews are muted. The backend stream route sends the original file bytes with extension-based content type and byte-range support. `ffprobe` over the running HTTP stream found H.264 video plus AAC, 44.1 kHz, stereo audio in three sampled files. This is not a test of audible output on the user's device. Browser automation could not launch because the configured Chrome binary was unavailable.
- Verified 2026-12-21: the actual integrated browser user-agent included `Code/1.151.1` and `Electron/43.8.13`; the rebuilt watch page displayed the warning there. Four mocked user-agent cases, all 19 frontend integration tests, frontend typecheck, and frontend production build passed. An actual external-browser playback comparison was not performed. User-agent matching is heuristic and can miss future variants.
- Verified 2026-12-21: for the currently viewed video, the running detail API returned `path` but no `fullPath`, while a range request to the stream succeeded. The compiled backend detail handler also lacks `fullPath`, unlike the current source. No backend rebuild or restart was performed in this diagnostic turn (KP-005).
- Verified 2026-12-21: file-date sorting is available through the browse selector and API query parameter. Backend ordering tests, frontend selector/query tests, and workspace typecheck passed (KP-006).

## Next steps

For REQ-002, rebuild and restart the running backend, then reload a watch page and verify its path (Q-002). For REQ-003, compare playback in a regular browser to confirm the user's hypothesis; if silence persists there, check browser/site/tab mute state and operating-system output device/volume. Do not change stream MIME types or add transcoding based only on current evidence. REQ-004 is implemented and the integrated-browser warning was observed. REQ-001 needs no implementation unless a specific missed directory or different symlink behavior is reported.

## Resumption

Read project instructions, this knowledge view, and relevant entries in [Kontextprotokoll](./Kontextprotokoll.md), including [KP-006](./Kontextprotokoll.md#kp-006---sort-catalog-by-file-date); check source claims before relying on them.

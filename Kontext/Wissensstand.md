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

## Open questions and risks

No additional question documented. Symlinks encountered within roots are not followed; the user has not requested changing that behavior.

## Status and evidence

- Implemented before this turn: the scanner walks nested directories and rescan invokes it for each configured root.
- Verified 2026-12-21: the existing scan and multi-root rescan tests passed (2 tests). Both use one nested directory level.
- Documentation now states recursion and symlink behavior. Deeper nesting and symlink handling were inspected in code, not independently tested this turn.
- The watch page displays `fullPath` after tags; the detail API resolves each stored root and relative path to an absolute path. Existing `path` is unchanged. The added response field is backward-compatible for clients ignoring unknown fields; the newer UI displays an explicit unavailable message with an older backend.
- Verified 2026-12-21: the targeted backend multi-root detail test, two frontend path/fallback tests, and workspace typecheck passed. Frontend tests used `NODE_OPTIONS=--no-experimental-webstorage` for Node 26 compatibility. No visual browser check was performed.

## Next steps

No implementation is needed for REQ-001 unless a specific missed directory or different symlink behavior is reported. REQ-002 is implemented and targeted tests passed.

## Resumption

Read project instructions, this knowledge view, and [KP-001](./Kontextprotokoll.md#kp-001---recursive-video-roots); check source claims before relying on them.

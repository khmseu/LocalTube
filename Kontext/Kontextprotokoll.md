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

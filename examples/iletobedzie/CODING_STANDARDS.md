# Coding standards

Triggered pointers into this repo's real standards — the rules live in the linked docs, not here. Read a doc when its trigger fires. Paths are repo-root-relative; the reviewer runs from the repo root.

## Style

- Python types: fix the type rather than silence it; where restructuring would be worse, use `# pyright: ignore[<rule>]` with a reason in the same comment. A bare `# pyright: ignore` or `# type: ignore` is a finding.
- TypeScript: no unchecked `as` casts.

## Docstrings and comments

`docs/agents/documentation.md` whenever the diff adds or edits a module, class, function, test, comment, or prose doc — TypeScript included.

## Architecture

- `docs/adr/0002-backend-owns-game-rules.md` when the diff has React or TypeScript computing grading, Streak, XP, Flawless, input mode, or Locked vs Reachable. Mapping server-computed fields into UI is fine; re-deriving an outcome is a leak.
- `backend/AGENTS.md` when the diff adds or moves a backend module, import, or problem generator — it points on to the layer, import, submission-cycle and geometry rules.
- `frontend/AGENTS.md` when the diff touches pages, `lib/`, or frontend tests. `lib/session/client.ts` is the test seam; tests inject the fake beneath it, and no second fake is added.
- `docs/adr/` when the diff changes a rule in an area an ADR already owns. If the change contradicts one, surface the contradiction instead of silently overriding it — `docs/agents/domain.md`.

## Domain language

`GLOSSARY.md` when the diff introduces or renames a concept, type, function, or test name: use the glossary term and check that entry's `_Avoid_` line. Code, names and glossary are English; student-facing copy is Polish — `docs/adr/0001-english-code-polish-ui.md`.

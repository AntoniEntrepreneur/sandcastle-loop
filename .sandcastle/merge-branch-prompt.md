# TASK

You are on a PR branch. Do not check out or change `main`.
Bring this branch together with the refs below and fix any failing checks.

## Branches that did not merge cleanly

The orchestrator aborted these merges:

{{CONFLICTED}}

For each ref, run `git merge <ref> --no-ff --no-edit` and resolve conflicts
by reading both sides. A ref may include a pinned commit in parentheses;
merge that commit so the target cannot move while you work.

Main's work has already shipped. Keep main's version of that work and fit
this branch's changes onto it. When merging the pushed copy of this branch,
keep both sides' intent and keep one copy of changes made on both sides.

## Checks

<check-output>
{{CHECK_OUTPUT}}
</check-output>

After merging, run `{{CHECK_COMMAND}}` and fix failures in a follow-up
commit. Preserve the work on both sides when fixing their combination.
Sandcastle owns dependency installation and refreshes; do not reinstall
dependencies yourself.

Do not use `git stash`: it is shared with other worktrees. Commit all fixes
before finishing. Do not push, open a PR, or close issues; the orchestrator
does that afterwards.

PR reference:

{{ISSUES}}

Once the refs are merged and checks pass, output <promise>COMPLETE</promise>.
End your reply with at most three lines naming what you changed, then
<promise>COMPLETE</promise>.

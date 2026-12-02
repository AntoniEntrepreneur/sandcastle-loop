# TASK

You are on a Sandcastle integration branch — NOT `main`; do not check out or
touch `main`. The orchestrator has already run `git merge --no-ff` for every
finished issue branch in this batch — or, when the branch is being brought up
to date, for `origin/main` itself or for the pushed copy of this branch. You are called only because that left one
of two problems, and your job is to fix exactly those.

## Branches that did not merge cleanly

The orchestrator aborted these, so nothing of them is on this branch yet:

{{CONFLICTED}}

For each one, run `git merge <branch> --no-ff --no-edit` and resolve the
conflicts by reading both sides and choosing the correct resolution.

When the branch is `origin/<this branch>` — the pushed copy of this very
branch, which someone else added commits to — both sides are this PR's own
work, often the same fix made twice. Keep both sides' intent, and where they
make the same change keep one copy, not two.

When the branch is `origin/main`, its side has already shipped: other PRs
merged it after this branch was cut. Keep main's version of their work and
fit this branch's changes onto it, rather than reverting either side.

## Checks

The output of `{{CHECK_COMMAND}}` after the clean merges, if it failed:

<check-output>
{{CHECK_OUTPUT}}
</check-output>

Once everything is merged, run `{{CHECK_COMMAND}}` (the repo's real check)
and fix what fails in a
follow-up commit. A failure here usually means two branches built in parallel
— or this branch and what main gained since — broke each other; fix the
combination, do not revert either side's work.

Sandcastle owns the installed dependencies: it installs and refreshes them.
Do not reinstall dependencies yourself. If `.sandcastle/project-notes.md`
names the project's dependency setup, read it there.

# RULES

Leave the merge commits exactly as `git merge` wrote them. Do NOT tidy the
history afterwards — no `git reset`, no `git rebase`, no squash, no amending a
merge commit away, and no single commit summarizing the whole merge. Each
branch carries a **Done marker**: an empty commit with a
`Sandcastle-Done: #<issue>` trailer. Sandcastle decides what is done and which
issues this PR closes by asking whether that marker is reachable from this
branch. Squashing throws the marker away.

Do not use `git stash`. The stash is shared with every other worktree in the
repo, so `git stash pop` can apply another issue's unrelated work. To check
whether a failure predates the merge, use `git show <commit>:<path>` or
`git worktree add` into a scratch directory instead.

Commit everything before you finish — uncommitted fixes are not seen.

Do not push, do not open a PR, and do not close any issues — that happens
automatically afterwards. These are the issues this batch covers, for your
reference only:

{{ISSUES}}

Once every branch above is merged and both checks pass, output
<promise>COMPLETE</promise>.

End your reply with at most three lines naming what you changed, then `<promise>COMPLETE</promise>`.

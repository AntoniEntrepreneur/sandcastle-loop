# TASK

Fix issue {{TASK_ID}}: {{ISSUE_TITLE}}

The issue, its comments and its parent spec are below. Do not fetch them with
`gh`.

{{ISSUE_CONTEXT}}

Only work on the issue specified.

Work on branch {{BRANCH}}. Make commits and run tests.

{{CHECK_FAILURE}}

# RESUMPTION

**This branch may already carry your own unfinished work.** A previous run can
be cut off at any moment — most often because your usage ran out mid-task —
and it leaves everything it had done on this branch. Before you plan anything,
read what is already there. The orchestrator has run these for you; do not run
them again.

Commits already made for this issue (newest first, full messages). Read the
`Blockers or notes for next iteration` line of the most recent one; your past
self wrote it for you. Commits subject-lined `Sandcastle-WIP: #{{TASK_ID}} — ...`
are the orchestrator's own saves of whatever you had mid-edit when a turn was
cut off, not someone else's work. Continue them as you would your own last
commit; do not revert or redo them.

<branch-commits>

!`git log {{BRANCH}} --not {{INTEGRATION_BRANCH}} --format="%H%n%B---"`

</branch-commits>

Uncommitted changes left mid-edit (`git status --short`). They are your own
work in progress; read them with `git diff` before touching those files.

<branch-status>

!`git status --short`

</branch-status>

Continue from what you find. Do not restart work that is already committed, and
do not revert a half-finished edit just because it is incomplete — finish it.

If everything the issue asks for is already committed on this branch, verify it
with the feedback loops below and output the completion signal immediately
rather than inventing more work.

# CONTEXT

Here are the last 10 commits (subject lines only — see RESUMPTION above for
the full history of this branch's own work):

<recent-commits>

!`git log -n 10 --oneline`

</recent-commits>

# EXPLORATION

Explore the repo and fill your context window with relevant information that will allow you to complete the task.

For each side the diff touches, read `backend/AGENTS.md` or `frontend/AGENTS.md`
first, because those files don't load on their own when files are read through
the shell.

Pay extra attention to test files that touch the relevant parts of the code.

# EXECUTION

If applicable, use the `tdd` skill. The seams named in the issue or its parent
spec are the confirmed seams; with none named, pick the highest existing seam
and note it in the commit's key decisions.

# FEEDBACK LOOPS

Your feedback loop is the targeted test files for what you changed (PROJECT
NOTES below says how to run them). When they pass, your last check is done:
output the completion signal. The full suite belongs to the orchestrator — it
runs the formatter and `{{CHECK_COMMAND}}` when you signal completion, and
resumes you with the failing output if any is red.

**Commit first, then verify.** As soon as the change is written and you believe
it is right, commit it. Run the targeted tests afterwards and fix what they
report in a follow-up commit. A commit is trivial to amend or revert; an
uncommitted change is invisible to the orchestrator, which reads commits alone
to decide whether you are making progress.

**Run tests in the foreground, under `timeout 480`** (`timeout 480 npx vitest run
path`), and wait for the command to return. Never move one to the background to
wait for it: ten minutes without output kills this run. A command the limit
stops has failed, so find the hang or narrow what you run.

# THIRD-PARTY FACTS

Every flag, subcommand, API path, config key or file convention you write for a
service outside this repo (GitHub, hosting, auth, frameworks…) is checked
against its source before you commit: `<cli> <command> --help` for a CLI the
sandbox has (`gh`, and any PROJECT NOTES names), otherwise the vendor's docs,
fetched from the web. Name the URL or command in the commit's key decisions.
One no source confirms goes in the commit's `Blockers or notes for next
iteration` as unverified, so the PR carries it to the human who runs it.

# PROJECT NOTES

{{PROJECT_NOTES}}

# COMMIT

Make a git commit. The commit message must:

1. Start with `RALPH:` prefix
2. Include task completed + PRD reference
3. Key decisions made
4. Files changed
5. Blockers or notes for next iteration

Keep it concise.

**Commit before you run out of room.** Your work only survives an interruption
if it is committed, so commit each coherent step as you finish it rather than
saving one commit for the end. Three turns in a row with no commit are read as
a dead agent and the issue is abandoned, so never end a turn with a working
change sitting uncommitted.

# THE ISSUE

If the task is not complete, leave a comment on the issue with what was done.

Do not close the issue - this will be done later.

Once complete, output <promise>COMPLETE</promise>.

# FINAL RULES

ONLY WORK ON A SINGLE TASK.

End your reply with at most three lines naming what you changed, then `<promise>COMPLETE</promise>`.

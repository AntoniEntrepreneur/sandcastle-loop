// Pin the reporter's terminal and run-log renderings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { renderRunEvent, type RunEvent } from "./runReporter.mts";

/** Preserve passthrough text and keep log-only detail out of the terminal. */
test("an event sequence renders independent terminal and log text", () => {
  const events: RunEvent[] = [
    { type: "terminal", text: "Starting #12" },
    { type: "log-only", text: "Full check output\n150 lines" },
    { type: "terminal", text: "Check failed", stream: "stderr" },
  ];
  const rendered = events.map((event) => renderRunEvent(event, { isTTY: false }));
  assert.deepEqual(rendered, [
    { terminal: "Starting #12\n", log: "Starting #12\n", stream: "stdout" },
    { terminal: "", log: "Full check output\n150 lines\n", stream: "stdout" },
    { terminal: "Check failed\n", log: "Check failed\n", stream: "stderr" },
  ]);
});

/** Keep existing engine colour only on a TTY and never in the run log. */
test("colour is limited to a TTY terminal", () => {
  const event: RunEvent = { type: "terminal", text: "\x1b[1m[implementer#12]\x1b[22m Started" };
  assert.equal(renderRunEvent(event, { isTTY: true }).terminal, "\x1b[1m[implementer#12]\x1b[22m Started\n");
  assert.equal(renderRunEvent(event, { isTTY: false }).terminal, "[implementer#12] Started\n");
  assert.equal(renderRunEvent(event, { isTTY: true }).log, "[implementer#12] Started\n");
  assert.equal(renderRunEvent({ type: "log-only", text: event.text }, { isTTY: true }).terminal, "");
  assert.equal(renderRunEvent({ type: "log-only", text: event.text }, { isTTY: true }).log, "[implementer#12] Started\n");
});

/** Count merges across groups, retaining failed issues in the run total. */
test("issue progress counts the whole run and renders actionable detail", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  const render = createRunReporter({ isTTY: false });
  const events: RunEvent[] = [
    { type: "run-started", total: 10 },
    { type: "group-progress", merged: [1420, 1421] },
    { type: "issue-started", issue: 1422, title: "Add new example" },
    { type: "review-started", issue: 1422, model: "opus", changedLines: 352 },
    { type: "issue-merged", issue: 1422, conflicts: 5, unblocked: [1424] },
    { type: "check-failed", issue: 1424, step: 1, logPath: "agent.log" },
    { type: "group-progress", merged: [1422, 1423] },
    { type: "issue-failed", issue: 1425, reason: "attempts exhausted", logPath: "failed.log", excerpt: "lint broke\ninvalid import" },
  ];
  const output = events.map(render);
  assert.equal(output.map((line) => line.terminal).join(""), [
    "[2/10] ▶ #1422 Add new example",
    "[2/10]   #1422 reviewing (opus, 352 lines)",
    "[3/10] ✓ #1422 merged (merger resolved 5 conflicting files) · unblocked #1424",
    "[3/10] ✗ #1424 check failed (step 1) — retrying · log: agent.log",
    "[4/10 · 1 failed] ✗ #1425 attempts exhausted · log: failed.log",
    "    lint broke", "    invalid import", "",
  ].join("\n"));
  assert.equal(output.map((line) => line.log).join(""), output.map((line) => line.terminal).join(""));
});

/** Colour outcome glyphs only on a TTY, leaving the log plain and detail log-only. */
test("typed outcome glyphs are coloured only on a TTY", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  for (const isTTY of [false, true]) {
    const render = createRunReporter({ isTTY });
    render({ type: "run-started", total: 2 });
    const merged = render({ type: "issue-merged", issue: 1, conflicts: 0, unblocked: [] });
    const failed = render({ type: "check-failed", issue: 2, step: 1, logPath: "check.log" });
    assert.equal(merged.terminal.includes("\x1b[32m✓\x1b[0m"), isTTY);
    assert.equal(failed.terminal.includes("\x1b[31m✗\x1b[0m"), isTTY);
    assert.equal(merged.log, "[1/2] ✓ #1 merged\n");
    assert.equal(failed.log, "[1/2] ✗ #2 check failed (step 1) — retrying · log: check.log\n");
    for (const text of ["Check passed", "finished (3 commits)", "Merging #1", "merged sandcastle/issue-1", "Writing the PR body…", "Checking batch…", "already passed", "full output\n150 lines"]) {
      assert.deepEqual(render({ type: "log-only", text }), { terminal: "", log: text + "\n", stream: "stdout" });
    }
  }
});

/** Keep pauses and stops to counted lines that retain the unfinished work. */
test("pauses and stops show run progress and remaining issues", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  const render = createRunReporter({ isTTY: false });
  render({ type: "run-started", total: 10 });
  render({ type: "group-progress", merged: [1, 2, 3] });
  render({ type: "issue-failed", issue: 4, reason: "failed", logPath: "agent.log", excerpt: "" });
  const output = [
    render({ type: "quota-wait", reason: "Codex quota is spent.", until: "06:00" }),
    render({ type: "account-swap", from: "first", to: "second" }),
    render({ type: "end-time-reached" }),
    render({ type: "fatal-stop", reason: "Docker unavailable.\nRestart Docker." }),
  ];
  assert.equal(output.map((line) => line.terminal).join(""), [
    '[3/10 · 1 failed] ⏸ Codex quota is spent. Waiting until 06:00, then continuing.',
    '[3/10 · 1 failed] ⏸ Codex account "first" is out of quota; switching to "second".',
    '[3/10 · 1 failed] ⏸ End time reached · 7 issues left for the next run',
    '[3/10 · 1 failed] ✗ Fatal stop: Docker unavailable. Restart Docker. · 7 issues left for the next run',
    '',
  ].join("\n"));
  assert.equal(output.map((line) => line.log).join(""), output.map((line) => line.terminal).join(""));
});

/** End with the merged tally and retain any permanently failed issues. */
test("done reports PRs and issues with and without failures", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  for (const hasFailure of [false, true]) {
    const render = createRunReporter({ isTTY: false });
    render({ type: "run-started", total: 2 });
    render({ type: "issue-merged", issue: 1, conflicts: 0, unblocked: [] });
    render(hasFailure
      ? { type: "issue-failed", issue: 2, reason: "failed", logPath: "agent.log", excerpt: "" }
      : { type: "issue-merged", issue: 2, conflicts: 0, unblocked: [] });
    const done = render({ type: "run-done", prs: 1 });
    const expected = hasFailure ? "✓ Done · 1 PRs · 1/2 issues · 1 failed\n" : "✓ Done · 1 PRs · 2/2 issues\n";
    assert.equal(done.terminal, expected);
    assert.equal(done.log, expected);
  }
});

/** Show compact token totals while preserving the unchanged table only in the log. */
test("token summaries compact small, thousand and million totals", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  const render = createRunReporter({ isTTY: true });
  for (const [inputTokens, outputTokens, cacheReadTokens, expected] of [
    [1260000, 143000, 31900000, "Tokens: 1.26M in · 143k out · 31.9M cache-read\n"],
    [999, 1000, 12500, "Tokens: 999 in · 1k out · 12.5k cache-read\n"],
    [999999, 0, 0, "Tokens: 1M in · 0 out · 0 cache-read\n"],
  ] as const) {
    const result = render({ type: "token-summary", inputTokens, outputTokens, cacheReadTokens, table: "Issue  Role  Step  Input\n#12    codex 1     1260000" });
    assert.equal(result.terminal, expected);
    assert.equal(result.log, "Token use this run:\nIssue  Role  Step  Input\n#12    codex 1     1260000\n" + expected);
  }
});

/** Colour pause and done glyphs on terminals while keeping every log line plain. */
test("lifecycle glyphs follow the terminal colour switch", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  for (const isTTY of [false, true]) {
    const render = createRunReporter({ isTTY });
    render({ type: "run-started", total: 1 });
    for (const event of [
      { type: "quota-wait", reason: "Claude quota is spent.", until: "06:00" },
      { type: "account-swap", from: "first", to: "second" },
      { type: "end-time-reached" },
      { type: "fatal-stop", reason: "Docker unavailable" },
      { type: "run-done", prs: 0 },
    ] satisfies RunEvent[]) {
      const result = render(event);
      assert.equal(result.terminal.includes("\x1b["), isTTY);
      assert.ok(!result.log.includes("\x1b["));
      assert.equal(result.log.trim().split("\n").length, 1);
    }
  }
});

/** Name spec, solo and fallback headers without branch or blocked-issue lists. */
test("group headers name their purpose and summarize resumed work", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  const render = createRunReporter({ isTTY: false });
  const headers = [
    { title: "Spec: Play any walkthrough", number: 42 },
    { title: "Repair the preview", number: 8 },
    { title: "sandcastle:99", number: 99 },
  ].map((name, i) => render({ type: "group-started", index: i + 1, total: 3,
    ...name, issueCount: 5, alreadyMerged: 2, blocked: 1 }).terminal);
  assert.deepEqual(headers, [
    "\n━━ Group 1/3 · Play any walkthrough (#42)\n   5 issues · 2 already merged · 1 blocked\n",
    "\n━━ Group 2/3 · Repair the preview (#8)\n   5 issues · 2 already merged · 1 blocked\n",
    "\n━━ Group 3/3 · sandcastle:99 (#99)\n   5 issues · 2 already merged · 1 blocked\n",
  ]);
});

/** Keep real-run plans compact and expose every issue and blocker in dry runs. */
test("compact and full plans share spec titles", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  const render = createRunReporter({ isTTY: false });
  const plan = { type: "run-plan" as const, groups: [{ title: "Spec: Preview work", number: 42, issueCount: 2,
    issues: [{ number: 1, title: "First", blockers: [] }, { number: 2, title: "Second", blockers: [1] }] },
    { title: "Repair preview", number: 8, issueCount: 1, issues: [{ number: 8, title: "Repair preview", blockers: [] }] }],
    roles: "Implementer codex test-model · Reviewer claude sonnet/opus · Codex accounts first, second" };
  const compact = render({ ...plan, dryRun: false });
  assert.equal(compact.terminal, "2 groups · 3 issues\n  1. Preview work (#42) · 2\n  2. Repair preview (#8) · 1\n" + plan.roles + "\n");
  const full = render({ ...plan, dryRun: true });
  assert.equal(full.terminal, "2 groups · 3 issues\n  1. Preview work (#42) · 2\n    #1 First\n    #2 Second [blocked by #1]\n  2. Repair preview (#8) · 1\n    #8 Repair preview\n" + plan.roles + "\n");
  assert.equal(compact.log, compact.terminal);
  assert.equal(full.log, full.terminal);
});

/** Finish each published group with its actionable URL and draft status. */
test("PR outcomes render one URL line with colour confined to the terminal", async () => {
  const { createRunReporter } = await import("./runReporter.mts");
  for (const isTTY of [false, true]) {
    const render = createRunReporter({ isTTY });
    const ready = render({ type: "pr-ready", url: "https://example.test/pr/7" });
    assert.equal(ready.log, "   ✓ PR ready for review: https://example.test/pr/7\n");
    assert.equal(ready.terminal.includes("\x1b[32m✓\x1b[0m"), isTTY);
    const draft = render({ type: "pr-left-as-draft", url: "https://example.test/pr/8" });
    assert.equal(draft.terminal, "   PR stays a draft — work outstanding: https://example.test/pr/8\n");
    assert.equal(draft.log, draft.terminal);
  }
});

// Test landing through fake GitHub, git, clock and run-output ports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runLand, type LandPr, type LandPorts } from "./landRun.mts";
import { createRunReporter, type RunEvent } from "./runReporter.mts";
import type { ConflictProbe } from "./conflictProbe.mts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landGit, landMerger, landSandbox, landMergePrompt } from "./landAdapters.mts";
import { catchUpWithRemote, isBehind } from "./gitFacts.mts";
import { IntegrationSandbox } from "./integrationSandbox.mts";
import { openRunState } from "./runState.mts";
import { rolePlan } from "./rolePlan.mts";
import { parseCommandLine } from "./overnight.mts";
import { antigravity } from "./antigravity.mts";

const options = { baseBranch: "main", pollMs: 10 };
function pr(number: number, overrides: Partial<LandPr> = {}): LandPr {
  return { number, title: `PR ${number}`, headRefName: `feature/${number}`, headRefOid: `sha-${number}`,
    baseRefName: "main", state: "OPEN", isDraft: false, isCrossRepository: false, ...overrides };
}
function harness(prs: LandPr[] = []) {
  const events: RunEvent[] = [];
  const terminal: string[] = [];
  const log: string[] = [];
  const render = createRunReporter({ isTTY: false });
  const merged: { number: number; sha: string; title: string }[] = [];
  const pushes: string[] = [];
  const comments: { number: number; body: string }[] = [];
  const dispatches: { branch: string; at: number }[] = [];
  let now = 0;
  let sleeps = 0;
  let released = false;
  let pruned = false;
  const ports: LandPorts = {
    acquireLock: () => () => { released = true; },
    github: {
      listPrs: async () => prs,
      check: async () => "passed",
      failureOutput: async () => assert.fail("only editable red PRs need CI logs"),
      dispatchCi: async (branch) => { dispatches.push({ branch, at: now }); return 123; },
      squashMerge: async (number, sha, title) => { merged.push({ number, sha, title }); },
      comment: async (number, body) => { comments.push({ number, body }); },
    },
    git: {
      probe: async (prs) => matrix(prs),
      containsBase: async () => true,
      canEdit: async () => false,
      needsPreparation: async () => false,
      beginLookahead: async () => undefined,
      mergeBase: async () => assert.fail("up-to-date PR must not be changed"),
      push: async (branch) => { pushes.push(branch); },
    },
    merger: { prepare: async () => assert.fail("another session must never reach the merger") },
    clock: { now: () => now, sleep: async (ms) => { sleeps++; now += ms; } },
    report: (event) => { events.push(event); const output = render(event); terminal.push(output.terminal); log.push(output.log); },
    tokenSummary: () => ({ type: "token-summary", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, table: "" }),
    prune: async () => { pruned = true; },
  };
  return { ports, events, terminal, log, merged, pushes, comments, dispatches,
    get sleeps() { return sleeps; }, get released() { return released; }, get pruned() { return pruned; } };
}

test("a green head containing the base lands without push or wait and finishes through reporter events", async () => {
  const h = harness([pr(3)]);
  assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 0 });
  assert.deepEqual(h.merged, [{ number: 3, sha: "sha-3", title: "PR 3" }]);
  assert.deepEqual(h.pushes, []);
  assert.equal(h.sleeps, 0);
  assert.ok(h.pruned && h.released);
  assert.match(h.terminal.join(""), /✓ #3 landed · PR 3\n/);
  assert.deepEqual(h.events.slice(-2).map((event) => event.type), ["token-summary", "land-done"]);
});


for (const greenAttempt of [1, 2, undefined]) {
  test(`red CI gets at most two repairs and ${greenAttempt ? `lands on repair ${greenAttempt}` : "comments and moves on"}`, async () => {
    const h = harness([pr(1), pr(2)]);
    const repairs: string[] = [];
    const checked: string[] = [];
    h.ports.git.needsPreparation = async (pr) => pr.number === 1;
    h.ports.git.canEdit = async () => true;
    h.ports.github.failureOutput = async (sha, runId) => {
      assert.equal(runId, undefined);
      return `CI failure on ${sha}`;
    };
    h.ports.merger.prepare = async (pr, _baseRef, output) => {
      if (output === undefined) return { sha: "updated" };
      repairs.push(output);
      assert.ok(repairs.length <= 2, "CI repair attempts must be capped");
      return { sha: `repair-${repairs.length}` };
    };
    h.ports.github.check = async (sha) => {
      checked.push(sha);
      if (sha === "sha-1" || sha === "sha-2" || sha === `repair-${greenAttempt}`) return "passed";
      // Each push must wait for its own CI before another repair or merge.
      return checked.filter((value) => value === sha).length === 1 ? "pending" : "failed";
    };
    assert.deepEqual(await runLand(h.ports, options), greenAttempt ? { landed: 2, skipped: 0 } : { landed: 1, skipped: 1 });
    assert.deepEqual(repairs, greenAttempt === 1 ? ["CI failure on updated"] : ["CI failure on updated", "CI failure on repair-1"]);
    assert.deepEqual(h.pushes, Array(1 + (greenAttempt ?? 2)).fill("feature/1"));
    assert.deepEqual(h.dispatches, []);
    if (greenAttempt) {
      assert.deepEqual(h.merged.map((pr) => pr.sha), [`repair-${greenAttempt}`, "sha-2"]);
      assert.deepEqual(h.comments, []);
    } else {
      assert.deepEqual(h.merged.map((pr) => pr.number), [2]);
      assert.equal(h.comments.length, 1);
      assert.equal(h.comments[0].number, 1);
      assert.match(h.comments[0].body, /check failed.*after 2 fix attempts/);
    }
  });
}

test("a post-update red PR held by another session is commented without an agent handoff", async () => {
  const h = harness([pr(1), pr(2)]);
  h.ports.git.needsPreparation = async (pr) => pr.number === 1;
  h.ports.git.mergeBase = async () => ({ sha: "updated" });
  h.ports.github.check = async (sha) => sha === "updated" ? "failed" : "passed";
  assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 1 });
  assert.deepEqual(h.pushes, ["feature/1"]);
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0].body, /check failed.*another session/);
  assert.deepEqual(h.merged.map((pr) => pr.number), [2]);
});

test("landing rechecks edit permission before a further CI repair", async () => {
  const h = harness([pr(1), pr(2)]);
  let repairs = 0;
  h.ports.git.needsPreparation = async (pr) => pr.number === 1;
  h.ports.git.canEdit = async () => repairs === 0;
  h.ports.merger.prepare = async (pr, _baseRef, output) => {
    if (output !== undefined) repairs++;
    return { sha: output === undefined ? "updated" : "repair" };
  };
  h.ports.github.failureOutput = async () => "CI failure";
  h.ports.github.check = async (sha) => ["updated", "repair"].includes(sha) ? "failed" : "passed";
  assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 1 });
  assert.equal(repairs, 1);
  assert.deepEqual(h.pushes, ["feature/1", "feature/1"]);
  assert.match(h.comments[0].body, /another session/);
});

test("a failed fresh CI run is passed to the merger and its run ID is cleared after the repair push", async () => {
  const h = harness([pr(1)]);
  let repairs = 0;
  h.ports.git.needsPreparation = async () => true;
  h.ports.git.canEdit = async () => true;
  h.ports.merger.prepare = async (pr, _baseRef, output) => {
    if (output !== undefined) {
      assert.equal(output, "fresh CI failure");
      repairs++;
    }
    return { sha: output === undefined ? "updated" : "repair" };
  };
  h.ports.github.check = async (sha, runId) => {
    assert.ok(h.sleeps < 50);
    if (sha === "sha-1") return "passed";
    if (sha === "repair") {
      assert.equal(runId, undefined);
      return "passed";
    }
    return runId === undefined ? "pending" : "failed";
  };
  h.ports.github.failureOutput = async (sha, runId) => {
    assert.equal(sha, "updated");
    assert.equal(runId, 123);
    return "fresh CI failure";
  };
  assert.deepEqual(await runLand(h.ports, { ...options, pollMs: 60_000 }), { landed: 1, skipped: 0 });
  assert.equal(repairs, 1);
  assert.equal(h.dispatches.length, 1);
  assert.equal(h.merged[0].sha, "repair");
});

for (const replayConflicts of [false, true]) test(`lookahead stays local during CI and ${replayConflicts ? "repairs remaining conflicts" : "replays without another agent"} at its turn`, async () => {
  const h = harness([pr(1), pr(2), pr(3)]);
  const prepared: string[] = [];
  const previewed: number[] = [];
  let restored = false;
  h.ports.git.canEdit = async () => true;
  h.ports.git.needsPreparation = async (pr) => pr.number !== 3;
  h.ports.github.check = async (sha) => sha === "sha-2" || (sha === "ci-1" && !h.sleeps) ? "pending" : "passed";
  h.ports.git.beginLookahead = async (pr, ahead) => {
    previewed.push(pr.number);
    assert.equal(pr.number, 2);
    assert.equal(ahead, "ci-1");
    assert.deepEqual(h.merged, []);
    return { baseRef: ahead, restore: () => { restored = true; } };
  };
  h.ports.merger.prepare = async (pr, baseRef) => {
    if (pr.number === 1) return { sha: "ci-1" };
    prepared.push(baseRef ?? "main");
    if (baseRef) {
      assert.deepEqual(h.pushes, ["feature/1"]);
      assert.deepEqual(h.merged, []);
      return { sha: "local-preview" };
    }
    assert.ok(restored);
    assert.equal(h.merged.length, 1);
    return { sha: "repaired-2" };
  };
  h.ports.git.mergeBase = async () => {
    assert.ok(restored);
    assert.equal(h.merged.length, 1);
    return replayConflicts ? { conflict: true } : { sha: "replayed-2" };
  };
  assert.deepEqual(await runLand(h.ports, options), { landed: 3, skipped: 0 });
  assert.deepEqual(previewed, [2]);
  assert.deepEqual(prepared, replayConflicts ? ["ci-1", "main"] : ["ci-1"]);
  assert.deepEqual(h.pushes, ["feature/1", "feature/2"]);
  assert.equal(h.merged[1].sha, replayConflicts ? "repaired-2" : "replayed-2");
});

for (const editable of [false, true]) test(`lookahead stops at the next PR when it is ${editable ? "clean" : "owned by another session"}`, async () => {
  const h = harness([pr(1), pr(2), pr(3)]);
  const inspected: number[] = [];
  h.ports.git.canEdit = async (pr) => pr.number !== 2 || editable;
  h.ports.git.needsPreparation = async (pr) => pr.number === 1;
  h.ports.merger.prepare = async () => ({ sha: "ci-1" });
  h.ports.github.check = async (sha) => sha === "ci-1" && !h.sleeps ? "pending" : "passed";
  h.ports.git.beginLookahead = async (pr) => { inspected.push(pr.number); return undefined; };
  await runLand(h.ports, options);
  assert.deepEqual(inspected, editable ? [2] : []);
  assert.deepEqual(h.pushes, ["feature/1"]);
});

test("lookahead uses the prepared head now in CI and restores it when landing stops", async () => {
  const h = harness([pr(1), pr(2)]);
  let restored = false;
  h.ports.git.canEdit = async () => true;
  h.ports.git.needsPreparation = async () => true;
  h.ports.merger.prepare = async (pr, base) => {
    assert.equal(base, pr.number === 1 ? undefined : "prepared-1");
    if (pr.number === 2) assert.deepEqual(h.pushes, ["feature/1"]);
    return { sha: `prepared-${pr.number}` };
  };
  h.ports.git.beginLookahead = async (pr, ahead) => {
    assert.equal(pr.number, 2);
    assert.equal(ahead, "prepared-1");
    return { baseRef: ahead, restore: () => { restored = true; } };
  };
  h.ports.github.check = async (sha) => sha === "prepared-1" ? (h.sleeps ? "passed" : "pending") : "passed";
  h.ports.github.squashMerge = async () => { throw new Error("merge refused"); };
  await assert.rejects(runLand(h.ports, options), /merge refused/);
  assert.ok(restored && h.released);
  assert.deepEqual(h.pushes, ["feature/1"]);
});

test("a stalled check dispatches once after 45 minutes and lands when the fresh run is green", async () => {
  const h = harness([pr(1)]);
  h.ports.git.mergeBase = async () => ({ sha: "new-1" });
  h.ports.github.check = async (sha, runId) => {
    assert.ok(h.sleeps < 50, "wait must dispatch fresh CI instead of polling forever");
    if (runId === undefined) return "pending";
    assert.equal(sha, "new-1");
    assert.equal(runId, 123);
    return h.sleeps < 47 ? "pending" : "passed";
  };
  assert.deepEqual(await runLand(h.ports, { ...options, pollMs: 60_000 }), { landed: 1, skipped: 0 });
  assert.deepEqual(h.dispatches, [{ branch: "feature/1", at: 46 * 60_000 }]);
  assert.deepEqual(h.merged, [{ number: 1, sha: "new-1", title: "PR 1" }]);
  assert.deepEqual(h.comments, []);
});

test("a second stall comments and skips the PR, then the next PR gets its own fresh CI allowance", async () => {
  const h = harness([pr(1), pr(2)]);
  h.ports.git.mergeBase = async (pr) => ({ sha: `new-${pr.number}` });
  h.ports.github.check = async (sha, runId) => {
    assert.ok(h.sleeps < 150, "a second stall must end the wait");
    return sha === "new-2" && runId !== undefined ? "passed" : "pending";
  };
  assert.deepEqual(await runLand(h.ports, { ...options, pollMs: 60_000 }), { landed: 1, skipped: 1 });
  assert.deepEqual(h.dispatches, [
    { branch: "feature/1", at: 46 * 60_000 },
    { branch: "feature/2", at: 138 * 60_000 },
  ]);
  assert.equal(h.comments.length, 1);
  assert.equal(h.comments[0].number, 1);
  assert.match(h.comments[0].body, /Sandcastle land skipped this PR: check stalled.*45 minutes.*fresh CI run 123/);
  assert.deepEqual(h.merged, [{ number: 2, sha: "new-2", title: "PR 2" }]);
  assert.ok(h.pruned && h.released);
});

test("a check that finishes at 45 minutes lands without dispatching CI", async () => {
  const h = harness([pr(1)]);
  h.ports.git.mergeBase = async () => ({ sha: "new-1" });
  h.ports.github.check = async () => h.sleeps < 45 ? "pending" : "passed";
  assert.deepEqual(await runLand(h.ports, { ...options, pollMs: 60_000 }), { landed: 1, skipped: 0 });
  assert.deepEqual(h.dispatches, []);
});

test("a failed fresh run skips the PR without dispatching another run", async () => {
  const h = harness([pr(1), pr(2)]);
  h.ports.git.mergeBase = async (pr) => ({ sha: `new-${pr.number}` });
  h.ports.github.check = async (sha, runId) => {
    assert.ok(h.sleeps < 50, "fresh CI must be dispatched");
    if (sha === "sha-2") return "passed";
    return runId === undefined ? "pending" : "failed";
  };
  assert.deepEqual(await runLand(h.ports, { ...options, pollMs: 60_000 }), { landed: 1, skipped: 1 });
  assert.deepEqual(h.dispatches, [{ branch: "feature/1", at: 46 * 60_000 }]);
  assert.match(h.comments[0].body, /check failed on new-1/);
  assert.equal(h.merged[0].number, 2);
});

function matrix(prs: readonly LandPr[], baseConflicts: number[] = [], pairConflicts: number[][] = []): ConflictProbe {
  return {
    base: prs.map((pr) => ({ head: pr.headRefOid, clean: !baseConflicts.includes(pr.number) })),
    pairs: prs.flatMap((left, index) => prs.slice(index + 1).map((right) => ({
      left: left.headRefOid, right: right.headRefOid,
      clean: !pairConflicts.some((pair) => pair.includes(left.number) && pair.includes(right.number)),
    }))),
  };
}

test("landing prefers clean base and predecessor pairs, then PR number, and replans after each merge", async () => {
  const h = harness([pr(4), pr(3), pr(2), pr(1)]);
  const probed: number[][] = [];
  h.ports.git.probe = async (prs, base) => {
    assert.equal(base, "main");
    probed.push(prs.map((pr) => pr.number));
    return h.merged.length === 0 ? matrix(prs, [1], [[2, 3]]) : matrix(prs, [1, 3]);
  };
  await runLand(h.ports, options);
  assert.deepEqual(h.merged.map((pr) => pr.number), [2, 4, 1, 3]);
  assert.deepEqual(probed, [[1, 2, 3, 4], [1, 3, 4], [1, 3], [3], []]);
  const output = h.terminal.join("");
  assert.match(output, /Planned order: #2 → #4 → #3 → #1/);
  assert.match(output, /Planned order: #4 → #1 → #3/);
  assert.equal(output.match(/Conflict matrix/g)?.length, 5);
});

test("dry run prints only the eligible queue, matrix and order without landing side effects", async () => {
  const h = harness([pr(3, { isDraft: true }), pr(2), pr(1)]);
  h.ports.git.probe = async (prs) => matrix(prs, [1]);
  h.ports.git.containsBase = async () => assert.fail("dry run must not prepare a merge");
  h.ports.github.check = async () => assert.fail("dry run must not poll checks");
  await runLand(h.ports, { ...options, dryRun: true });
  assert.deepEqual(h.merged, []);
  assert.deepEqual(h.pushes, []);
  assert.deepEqual(h.comments, []);
  assert.equal(h.pruned, false);
  assert.equal(h.sleeps, 0);
  assert.ok(h.released);
  const output = h.terminal.join("");
  assert.match(output, /Eligible queue: #1, #2/);
  assert.match(output, /Conflict matrix/);
  assert.match(output, /#1\s+conflict/);
  assert.match(output, /Planned order: #2 → #1/);
  assert.doesNotMatch(output, /#3/);
  assert.match(output, /SANDCASTLE_DRY_RUN=1/);
});

test("startup eligibility excludes drafts, forks, closed PRs and other bases, in number order", async () => {
  const h = harness([pr(9), pr(2), pr(1, { isDraft: true }), pr(3, { isCrossRepository: true }),
    pr(4, { baseRefName: "release" }), pr(5, { state: "CLOSED" })]);
  const touched: number[] = [];
  h.ports.git.needsPreparation = async (pr) => { touched.push(pr.number); return false; };
  h.ports.github.squashMerge = async (number) => { touched.push(number); };
  assert.deepEqual(await runLand(h.ports, options), { landed: 2, skipped: 0 });
  assert.deepEqual(touched, [2, 2, 9, 9]);
});

test("re-listing lands a PR marked ready while another PR waits for CI", async () => {
  const h = harness();
  let lists = 0;
  h.ports.github.listPrs = async () => {
    lists++;
    return [pr(1), pr(2, { isDraft: h.sleeps === 0 })];
  };
  h.ports.git.mergeBase = async () => ({ sha: "new-1" });
  h.ports.github.check = async () => h.sleeps === 0 ? "pending" : "passed";
  assert.deepEqual(await runLand(h.ports, options), { landed: 2, skipped: 0 });
  assert.deepEqual(h.merged.map((pr) => pr.number), [1, 2]);
  assert.equal(lists, 3);
});

test("ONLY keeps the startup queue even when a named PR becomes ready mid-run", async () => {
  const prs = [pr(1), pr(2, { isDraft: true }), pr(3)];
  const h = harness(prs);
  let lists = 0;
  h.ports.github.listPrs = async () => { lists++; return prs; };
  h.ports.git.containsBase = async () => { prs[1].isDraft = false; return true; };
  assert.deepEqual(await runLand(h.ports, { ...options, only: [1, 2] }), { landed: 1, skipped: 0 });
  assert.deepEqual(h.merged.map((pr) => pr.number), [1]);
  assert.equal(lists, 1);
});

test("re-listing never retries a skipped PR even when its head changes", async () => {
  const h = harness();
  h.ports.github.listPrs = async () => [pr(1, { headRefOid: h.merged.length ? "repaired-1" : "sha-1" }), pr(2)];
  h.ports.git.needsPreparation = async (pr) => pr.number === 1;
  h.ports.git.mergeBase = async () => ({ conflict: true });
  assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 1 });
  assert.deepEqual(h.comments.map((comment) => comment.number), [1]);
  assert.deepEqual(h.merged.map((pr) => pr.number), [2]);
});

test("at or past the deadline no PR starts, including when planning reaches the deadline", async () => {
  for (const endAt of [9, 10]) {
    const h = harness([pr(1)]);
    h.ports.git.probe = async (prs) => { await h.ports.clock.sleep(10); return matrix(prs); };
    h.ports.git.containsBase = async () => assert.fail("deadline must prevent starting a PR");
    assert.deepEqual(await runLand(h.ports, { ...options, endAt }), { landed: 0, skipped: 0 });
    assert.ok(h.pruned && h.released);
    assert.deepEqual(h.events.slice(-2).map((event) => event.type), ["token-summary", "land-done"]);
  }
});

test("a PR waiting for CI finishes past the deadline, then pruning and the usual end line run", async () => {
  for (const filters of [{}, { only: [1, 2] }]) {
    const h = harness([pr(1), pr(2)]);
    h.ports.git.mergeBase = async () => ({ sha: "new-1" });
    h.ports.github.check = async () => h.sleeps < 2 ? "pending" : "passed";
    h.ports.git.containsBase = async (pr) => {
      assert.equal(pr.number, 1, "no new PR may start past the deadline");
      return true;
    };
    assert.deepEqual(await runLand(h.ports, { ...options, ...filters, endAt: 10 }), { landed: 1, skipped: 0 });
    assert.equal(h.sleeps, 2);
    assert.deepEqual(h.merged.map((pr) => pr.number), [1]);
    assert.ok(h.pruned && h.released);
    assert.deepEqual(h.events.slice(-2).map((event) => event.type), ["token-summary", "land-done"]);
    assert.match(h.terminal.join(""), /Done · 1 landed · 0 skipped\n$/);
  }
});

test("behind PR pushes exactly once and waits for its new SHA before the next PR starts", async () => {
  const h = harness([pr(2), pr(1)]);
  h.ports.git.needsPreparation = async (pr) => {
    if (pr.number === 2) assert.equal(h.merged.length, 1);
    return pr.number !== 2;
  };
  h.ports.git.mergeBase = async () => ({ sha: "new-1" });
  h.ports.github.check = async (sha) => sha === "new-1" && h.sleeps < 2 ? "pending" : "passed";
  await runLand(h.ports, options);
  assert.deepEqual(h.pushes, ["feature/1"]);
  assert.deepEqual(h.merged, [{ number: 1, sha: "new-1", title: "PR 1" }, { number: 2, sha: "sha-2", title: "PR 2" }]);
  assert.equal(h.sleeps, 2);
  assert.match(h.log.join(""), /waiting for check on new-1/);
  assert.doesNotMatch(h.terminal.join(""), /waiting|green|merging/);
});

for (const [filters, expected] of [
  [{ skip: [1, 3] }, [2, 4]],
  [{ only: [4, 2, 5, 6, 99] }, [2, 4]],
  [{ only: [99] }, []],
] as const) test(`PR filters ${JSON.stringify(filters)} leave excluded PRs untouched`, async (t) => {
  for (const check of ["passed", "failed"] as const) {
    await t.test(`${check} checks`, async () => {
      const h = harness([pr(4), pr(3), pr(2), pr(1), pr(5, { isDraft: true }), pr(6, { isCrossRepository: true })]);
      h.ports.git.containsBase = async (pr) => {
        assert.ok(expected.some((number) => number === pr.number), `excluded PR #${pr.number} must not be inspected`);
        return false;
      };
      h.ports.git.needsPreparation = async (pr) => !await h.ports.git.containsBase(pr, "main");
      h.ports.git.mergeBase = async (pr) => ({ sha: `new-${pr.number}` });
      h.ports.github.check = async () => check;
      const result = await runLand(h.ports, { ...options, ...filters });
      assert.deepEqual(h.pushes, expected.map((number) => `feature/${number}`));
      if (check === "passed") {
        assert.deepEqual(result, { landed: expected.length, skipped: 0 });
        assert.deepEqual(h.merged, expected.map((number) => ({ number, sha: `new-${number}`, title: `PR ${number}` })));
        assert.deepEqual(h.comments, []);
      } else {
        assert.deepEqual(result, { landed: 0, skipped: expected.length });
        assert.deepEqual(h.comments.map((comment) => comment.number), expected);
        assert.deepEqual(h.merged, []);
      }
    });
  }
});

test("skip and only together stop before acquiring the lock or using any port", async () => {
  const h = harness([pr(1)]);
  h.ports.acquireLock = () => assert.fail("invalid filters must stop before any port");
  await assert.rejects(runLand(h.ports, { ...options, skip: [1], only: [2] }), /--skip.*--only/);
  assert.deepEqual(h.events, []);
});

test("dry run reports only the PRs allowed by the filters", async () => {
  const h = harness([pr(1), pr(2)]);
  await runLand(h.ports, { ...options, dryRun: true, only: [2] });
  assert.match(h.terminal.join(""), /#2/);
  assert.doesNotMatch(h.terminal.join(""), /#1/);
  assert.deepEqual(h.merged, []);
});

test("conflicts and red checks receive skip comments while the queue carries on", async () => {
  const h = harness([pr(1), pr(2), pr(3)]);
  h.ports.git.needsPreparation = async (pr) => pr.number !== 3;
  h.ports.git.mergeBase = async (pr) => pr.number === 1 ? { conflict: true } : { sha: "red-2" };
  h.ports.github.check = async (sha) => {
    if (sha !== "red-2") return "passed";
    return h.sleeps ? "failed" : "pending";
  };
  assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 2 });
  assert.deepEqual(h.pushes, ["feature/2"]);
  assert.deepEqual(h.comments.map((comment) => comment.number), [1, 2]);
  assert.match(h.comments[0].body, /main conflicts.*finished in its own session/);
  assert.match(h.comments[1].body, /check failed on red-2/);
  assert.equal(h.merged[0].number, 3);
  assert.equal(h.terminal.join("").split("\n").filter((line) => /skipped ·/.test(line)).length, 2);
});

test("an editable PR is repaired by the fake merger before its single push and green merge", async () => {
  const h = harness([pr(1), pr(2)]);
  const prepared: number[] = [];
  h.ports.git.canEdit = async () => true;
  h.ports.git.needsPreparation = async (pr) => pr.number !== 2;
  h.ports.merger.prepare = async (pr) => {
    prepared.push(pr.number);
    assert.deepEqual(h.pushes, []);
    return { sha: "resolved-1" };
  };
  h.ports.github.check = async (sha) => sha === "resolved-1" && !h.sleeps ? "pending" : "passed";
  assert.deepEqual(await runLand(h.ports, options), { landed: 2, skipped: 0 });
  assert.deepEqual(prepared, [1]);
  assert.deepEqual(h.pushes, ["feature/1"]);
  assert.deepEqual(h.merged.map(({ sha }) => sha), ["resolved-1", "sha-2"]);
});

test("a red editable head gets checked and repaired before pushing", async () => {
  const h = harness([pr(1)]);
  h.ports.git.canEdit = async () => true;
  h.ports.github.check = async (sha) => sha === "sha-1" ? "failed" : "passed";
  h.ports.merger.prepare = async () => ({ sha: "fixed-1" });
  await runLand(h.ports, options);
  assert.deepEqual(h.pushes, ["feature/1"]);
  assert.equal(h.merged[0].sha, "fixed-1");
});

test("landing reports the token usage recorded during its merger hand-off", async () => {
  const h = harness([pr(1)]);
  const summary = { type: "token-summary", inputTokens: 1200, outputTokens: 75, cacheReadTokens: 300, table: "merger usage" } as const;
  h.ports.git.needsPreparation = async () => true;
  h.ports.git.canEdit = async () => true;
  h.ports.merger.prepare = async () => {
    h.ports.tokenSummary = () => summary;
    return { sha: "resolved-1" };
  };
  await runLand(h.ports, options);
  assert.deepEqual(h.events.at(-2), summary);
  assert.match(h.terminal.join(""), /Tokens: 1.2k in · 75 out · 300 cache-read/);
  assert.match(h.log.join(""), /merger usage/);
});

test("a held lock stops before listing PRs and names the holder", async () => {
  const h = harness();
  h.ports.acquireLock = () => { throw new Error("Sandcastle run lock held by PID 123."); };
  h.ports.github.listPrs = async () => assert.fail("must stop before GitHub");
  await assert.rejects(runLand(h.ports, options), /held by PID 123/);
  assert.equal(h.pruned, false);
});

test("an empty queue still prunes and reports zero totals; failures release the lock", async () => {
  const h = harness();
  assert.deepEqual(await runLand(h.ports, options), { landed: 0, skipped: 0 });
  assert.ok(h.pruned && h.released);
  const broken = harness([pr(1)]);
  broken.ports.github.squashMerge = async () => { throw new Error("merge refused"); };
  await assert.rejects(runLand(broken.ports, options), /merge refused/);
  assert.ok(broken.released);
  assert.equal(broken.pruned, false);
});

for (const [branch, kind, lateUpdate, ciRed] of [["sandcastle/batch-42", "agy", false, false], ["fix/42", "codex", false, false], ["fix/late-update", "codex", true, false], ["fix/ci-red", "codex", false, true]] as const) {
  test(`land repairs ${branch} in its kept worktree with the ${kind} merger and includes the diverged push`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "land-merger-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const gitAt = (at: string, ...args: string[]) => execFileSync("git", args,
      { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    gitAt(root, "init", "--bare", "remote.git");
    gitAt(root, "clone", "remote.git", "repo");
    const cwd = join(root, "repo");
    const git = (...args: string[]) => gitAt(cwd, ...args);
    git("config", "user.name", "Land test");
    git("config", "user.email", "land@example.test");
    git("config", "core.hooksPath", "/dev/null");
    git("checkout", "-b", "main");
    const commit = (at: string, file: string, value: string) => {
      writeFileSync(join(at, file), value);
      gitAt(at, "add", file);
      gitAt(at, "commit", "-m", file);
    };
    commit(cwd, "shared.txt", "initial\n");
    git("push", "origin", "main");
    git("checkout", "-b", branch);
    commit(cwd, "shared.txt", "branch\n");
    git("push", "origin", branch);
    const tree = join(cwd, ".sandcastle/worktrees", branch.replaceAll("/", "-"));
    mkdirSync(join(cwd, ".sandcastle/worktrees"), { recursive: true });
    git("checkout", "main");
    git("worktree", "add", tree, branch);
    commit(tree, "local.txt", "kept local work\n");
    git("checkout", "-b", "remote-update", `origin/${branch}`);
    commit(cwd, "remote.txt", "pushed work\n");
    git("push", "origin", `HEAD:refs/heads/${branch}`);
    const pushed = git("rev-parse", "HEAD");
    git("checkout", "main");
    commit(cwd, "shared.txt", "shipped main work\n");
    git("push", "origin", "main");
    const h = harness([pr(1, { headRefName: branch, headRefOid: pushed })]);
    const githubCall = async <T>(call: () => T | Promise<T>) => call();
    const report = h.ports.report;
    h.ports.git = landGit(cwd, githubCall, () => {});
    h.ports.github.check = async () => ciRed && h.pushes.length === 1 ? "failed" : "passed";
    h.ports.github.failureOutput = async () => "CI-only failure tail";
    const push = h.ports.git.push;
    h.ports.git.push = async (head, sha) => { h.pushes.push(head); await push(head, sha); };
    const selected: string[] = [];
    const prompts = { merge: "batch-prompt", mergeBranch: "branch-prompt" };
    const plan = rolePlan(parseCommandLine(["land", "--merger", kind]));
    let runs = 0;
    let fetches = 0;
    h.ports.merger = landMerger({
      git: {
        branchesMatching: () => [branch],
        createBranch: () => assert.fail("kept branch already exists"),
        catchUp: () => {
          if (lateUpdate && ++fetches === 2) {
            const remoteTree = join(root, "remote-writer");
            git("worktree", "add", "-b", "late-push", remoteTree, branch);
            commit(remoteTree, "late.txt", "broken\n");
            gitAt(remoteTree, "push", "origin", `HEAD:refs/heads/${branch}`);
            git("worktree", "remove", remoteTree);
          }
          git("fetch", "origin", branch);
          return catchUpWithRemote(cwd, branch, `origin/${branch}`, ".sandcastle/worktrees");
        },
        isBehindBase: (head) => isBehind(cwd, head, "origin/main"),
      },
      prTitle: async () => "PR title",
      createIntegrationSandbox: (head) => new IntegrationSandbox(head, {
        openSandbox: async () => landSandbox({
          worktreePath: tree,
          exec: async () => {
            const broken = existsSync(join(tree, "late.txt")) && readFileSync(join(tree, "late.txt"), "utf8") === "broken\n";
            return { exitCode: broken ? 1 : 0, stdout: broken ? "late pushed copy fails check" : "", stderr: "" };
          },
          close: async () => {},
          run: async (request) => {
            runs++;
            assert.equal(request.promptFile, branch.startsWith("sandcastle/batch-") ? "batch-prompt" : "branch-prompt");
            assert.equal(request.logging?.path, join(root, `merger-${runs}.log`));
            assert.equal(readFileSync(join(tree, "remote.txt"), "utf8"), "pushed work\n");
            const pinned = request.promptArgs.CONFLICTED.match(/\(([a-f0-9]{8})\)/)?.[1];
            if (runs === 1) {
              assert.ok(pinned);
              gitAt(tree, "merge", "--no-ff", "--no-edit", "-Xtheirs", pinned);
            } else if (ciRed) {
              assert.equal(request.promptArgs.CHECK_OUTPUT, "CI-only failure tail");
              commit(tree, "ci.txt", "fixed\n");
            } else {
              assert.match(request.promptArgs.CHECK_OUTPUT, /late pushed copy fails check/);
              commit(tree, "late.txt", "fixed\n");
            }
            return { stdout: "<promise>COMPLETE</promise>", iterations: [] };
          },
        }, pr(1), () => join(root, `merger-${runs + 1}.log`), report),
        agentFor: (role) => { selected.push(role.kind); return antigravity("fake"); },
        withCheckSlot: (work) => work(),
        ciHasPassedBase: () => false,
        runState: openRunState(join(root, "cache")),
        recordRoleUsage: () => {},
      }, {
        cwd, baseRef: "origin/main", rolePlan: plan,
        check: { command: "check", label: "check", tailChars: 100 },
        prompts: { merge: landMergePrompt(head, prompts), pr: "unused" },
      }),
      headSha: (head) => git("rev-parse", head),
      githubCall,
      report,
    }, "origin/main");
    assert.deepEqual(await runLand(h.ports, options), { landed: 1, skipped: 0 });
    assert.equal(runs, lateUpdate || ciRed ? 2 : 1);
    assert.deepEqual(selected, Array(runs).fill(kind));
    assert.deepEqual(h.pushes, ciRed ? [branch, branch] : [branch]);
    assert.equal(h.merged.length, 1);
    assert.equal(git("ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0], h.merged[0].sha);
    assert.equal(readFileSync(join(tree, "shared.txt"), "utf8"), "shipped main work\n");
    assert.equal(readFileSync(join(tree, "local.txt"), "utf8"), "kept local work\n");
    const handoffs = h.terminal.join("").split("\n").filter((line) => /merger ·/.test(line));
    assert.deepEqual(handoffs, Array.from({ length: runs }, (_, index) => `#1: merger · ${join(root, `merger-${index + 1}.log`)}`));
    if (lateUpdate) assert.equal(readFileSync(join(tree, "late.txt"), "utf8"), "fixed\n");
    assert.equal(gitAt(tree, "status", "--porcelain"), "");
  });
}

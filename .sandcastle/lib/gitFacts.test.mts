// Tests for the git-backed module against throwaway repositories.
//
// Each test builds its own repo in a temp directory — a main, an integration
// branch, issue branches — and asserts what the module concludes, not which
// git commands it ran.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { probeConflicts } from "./conflictProbe.mts";

import {
  catchUpWithRemote,
  foreignWorktreeHolding,
  doneIssues,
  gitAnswered,
  hasImplementerComplete,
  hasReviewerComplete,
  isBatchBranchShipped,
  isBehind,
  isStale,
  markDone,
  markImplementerComplete,
  markPrWritten,
  markReviewerComplete,
  mergeEach,
  prunableBranches,
  readyToMerge,
  recordedPr,
  saveWorktree,
  cleanTree,
  unfinishedBranches,
} from "./gitFacts.mts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

/** A throwaway repo with an initial commit on `main`, cleaned up after the test. */
function makeRepo(): { dir: string; cleanup: () => void } {
  // Canonical, so paths match what git reports (macOS /var is a symlink to /private/var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gitfacts-test-")));
  git(dir, ["init", "--initial-branch=main", "--quiet"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "README.md"), "root\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "root", "--quiet"]);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function commitFile(cwd: string, name: string, contents: string, message: string): void {
  writeFileSync(join(cwd, name), contents);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--quiet"]);
}

test("the conflict probe distinguishes clean and conflicting PR heads against the base", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "conflicting", "main", "--quiet"]);
    commitFile(dir, "README.md", "PR change\n", "change shared file");
    git(dir, ["checkout", "-b", "clean", "main", "--quiet"]);
    commitFile(dir, "new.txt", "independent\n", "add independent file");
    git(dir, ["checkout", "main", "--quiet"]);
    commitFile(dir, "README.md", "base change\n", "advance base");

    assert.deepEqual(probeConflicts(dir, "main", ["clean", "conflicting"]).base, [
      { head: "clean", clean: true },
      { head: "conflicting", clean: false },
    ]);
  } finally {
    cleanup();
  }
});

test("the conflict probe reports every PR pair independently of PR conflicts with the base", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "one", "main", "--quiet"]);
    commitFile(dir, "README.md", "one\n", "first PR");
    git(dir, ["checkout", "-b", "two", "main", "--quiet"]);
    commitFile(dir, "README.md", "two\n", "second PR");
    git(dir, ["checkout", "-b", "three", "main", "--quiet"]);
    commitFile(dir, "independent.txt", "three\n", "third PR");
    git(dir, ["checkout", "main", "--quiet"]);

    assert.deepEqual(probeConflicts(dir, "main", ["one", "two", "three"]), {
      base: [
        { head: "one", clean: true },
        { head: "two", clean: true },
        { head: "three", clean: true },
      ],
      pairs: [
        { left: "one", right: "two", clean: false },
        { left: "one", right: "three", clean: true },
        { left: "two", right: "three", clean: true },
      ],
    });
  } finally {
    cleanup();
  }
});

function worktreeFiles(dir: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (file.name === ".git") continue;
    const path = join(dir, file.name);
    if (file.isDirectory()) {
      for (const [nested, bytes] of Object.entries(worktreeFiles(path))) {
        files[join(file.name, nested)] = bytes;
      }
    } else {
      files[file.name] = readFileSync(path);
    }
  }
  return files;
}

test("clean, conflicting and failed probes preserve refs, dirty worktrees and index bytes", () => {
  const { dir, cleanup } = makeRepo();
  const worktree = join(dir, "linked");
  try {
    git(dir, ["checkout", "-b", "one", "main", "--quiet"]);
    commitFile(dir, "README.md", "one\n", "first PR");
    git(dir, ["checkout", "-b", "two", "main", "--quiet"]);
    commitFile(dir, "README.md", "two\n", "second PR");
    git(dir, ["checkout", "-b", "three", "main", "--quiet"]);
    commitFile(dir, "independent.txt", "three\n", "third PR");
    git(dir, ["checkout", "main", "--quiet"]);
    commitFile(dir, "README.md", "base\n", "advance base");
    git(dir, ["worktree", "add", "--quiet", worktree, "one"]);
    for (const cwd of [dir, worktree]) {
      writeFileSync(join(cwd, "README.md"), "staged\n");
      git(cwd, ["add", "README.md"]);
      writeFileSync(join(cwd, "README.md"), "unstaged\n");
      writeFileSync(join(cwd, "loose.txt"), "untracked\n");
    }
    const state = () => ({
      refs: git(dir, ["for-each-ref"]),
      worktrees: git(dir, ["worktree", "list", "--porcelain"]),
      checkouts: [dir, worktree].map((cwd) => ({
        head: readFileSync(resolve(cwd, git(cwd, ["rev-parse", "--git-path", "HEAD"]))),
        index: readFileSync(resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]))),
        files: worktreeFiles(cwd),
      })),
    });
    const before = state();
    const expected = {
      base: [
        { head: "one", clean: false },
        { head: "two", clean: false },
        { head: "three", clean: true },
      ],
      pairs: [
        { left: "one", right: "two", clean: false },
        { left: "one", right: "three", clean: true },
        { left: "two", right: "three", clean: true },
      ],
    };

    for (const cwd of [dir, worktree]) {
      assert.deepEqual(probeConflicts(cwd, "main", ["one", "two", "three"]), expected);
      assert.deepEqual(state(), before);
      assert.throws(() => probeConflicts(cwd, "missing-base", ["one"]));
      assert.throws(() => probeConflicts(cwd, "main", ["missing-head"]));
      assert.deepEqual(state(), before);
    }
  } finally {
    cleanup();
  }
});

test("the conflict probe accepts empty and single-head queues and commit IDs", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const commit = git(dir, ["rev-parse", "HEAD"]);
    assert.deepEqual(probeConflicts(dir, commit, []), { base: [], pairs: [] });
    assert.deepEqual(probeConflicts(dir, commit, [commit]), {
      base: [{ head: commit, clean: true }],
      pairs: [],
    });
  } finally {
    cleanup();
  }
});

test("rerere replays a lookahead base-into-PR resolution after the preceding PR is squash-merged", () => {
  const { dir, cleanup } = makeRepo();
  const preview = join(dir, "preview");
  try {
    git(dir, ["config", "rerere.enabled", "true"]);
    git(dir, ["config", "rerere.autoUpdate", "true"]);
    git(dir, ["checkout", "-b", "ahead", "main", "--quiet"]);
    commitFile(dir, "README.md", "ahead\n", "first PR shared change");
    commitFile(dir, "ahead.txt", "ahead only\n", "first PR second commit");
    git(dir, ["checkout", "-b", "behind", "main", "--quiet"]);
    commitFile(dir, "README.md", "behind\n", "second PR shared change");
    commitFile(dir, "behind.txt", "behind only\n", "second PR second commit");
    const originalHead = git(dir, ["rev-parse", "behind"]);

    git(dir, ["checkout", "-b", "lookahead-base", "main", "--quiet"]);
    git(dir, ["merge", "--no-ff", "--no-edit", "ahead", "--quiet"]);
    git(dir, ["worktree", "add", "--detach", "--quiet", preview, "behind"]);
    const first = spawnSync("git", ["merge", "--no-commit", "--no-ff", "lookahead-base"], {
      cwd: preview, encoding: "utf8",
    });
    assert.equal(first.status, 1, first.stderr);
    assert.equal(git(preview, ["diff", "--name-only", "--diff-filter=U"]), "README.md");
    writeFileSync(join(preview, "README.md"), "ahead and behind\n");
    git(preview, ["rerere"]);
    git(preview, ["merge", "--abort"]);
    assert.equal(git(dir, ["rev-parse", "behind"]), originalHead);

    git(dir, ["checkout", "main", "--quiet"]);
    git(dir, ["merge", "--squash", "ahead", "--quiet"]);
    git(dir, ["commit", "-m", "squash first PR", "--quiet"]);
    assert.notEqual(git(dir, ["rev-parse", "main"]), git(dir, ["rev-parse", "lookahead-base"]));
    assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", "ahead", "main"], { cwd: dir }).status, 1);
    assert.deepEqual(probeConflicts(dir, "main", ["behind"]).base, [{ head: "behind", clean: false }]);

    git(dir, ["checkout", "behind", "--quiet"]);
    const replay = spawnSync("git", ["merge", "--no-commit", "--no-ff", "main"], {
      cwd: dir, encoding: "utf8",
    });
    // Merge still exits 1 after rerere resolves and stages every conflict.
    assert.equal(replay.status, 1, replay.stderr);
    assert.equal(git(dir, ["ls-files", "--unmerged"]), "");
    assert.equal(git(dir, ["rerere", "remaining"]), "");
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "ahead and behind\n");
    assert.equal(readFileSync(join(dir, "ahead.txt"), "utf8"), "ahead only\n");
    assert.equal(readFileSync(join(dir, "behind.txt"), "utf8"), "behind only\n");
    git(dir, ["commit", "-m", "merge squash-updated base using recorded resolution", "--quiet"]);
    assert.equal(git(dir, ["status", "--porcelain", "--untracked-files=no"]), "");
    assert.equal(git(dir, ["rev-parse", "behind^2"]), git(dir, ["rev-parse", "main"]));
  } finally {
    cleanup();
  }
});

// --- done markers ------------------------------------------------------------

test("an issue branch with zero own commits is not done and not ready to merge", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    git(dir, ["branch", "sandcastle/issue-1", "integration"]);

    assert.deepEqual(doneIssues(dir, "integration"), []);
    assert.deepEqual(
      readyToMerge(dir, "integration", [{ issueNumber: 1, branch: "sandcastle/issue-1" }]),
      [],
    );
  } finally {
    cleanup();
  }
});

test("a branch with agent commits but no Done marker is unfinished, not ready to merge", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    git(dir, ["checkout", "-b", "sandcastle/issue-1", "integration", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "implement feature");
    git(dir, ["checkout", "integration", "--quiet"]);

    const branches = [{ issueNumber: 1, branch: "sandcastle/issue-1" }];
    assert.deepEqual(unfinishedBranches(dir, "integration", branches), ["sandcastle/issue-1"]);
    assert.deepEqual(readyToMerge(dir, "integration", branches), []);
    assert.deepEqual(doneIssues(dir, "integration"), []);
  } finally {
    cleanup();
  }
});

/** Pins that markers are still read once the branch's whole log passes Node's 1 MiB exec buffer. */
test("Done markers are found on a branch whose full log is over 1 MiB", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const message = join(dir, ".git", "LONG_MESSAGE");
    writeFileSync(message, `long history\n\n${"x".repeat(1_100_000)}\n`);
    git(dir, ["commit", "--allow-empty", "--quiet", "-F", message]);
    git(dir, ["branch", "integration", "main"]);
    git(dir, ["checkout", "integration", "--quiet"]);
    markDone(dir, 1, "integration");

    assert.deepEqual(doneIssues(dir, "integration"), [1]);
  } finally {
    cleanup();
  }
});

test("a completion with zero agent commits, once marked, is done", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    git(dir, ["checkout", "-b", "sandcastle/issue-1", "integration", "--quiet"]);
    markDone(dir, 1, "integration");
    git(dir, ["checkout", "integration", "--quiet"]);
    git(dir, ["merge", "sandcastle/issue-1", "--no-ff", "--no-edit", "--quiet"]);

    assert.deepEqual(doneIssues(dir, "integration"), [1]);
    assert.deepEqual(
      readyToMerge(dir, "integration", [{ issueNumber: 1, branch: "sandcastle/issue-1" }]),
      [],
      "already merged into integration, so no longer ready to merge",
    );
  } finally {
    cleanup();
  }
});

test("a Done marker naming a different integration branch doesn't count", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration-a", "main"]);
    git(dir, ["branch", "integration-b", "main"]);
    git(dir, ["checkout", "-b", "sandcastle/issue-1", "integration-a", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "implement feature");
    markDone(dir, 1, "integration-a");

    assert.deepEqual(
      readyToMerge(dir, "integration-b", [{ issueNumber: 1, branch: "sandcastle/issue-1" }]),
      [],
    );
    assert.deepEqual(
      readyToMerge(dir, "integration-a", [{ issueNumber: 1, branch: "sandcastle/issue-1" }]),
      ["sandcastle/issue-1"],
    );
  } finally {
    cleanup();
  }
});

// --- implementer complete marker -----------------------------------------

test("markImplementerComplete writes trailer and hasImplementerComplete recognises it", () => {
  const { dir, cleanup } = makeRepo();
  try {
    assert.equal(hasImplementerComplete(dir, 42), false);
    markImplementerComplete(dir, 42);
    assert.equal(hasImplementerComplete(dir, 42), true);
    assert.equal(hasImplementerComplete(dir, 99), false);
  } finally {
    cleanup();
  }
});

test("when a commit lands after markImplementerComplete, hasImplementerComplete is invalidated", () => {
  const { dir, cleanup } = makeRepo();
  try {
    markImplementerComplete(dir, 42);
    assert.equal(hasImplementerComplete(dir, 42), true);

    commitFile(dir, "fix.txt", "fix content\n", "a later commit");
    assert.equal(hasImplementerComplete(dir, 42), false);
  } finally {
    cleanup();
  }
});

// --- reviewer complete marker --------------------------------------------

test("markReviewerComplete writes trailer and hasReviewerComplete recognises it", () => {
  const { dir, cleanup } = makeRepo();
  try {
    assert.equal(hasReviewerComplete(dir, 42), false);
    markReviewerComplete(dir, 42);
    assert.equal(hasReviewerComplete(dir, 42), true);
    assert.equal(hasReviewerComplete(dir, 99), false);
    // Code reviewed is also code implemented
    assert.equal(hasImplementerComplete(dir, 42), true);
  } finally {
    cleanup();
  }
});

test("when a commit lands after markReviewerComplete, hasReviewerComplete is invalidated", () => {
  const { dir, cleanup } = makeRepo();
  try {
    markReviewerComplete(dir, 42);
    assert.equal(hasReviewerComplete(dir, 42), true);

    commitFile(dir, "fix.txt", "fix content\n", "a later commit");
    assert.equal(hasReviewerComplete(dir, 42), false);
  } finally {
    cleanup();
  }
});

// --- PR body marker ------------------------------------------------------

test("markPrWritten records the body, and recordedPr reads it back off the named branch", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/batch-1", "--quiet"]);
    assert.equal(recordedPr(dir, "sandcastle/batch-1")?.body, undefined);

    markPrWritten(dir, "sandcastle/batch-1", { body: "## Summary\n\nFixed something." });
    // Read off the branch, not whatever this checkout happens to have out.
    git(dir, ["checkout", "main", "--quiet"]);
    assert.equal(recordedPr(dir, "sandcastle/batch-1")?.body, "## Summary\n\nFixed something.");
  } finally {
    cleanup();
  }
});

test("markPrWritten records the title beside the body, and a marker without one reads back with no title", () => {
  const { dir, cleanup } = makeRepo();
  try {
    markPrWritten(dir, "main", { title: "Return the cached result when a save is unchanged", body: "## Summary" });
    assert.deepEqual(recordedPr(dir, "main"), {
      title: "Return the cached result when a save is unchanged",
      body: "## Summary",
    });
    markPrWritten(dir, "main", { body: "## Summary" });
    assert.deepEqual(recordedPr(dir, "main"), { body: "## Summary" });
  } finally {
    cleanup();
  }
});

test("a PR body written for another batch is not this branch's", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/batch-1", "--quiet"]);
    markPrWritten(dir, "sandcastle/batch-1", { body: "## Summary" });
    git(dir, ["branch", "sandcastle/batch-2"]);
    assert.equal(recordedPr(dir, "sandcastle/batch-2")?.body, undefined);
  } finally {
    cleanup();
  }
});

test("when a commit lands after markPrWritten, the recorded PR body is gone", () => {
  const { dir, cleanup } = makeRepo();
  try {
    markPrWritten(dir, "main", { body: "## Summary" });
    commitFile(dir, "fix.txt", "fix content\n", "a later commit");
    assert.equal(recordedPr(dir, "main")?.body, undefined);
  } finally {
    cleanup();
  }
});

// --- saving --------------------------------------------------------------

test("saving a dirty worktree produces exactly one WIP commit", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const before = git(dir, ["rev-list", "--count", "HEAD"]);
    writeFileSync(join(dir, "scratch.txt"), "mid-edit\n");

    const saved = saveWorktree(dir, 42, "run-died");

    assert.equal(saved, true);
    const after = git(dir, ["rev-list", "--count", "HEAD"]);
    assert.equal(Number(after) - Number(before), 1);
    assert.match(git(dir, ["log", "-1", "--format=%s"]), /^Sandcastle-WIP: #42 — run died$/);
  } finally {
    cleanup();
  }
});

/** Pins that a clean worktree's tree is HEAD's, the same across commits that change no file, and a dirty one has none. */
test("a clean worktree has HEAD's tree; a dirty one has none", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const tree = cleanTree(dir);
    assert.equal(tree, git(dir, ["rev-parse", "HEAD^{tree}"]));
    git(dir, ["commit", "--allow-empty", "-m", "marker", "--quiet"]);
    assert.equal(cleanTree(dir), tree);
    writeFileSync(join(dir, "scratch.txt"), "mid-edit\n");
    assert.equal(cleanTree(dir), undefined);
  } finally {
    cleanup();
  }
});

test("saving a clean worktree produces no commit", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const before = git(dir, ["rev-list", "--count", "HEAD"]);
    const saved = saveWorktree(dir, 42, "iteration-ended");
    assert.equal(saved, false);
    assert.equal(git(dir, ["rev-list", "--count", "HEAD"]), before);
  } finally {
    cleanup();
  }
});

// --- merging -----------------------------------------------------------------

/** An issue branch off `integration` carrying one file and its Done marker. */
function finishedIssueBranch(dir: string, issue: number, file: string, contents: string): string {
  const branch = `sandcastle/issue-${issue}`;
  git(dir, ["checkout", "-b", branch, "integration", "--quiet"]);
  commitFile(dir, file, contents, `implement #${issue}`);
  markDone(dir, issue, "integration");
  return branch;
}

test("clean branches merge with their Done markers and leave nothing ready", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    const one = finishedIssueBranch(dir, 1, "one.txt", "one\n");
    const two = finishedIssueBranch(dir, 2, "two.txt", "two\n");
    git(dir, ["checkout", "integration", "--quiet"]);

    assert.deepEqual(mergeEach(dir, [one, two]), { merged: [one, two], conflicted: [], conflictFiles: {} });
    assert.deepEqual(doneIssues(dir, "integration").sort(), [1, 2]);
    assert.deepEqual(
      readyToMerge(dir, "integration", [
        { issueNumber: 1, branch: one },
        { issueNumber: 2, branch: two },
      ]),
      [],
    );
  } finally {
    cleanup();
  }
});

test("a conflicting branch is aborted and reported, and the next branch still merges", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    const one = finishedIssueBranch(dir, 1, "README.md", "one\n");
    const two = finishedIssueBranch(dir, 2, "README.md", "two\n");
    const three = finishedIssueBranch(dir, 3, "three.txt", "three\n");
    git(dir, ["checkout", "integration", "--quiet"]);

    assert.deepEqual(mergeEach(dir, [one, two, three]), {
      merged: [one, three],
      conflicted: [two],
      conflictFiles: { [two]: ["README.md"] },
    });
    assert.equal(git(dir, ["status", "--porcelain"]), "");
    assert.deepEqual(doneIssues(dir, "integration").sort(), [1, 3]);
  } finally {
    cleanup();
  }
});

test("a merge an interrupted agent left half-resolved is abandoned before merging", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "integration", "main"]);
    const one = finishedIssueBranch(dir, 1, "README.md", "one\n");
    const two = finishedIssueBranch(dir, 2, "README.md", "two\n");
    git(dir, ["checkout", "integration", "--quiet"]);
    git(dir, ["merge", one, "--no-edit", "--quiet"]);
    try {
      git(dir, ["merge", two, "--no-edit", "--quiet"]);
    } catch {
      // The conflict is the point: it leaves MERGE_HEAD behind.
    }

    assert.deepEqual(mergeEach(dir, [two]), {
      merged: [],
      conflicted: [two],
      conflictFiles: { [two]: ["README.md"] },
    });
    assert.equal(git(dir, ["status", "--porcelain"]), "");
  } finally {
    cleanup();
  }
});

// --- stale -----------------------------------------------------------------

test("a branch whose commits were squash-merged into main is stale", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/issue-1", "main", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "implement feature");

    git(dir, ["checkout", "main", "--quiet"]);
    git(dir, ["merge", "sandcastle/issue-1", "--squash", "--quiet"]);
    git(dir, ["commit", "-m", "squashed feature", "--quiet"]);

    assert.equal(isStale(dir, "sandcastle/issue-1", "main"), true);
  } finally {
    cleanup();
  }
});

test("a branch with a mix of squashed and new commits is not stale", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/issue-1", "main", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "implement feature");

    git(dir, ["checkout", "main", "--quiet"]);
    git(dir, ["merge", "sandcastle/issue-1", "--squash", "--quiet"]);
    git(dir, ["commit", "-m", "squashed feature", "--quiet"]);

    git(dir, ["checkout", "sandcastle/issue-1", "--quiet"]);
    commitFile(dir, "more.txt", "new work\n", "new commit after the squash");

    assert.equal(isStale(dir, "sandcastle/issue-1", "main"), false);
  } finally {
    cleanup();
  }
});

// --- shipped -----------------------------------------------------------------

test("a squash-merged batch branch named in the merged-PR list is shipped", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/batch-1-1000", "main", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "batch work");
    git(dir, ["checkout", "main", "--quiet"]);
    git(dir, ["merge", "sandcastle/batch-1-1000", "--squash", "--quiet"]);
    git(dir, ["commit", "-m", "squashed batch", "--quiet"]);

    assert.equal(
      isBatchBranchShipped(dir, "sandcastle/batch-1-1000", "main", ["sandcastle/batch-1-1000"]),
      true,
    );
  } finally {
    cleanup();
  }
});

test("an unmerged batch branch not in the merged-PR list is outstanding", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/batch-1-1000", "main", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "batch work");

    assert.equal(isBatchBranchShipped(dir, "sandcastle/batch-1-1000", "main", []), false);
  } finally {
    cleanup();
  }
});

test("a batch branch merged by fast-forward ancestry is shipped without a PR list entry", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "sandcastle/batch-1-1000", "main", "--quiet"]);
    commitFile(dir, "feature.txt", "work\n", "batch work");
    git(dir, ["checkout", "main", "--quiet"]);
    git(dir, ["merge", "sandcastle/batch-1-1000", "--ff-only", "--quiet"]);

    assert.equal(isBatchBranchShipped(dir, "sandcastle/batch-1-1000", "main", []), true);
  } finally {
    cleanup();
  }
});

// --- catching up with the remote copy ------------------------------------------

/** Pretend `ref` was fetched as `origin/<branch>`. */
function setRemote(cwd: string, branch: string, ref: string): void {
  git(cwd, ["update-ref", `refs/remotes/origin/${branch}`, ref]);
}

test("a batch branch never pushed has no remote to catch up with", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "batch", "main"]);
    assert.equal(catchUpWithRemote(dir, "batch", "origin/batch", "owned"), "no-remote");
  } finally {
    cleanup();
  }
});

test("a batch branch behind its remote copy is fast-forwarded to it", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "batch", "main"]);
    commitFile(dir, "main.txt", "update\n", "update main");
    setRemote(dir, "batch", "main");

    assert.equal(catchUpWithRemote(dir, "batch", "origin/batch", "owned"), "fast-forwarded");
    assert.equal(git(dir, ["rev-parse", "batch"]), git(dir, ["rev-parse", "main"]));
  } finally {
    cleanup();
  }
});

test("a batch branch checked out in a worktree is fast-forwarded there, files included", () => {
  const { dir, cleanup } = makeRepo();
  const worktree = join(dir, "owned", "batch");
  try {
    commitFile(dir, "main.txt", "update\n", "update main");
    setRemote(dir, "batch", "main");
    git(dir, ["worktree", "add", "--quiet", "-b", "batch", worktree, "main~1"]);

    assert.equal(catchUpWithRemote(dir, "batch", "origin/batch", "owned"), "fast-forwarded");
    assert.equal(git(worktree, ["rev-parse", "HEAD"]), git(dir, ["rev-parse", "main"]));
    assert.equal(git(worktree, ["status", "--porcelain"]), "");
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    cleanup();
  }
});

test("a batch branch ahead of its remote copy keeps its local commits", () => {
  const { dir, cleanup } = makeRepo();
  try {
    setRemote(dir, "batch", "main");
    git(dir, ["checkout", "-b", "batch", "--quiet"]);
    commitFile(dir, "local.txt", "local\n", "local work");
    const tip = git(dir, ["rev-parse", "batch"]);

    assert.equal(catchUpWithRemote(dir, "batch", "origin/batch", "owned"), "up-to-date");
    assert.equal(git(dir, ["rev-parse", "batch"]), tip);
  } finally {
    cleanup();
  }
});

test("a batch branch diverged from its remote copy is left untouched", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "batch", "--quiet"]);
    commitFile(dir, "local.txt", "local\n", "local work");
    const tip = git(dir, ["rev-parse", "batch"]);
    git(dir, ["checkout", "main", "--quiet"]);
    commitFile(dir, "remote.txt", "remote\n", "remote work");
    setRemote(dir, "batch", "main");

    assert.equal(catchUpWithRemote(dir, "batch", "origin/batch", "owned"), "diverged");
    assert.equal(git(dir, ["rev-parse", "batch"]), tip);
  } finally {
    cleanup();
  }
});

// --- behind main -------------------------------------------------------------

test("a batch branch with its own commits on the current main is not behind it", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "batch", "--quiet"]);
    commitFile(dir, "batch.txt", "batch\n", "batch work");

    assert.equal(isBehind(dir, "batch", "main"), false);
  } finally {
    cleanup();
  }
});

test("a batch branch is behind once main gains a commit it lacks", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "batch", "main"]);
    commitFile(dir, "shipped.txt", "shipped\n", "a sibling PR merged");

    assert.equal(isBehind(dir, "batch", "main"), true);
  } finally {
    cleanup();
  }
});

test("a batch branch that has merged main in is no longer behind", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["checkout", "-b", "batch", "--quiet"]);
    commitFile(dir, "batch.txt", "batch\n", "batch work");
    git(dir, ["checkout", "main", "--quiet"]);
    commitFile(dir, "shipped.txt", "shipped\n", "a sibling PR merged");
    git(dir, ["checkout", "batch", "--quiet"]);
    git(dir, ["merge", "--no-ff", "--no-edit", "--quiet", "main"]);

    assert.equal(isBehind(dir, "batch", "main"), false);
  } finally {
    cleanup();
  }
});

// --- git answering vs. git failing --------------------------------------------

test("a git command that exits non-zero has answered", () => {
  assert.equal(gitAnswered(Object.assign(new Error("exit 1"), { status: 1 })), true);
});

/** Pins #855's root cause: an overflowed buffer once read as "no Done markers". */
test("a git command killed for overflowing its buffer has not answered", () => {
  const overflow = Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS", status: null });
  assert.equal(gitAnswered(overflow), false);
});

test("a missing git binary has not answered", () => {
  assert.equal(gitAnswered(Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" })), false);
});

// --- pruning -----------------------------------------------------------------

/** A batch branch `integration` with issue #1 finished and merged into it, main checked out. */
function batchWithOneMergedIssue(dir: string): string {
  git(dir, ["branch", "integration", "main"]);
  const one = finishedIssueBranch(dir, 1, "one.txt", "one\n");
  git(dir, ["checkout", "integration", "--quiet"]);
  mergeEach(dir, [one]);
  git(dir, ["checkout", "main", "--quiet"]);
  return one;
}

test("a shipped batch branch and the issue branches merged into it are prunable", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const one = batchWithOneMergedIssue(dir);

    assert.deepEqual(
      prunableBranches(dir, {
        batchBranches: ["integration"],
        issueBranches: [one],
        mainRef: "main",
        mergedPrHeadBranches: ["integration"],
      }),
      { batches: ["integration"], issues: [one] },
    );
  } finally {
    cleanup();
  }
});

test("an unshipped batch branch and its issue branches are kept", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const one = batchWithOneMergedIssue(dir);

    assert.deepEqual(
      prunableBranches(dir, {
        batchBranches: ["integration"],
        issueBranches: [one],
        mainRef: "main",
        mergedPrHeadBranches: [],
      }),
      { batches: [], issues: [] },
    );
  } finally {
    cleanup();
  }
});

test("an issue branch with commits no shipped batch holds is kept", () => {
  const { dir, cleanup } = makeRepo();
  try {
    const one = batchWithOneMergedIssue(dir);
    git(dir, ["checkout", one, "--quiet"]);
    commitFile(dir, "later.txt", "later\n", "work after the merge");
    git(dir, ["checkout", "main", "--quiet"]);

    assert.deepEqual(
      prunableBranches(dir, {
        batchBranches: ["integration"],
        issueBranches: [one],
        mainRef: "main",
        mergedPrHeadBranches: ["integration"],
      }),
      { batches: ["integration"], issues: [] },
    );
  } finally {
    cleanup();
  }
});

test("an issue branch already on main is prunable without a batch", () => {
  const { dir, cleanup } = makeRepo();
  try {
    git(dir, ["branch", "sandcastle/issue-1", "main"]);

    assert.deepEqual(
      prunableBranches(dir, {
        batchBranches: [],
        issueBranches: ["sandcastle/issue-1"],
        mainRef: "main",
        mergedPrHeadBranches: [],
      }),
      { batches: [], issues: ["sandcastle/issue-1"] },
    );
  } finally {
    cleanup();
  }
});

/** Catch-up cannot change a foreign checkout, including a similarly prefixed folder. */
test("a foreign worktree keeps its HEAD and loose files when its remote has moved", () => {
  const { dir, cleanup } = makeRepo();
  const worktree = join(dir, "owned-sibling", "hand fix żółć\nsession");
  try {
    commitFile(dir, "main.txt", "update\n", "update main");
    setRemote(dir, "batch", "main");
    git(dir, ["worktree", "add", "--quiet", "-b", "batch", worktree, "main~1"]);
    writeFileSync(join(worktree, "README.md"), "unfinished hand fix\n");
    writeFileSync(join(worktree, "loose.txt"), "loose work\n");
    const head = git(worktree, ["rev-parse", "HEAD"]);
    const status = git(worktree, ["status", "--porcelain"]);

    assert.equal(foreignWorktreeHolding(dir, "batch", "owned"), worktree);
    assert.equal(foreignWorktreeHolding(dir, "missing", "owned"), undefined);
    assert.throws(() => catchUpWithRemote(dir, "batch", "origin/batch", "owned"), (error) =>
      error instanceof Error && error.message.includes(worktree));
    assert.equal(git(worktree, ["rev-parse", "HEAD"]), head);
    assert.equal(git(worktree, ["status", "--porcelain"]), status);
    assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "unfinished hand fix\n");
    assert.equal(readFileSync(join(worktree, "loose.txt"), "utf8"), "loose work\n");
  } finally {
    cleanup();
  }
});

// Unit tests for the reviewer's model choice and diff presentation.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  changedLines,
  chooseReviewerModel,
  estimateTokens,
  reviewDiff,
} from "./reviewDiff.mts";

/** Pins that under 200 changed lines goes to Sonnet. */
test("under 200 changed lines goes to Sonnet", () => {
  const choice = chooseReviewerModel(199);
  assert.equal(choice.model, "claude-sonnet-5");
  assert.match(choice.reason, /199/);
});

/** Pins that 200 changed lines goes to Opus. */
test("200 changed lines goes to Opus", () => {
  const choice = chooseReviewerModel(200);
  assert.equal(choice.model, "claude-opus-5");
  assert.match(choice.reason, /200/);
});

/** Pins that under 200 changed lines uses flash-medium for agy. */
test("under 200 changed lines uses flash-medium for agy", () => {
  const choice = chooseReviewerModel(199, "agy");
  assert.equal(choice.model, "gemini-3.8-flash-medium");
  assert.match(choice.reason, /199/);
});

/** Pins that 200 changed lines still uses flash-medium for agy. */
test("200 changed lines uses flash-medium for agy", () => {
  const choice = chooseReviewerModel(200, "agy");
  assert.equal(choice.model, "gemini-3.8-flash-medium");
  assert.match(choice.reason, /200/);
});

/** Pins that a Codex reviewer moves from Sol to Astra at 200 changed lines, as Claude's moves to Opus. */
test("a Codex reviewer runs gpt-6.1-sol under 200 changed lines and gpt-6-astra at 200", () => {
  assert.equal(chooseReviewerModel(199, "codex").model, "gpt-6.1-sol");
  assert.equal(chooseReviewerModel(200, "codex").model, "gpt-6-astra");
  assert.match(chooseReviewerModel(200, "codex").reason, /200 or more/);
});

const LOCKFILES = ["package-lock.json", "frontend/package-lock.json", "uv.lock"];

/** Pins that changed lines sum added and removed. */
test("changed lines sum added and removed", () => {
  assert.equal(changedLines("10\t5\tbackend/a.py\n3\t0\tREADME.md\n", LOCKFILES), 18);
});

/** Pins that lockfile-only change counts as zero. */
test("lockfile-only change counts as zero", () => {
  const numstat = [
    "900\t800\tpackage-lock.json",
    "5000\t10\tfrontend/package-lock.json",
    "300\t200\tuv.lock",
  ].join("\n");
  assert.equal(changedLines(numstat, LOCKFILES), 0);
});

/** Pins that binary files (dashes) count as zero. */
test("binary files (dashes) count as zero", () => {
  assert.equal(changedLines("-\t-\tlogo.png\n4\t1\ta.ts", LOCKFILES), 5);
});

/** Pins that a branch of mostly tests no longer reaches Opus on its test lines. */
test("test files do not count toward the changed lines", () => {
  const numstat = ["80\t0\tbackend/topic.py", "150\t0\ttests/test_topic.py", "40\t2\tfrontend/test/page.test.tsx"].join(
    "\n",
  );
  assert.equal(changedLines(numstat, LOCKFILES, [/^tests\//, /\.test\.tsx?$/]), 80);
});

/** Pins that tokens are estimated at four characters each. */
test("tokens are estimated at four characters each", () => {
  assert.equal(estimateTokens("x".repeat(401)), 101);
});

test("review diff pastes whole files in git order when everything fits", () => {
  assert.equal(
    reviewDiff(
      [{ path: "b.ts", diff: "BBBB" }, { path: "a.ts", diff: "AAAA" }],
      "main...feature",
      3,
    ),
    "BBBB\nAAAA",
  );
});

test("review diff lists files over budget with size and an exact command", () => {
  assert.equal(
    reviewDiff(
      [{ path: "a.ts", diff: "AAAA" }, { path: "b.ts", diff: "BBBB" }, { path: "c.ts", diff: "CCCC" }],
      "main...feature",
      1,
    ),
    "AAAA\n\nFiles omitted (--stat):\n" +
      "b.ts | 4 characters (~1 tokens) | git diff 'main...feature' -- 'b.ts'\n" +
      "c.ts | 4 characters (~1 tokens) | git diff 'main...feature' -- 'c.ts'",
  );
});

test("Playlist JSON is listed without using the code budget", () => {
  assert.equal(
    reviewDiff(
      [{ path: "playlists/a.json", diff: "JSON" }, { path: "code.ts", diff: "CODE" }],
      "main...feature",
      1,
      "playlists",
    ),
    "CODE\n\nFiles omitted (--stat):\n" +
      "playlists/a.json | 4 characters (~1 tokens) | git diff 'main...feature' -- 'playlists/a.json'",
  );
});

test("a diff that cannot fit is listed whole and smaller later files are still pasted", () => {
  const large = "diff --git a/b.ts b/b.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const result = reviewDiff(
    [
      { path: "a.ts", diff: "AAAA" },
      { path: "b.ts", diff: large },
      { path: "c.ts", diff: "CCCC" },
    ],
    "main...feature",
    3,
  );
  assert.ok(result.startsWith("AAAA\nCCCC\n\nFiles omitted (--stat):\n"));
  assert.ok(!result.includes("diff --git"));
  assert.ok(!result.includes("@@"));
  assert.ok(result.endsWith("git diff 'main...feature' -- 'b.ts'"));
});

test("only the configured folder is data, including its nested files", () => {
  const result = reviewDiff(
    [
      { path: "other.json", diff: "JSON" },
      { path: "playlists-extra/a.json", diff: "MORE" },
      { path: "playlists/nested/a.txt", diff: "DATA" },
    ],
    "main...feature",
    3,
    "playlists/",
  );
  assert.equal(
    result,
    "JSON\nMORE\n\nFiles omitted (--stat):\n" +
      "playlists/nested/a.txt | 4 characters (~1 tokens) | git diff 'main...feature' -- 'playlists/nested/a.txt'",
  );
});

test("an empty diff produces empty review text", () => {
  assert.equal(reviewDiff([], "main...feature"), "");
  assert.equal(reviewDiff([{ path: "a.ts", diff: "" }], "main...feature"), "");
});

test("the default paste budget remains 15k tokens at four characters each", () => {
  const fits = "x".repeat(60_000);
  assert.equal(reviewDiff([{ path: "a.ts", diff: fits }], "main...feature"), fits);
  assert.equal(
    reviewDiff([{ path: "a.ts", diff: fits + "x" }], "main...feature"),
    "Files omitted (--stat):\na.ts | 60001 characters (~15001 tokens) | git diff 'main...feature' -- 'a.ts'",
  );
});

test("omitted file commands quote spaces and apostrophes for the shell", () => {
  assert.equal(
    reviewDiff([{ path: "a b's.ts", diff: "AAAA" }], "main...feature", 0),
    "Files omitted (--stat):\na b's.ts | 4 characters (~1 tokens) | git diff 'main...feature' -- 'a b'\\''s.ts'",
  );
});

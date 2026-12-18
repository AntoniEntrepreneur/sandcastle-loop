// Exercise the landing ports against GitHub response fixtures and real local git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { landGit, landGitHub } from "./landAdapters.mts";
import type { LandPr } from "./landRun.mts";

test("GitHub landing reads all PR pages and pins a squash merge to its checked SHA and title", async () => {
  const calls: string[][] = [];
  const github = landGitHub(async (args) => {
    calls.push(args);
    if (args.includes("repos/{owner}/{repo}/pulls")) return JSON.stringify([[{ number: 7, title: "Quoted ' title", state: "open", draft: false,
      head: { ref: "feature", sha: "abc", repo: { id: 1 } }, base: { ref: "trunk", repo: { id: 1 } } }],
      [{ number: 8, title: "Fork", state: "open", draft: true,
        head: { ref: "fork", sha: "def", repo: { id: 2 } }, base: { ref: "trunk", repo: { id: 1 } } }]]);
    return '{"merged":true}';
  });
  const prs = await github.listPrs("trunk");
  assert.deepEqual(prs.map((pr) => [pr.number, pr.isCrossRepository, pr.isDraft]), [[7, false, false], [8, true, true]]);
  assert.ok(calls[0].includes("--paginate"));
  assert.ok(calls[0].includes("base=trunk"));
  await github.squashMerge(7, "abc", prs[0].title);
  assert.deepEqual(calls[1], ["api", "--method", "PUT", "repos/{owner}/{repo}/pulls/7/merge", "-f", "merge_method=squash", "-f", "sha=abc", "-f", "commit_title=Quoted ' title"]);
});

test("GitHub landing waits for missing checks and uses the latest named check, including reruns", async () => {
  let runs: { id: number; name: string; status: string; conclusion: string | null }[] = [];
  const github = landGitHub(async () => JSON.stringify([{ check_runs: runs }]));
  assert.equal(await github.check("abc"), "pending");
  runs = [{ id: 1, name: "other", status: "completed", conclusion: "success" }];
  assert.equal(await github.check("abc"), "pending");
  runs.push({ id: 2, name: "check", status: "completed", conclusion: "success" });
  assert.equal(await github.check("abc"), "passed");
  runs.push({ id: 3, name: "check", status: "in_progress", conclusion: null });
  assert.equal(await github.check("abc"), "pending");
  runs[2] = { id: 3, name: "check", status: "completed", conclusion: "failure" };
  assert.equal(await github.check("abc"), "failed");
});

test("GitHub landing refuses to count an unmerged API response", async () => {
  const github = landGitHub(async () => '{"merged":false,"message":"refused"}');
  await assert.rejects(github.squashMerge(7, "abc", "Title"), /not merged: refused/);
});

for (const runId of [undefined, 123]) {
  test(`GitHub landing tails the failed check job logs for ${runId ?? "the latest SHA check"}`, async () => {
    const calls: string[][] = [];
    const github = landGitHub(async (args) => {
      calls.push(args);
      if (args[0] === "run") return "discarded prefix" + "x".repeat(5980) + "CI failure tail here";
      const job = { id: 77, name: "check", head_sha: "abc", status: "completed", conclusion: "failure" };
      return JSON.stringify(runId ? [{ jobs: [job] }] : [{ check_runs: [job] }]);
    });
    assert.equal(await github.check("abc", runId), "failed");
    assert.equal(await github.failureOutput("abc", runId), "x".repeat(5980) + "CI failure tail here");
    assert.deepEqual(calls[1], ["run", "view", "--job", "77", "--log-failed"]);
  });
}

test("GitHub landing dispatches CI on the PR branch and checks only that run at the expected SHA", async () => {
  const calls: string[][] = [];
  let jobs: { id: number; name: string; head_sha: string; status: string; conclusion: string | null }[] = [];
  const github = landGitHub(async (args) => {
    calls.push(args);
    if (args.includes("POST")) return '{"workflow_run_id":123}';
    assert.equal(args[1], "repos/{owner}/{repo}/actions/runs/123/attempts/1/jobs?per_page=100");
    return JSON.stringify([{ jobs: [{ id: 1, name: "other", head_sha: "abc", status: "completed", conclusion: "success" }] }, { jobs }]);
  });
  const runId = await github.dispatchCi("feature/branch");
  assert.equal(runId, 123);
  assert.deepEqual(calls[0], ["api", "--method", "POST", "repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches",
    "-H", "X-GitHub-Api-Version: 2026-03-10", "-f", "ref=feature/branch"]);
  assert.equal(await github.check("abc", runId), "pending");
  jobs = [{ id: 2, name: "check", head_sha: "abc", status: "queued", conclusion: null }];
  assert.equal(await github.check("abc", runId), "pending");
  jobs[0].status = "completed";
  jobs[0].conclusion = "success";
  assert.equal(await github.check("abc", runId), "passed");
  assert.equal(await github.check("different-head", runId), "failed");
  jobs[0].conclusion = "failure";
  assert.equal(await github.check("abc", runId), "failed");
  assert.ok(calls[1].includes("--paginate"));
  assert.ok(calls[1].includes("--slurp"));
});

test("GitHub landing refuses a dispatch response without a usable run ID", async () => {
  for (const result of [{}, { workflow_run_id: null }, { workflow_run_id: 0 }, { workflow_run_id: "123" }]) {
    const github = landGitHub(async () => JSON.stringify(result));
    await assert.rejects(github.dispatchCi("feature"), /did not return a workflow run ID/);
  }
});

function fixture(t: { after(fn: () => void): void }) {
  const folder = mkdtempSync(join(tmpdir(), "land-git-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const remote = join(folder, "remote.git");
  const cwd = join(folder, "checkout");
  const gitAt = (at: string, args: string[]) => execFileSync("git", args, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  gitAt(folder, ["init", "--bare", remote]);
  gitAt(folder, ["clone", remote, cwd]);
  const git = (...args: string[]) => gitAt(cwd, args);
  git("config", "user.name", "Land test");
  git("config", "user.email", "land@example.test");
  git("config", "core.hooksPath", "/dev/null");
  git("checkout", "-b", "trunk");
  writeFileSync(join(cwd, "shared.txt"), "original\n");
  git("add", "."); git("commit", "-m", "initial"); git("push", "origin", "trunk");
  git("checkout", "-b", "feature");
  writeFileSync(join(cwd, "shared.txt"), "feature\n");
  git("commit", "-am", "feature"); git("push", "origin", "feature");
  const sha = git("rev-parse", "HEAD");
  const pr: LandPr = { number: 1, title: "Feature", headRefName: "feature", headRefOid: sha, baseRefName: "trunk", state: "OPEN", isDraft: false, isCrossRepository: false };
  const log: string[] = [];
  const ports = landGit(cwd, async (call) => call(), (text) => log.push(text));
  return { cwd, git, pr, ports, log };
}

test("git port merges a moving base in isolation and pushes the resulting head once", async (t) => {
  const { cwd, git, pr, ports, log } = fixture(t);
  assert.equal(await ports.needsPreparation(pr, "trunk"), false);
  git("checkout", "trunk");
  writeFileSync(join(cwd, "base.txt"), "base moved\n");
  git("add", "."); git("commit", "-m", "base moved"); git("push", "origin", "trunk");
  const base = git("rev-parse", "HEAD");
  const trees = git("worktree", "list", "--porcelain");
  assert.equal(await ports.needsPreparation(pr, "trunk"), true);
  const result = await ports.mergeBase(pr, "trunk");
  assert.ok("sha" in result);
  assert.equal(git("show", `${result.sha}:base.txt`), "base moved");
  assert.equal(git("show", `${result.sha}:shared.txt`), "feature");
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("rev-parse", "feature"), pr.headRefOid);
  assert.equal(git("worktree", "list", "--porcelain"), trees);
  await ports.push("feature", result.sha);
  assert.match(log.join("\n"), /Preparing worktree/);
  assert.match(log.join("\n"), /-> feature/);
  assert.equal(git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], result.sha);
});

test("git port reports base conflicts, cleans its worktree and rejects changed PR heads", async (t) => {
  const { cwd, git, pr, ports } = fixture(t);
  git("checkout", "trunk");
  writeFileSync(join(cwd, "shared.txt"), "conflicting base\n");
  git("commit", "-am", "base conflict"); git("push", "origin", "trunk");
  const trees = git("worktree", "list", "--porcelain");
  assert.equal(await ports.needsPreparation(pr, "trunk"), true);
  assert.deepEqual(await ports.mergeBase(pr, "trunk"), { conflict: true });
  assert.equal(git("worktree", "list", "--porcelain"), trees);
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(ports.needsPreparation({ ...pr, headRefOid: "old-sha" }, "trunk"), /head changed since startup/);
});

test("landing identifies another session's checkout before allowing agent edits", async (t) => {
  const { cwd, git, pr, ports } = fixture(t);
  assert.equal(await ports.canEdit(pr), false);
  git("checkout", "trunk");
  assert.equal(await ports.canEdit(pr), true);
  const foreign = join(cwd, ".claude/worktrees/session");
  git("worktree", "add", foreign, "feature");
  writeFileSync(join(foreign, "shared.txt"), "unfinished session work\n");
  assert.equal(await ports.canEdit(pr), false);
  assert.equal(readFileSync(join(foreign, "shared.txt"), "utf8"), "unfinished session work\n");
});

test("landing probe fetches the latest base and pinned heads for base and pair conflicts without merging", async (t) => {
  const { cwd, git, pr, ports } = fixture(t);
  git("checkout", "-b", "second", "trunk");
  writeFileSync(join(cwd, "shared.txt"), "second PR\n");
  git("commit", "-am", "second PR"); git("push", "origin", "second");
  const other = { ...pr, number: 2, headRefName: "second", headRefOid: git("rev-parse", "HEAD") };
  const trees = git("worktree", "list", "--porcelain");
  assert.deepEqual(await ports.probe([pr, other], "trunk"), {
    base: [{ head: pr.headRefOid, clean: true }, { head: other.headRefOid, clean: true }],
    pairs: [{ left: pr.headRefOid, right: other.headRefOid, clean: false }],
  });
  git("checkout", "trunk");
  writeFileSync(join(cwd, "shared.txt"), "base changed\n");
  git("commit", "-am", "base changed"); git("push", "origin", "trunk");
  assert.deepEqual((await ports.probe([pr], "trunk")).base, [{ head: pr.headRefOid, clean: false }]);
  assert.equal(git("worktree", "list", "--porcelain").split("\n\n").length, trees.split("\n\n").length);
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(ports.probe([{ ...pr, headRefOid: "old-sha" }], "trunk"), /head changed since startup/);
});

test("lookahead records a local resolution and replays it against the squash-updated base", async (t) => {
  const { cwd, git, pr, ports } = fixture(t);
  git("checkout", "-b", "ahead", "trunk");
  writeFileSync(join(cwd, "shared.txt"), "ahead\n");
  git("commit", "-am", "ahead shared change");
  const ahead = git("rev-parse", "HEAD");
  git("checkout", "trunk");
  const tree = join(cwd, ".sandcastle/worktrees/feature");
  git("worktree", "add", tree, "feature");
  const atTree = (...args: string[]) => execFileSync("git", args,
    { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  writeFileSync(join(tree, "kept.txt"), "local work\n");
  atTree("add", "."); atTree("commit", "-m", "keep local work");
  const original = git("rev-parse", "feature");
  const preview = await ports.beginLookahead(pr, ahead);
  assert.ok(preview);
  assert.equal(preview.baseRef, ahead);
  assert.equal(git("config", "--get", "rerere.enabled"), "true");
  assert.equal(git("config", "--get", "rerere.autoUpdate"), "true");
  assert.throws(() => atTree("merge", "--no-ff", "--no-edit", preview.baseRef));
  writeFileSync(join(tree, "shared.txt"), "ahead and feature\n");
  atTree("add", "."); atTree("commit", "--no-edit");
  assert.notEqual(git("rev-parse", "feature"), original);
  assert.equal(git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], pr.headRefOid);
  preview.restore();
  assert.equal(git("rev-parse", "feature"), original);
  git("merge", "--squash", "ahead");
  git("commit", "-m", "squash ahead");
  git("push", "origin", "trunk");
  assert.equal(await ports.needsPreparation(pr, "trunk"), true);
  const replay = await ports.mergeBase(pr, "trunk");
  assert.ok("sha" in replay);
  assert.equal(git("show", `${replay.sha}:shared.txt`), "ahead and feature");
  assert.equal(git("show", `${replay.sha}:kept.txt`), "local work");
  assert.equal(git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], pr.headRefOid);
  await ports.push(pr.headRefName, replay.sha);
  assert.equal(git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], replay.sha);
});

test("lookahead leaves clean and foreign branches alone", async (t) => {
  const { git, pr, ports } = fixture(t);
  const before = git("rev-parse", "feature");
  assert.equal(await ports.beginLookahead(pr, "trunk"), undefined);
  git("checkout", "trunk");
  assert.equal(await ports.beginLookahead(pr, "trunk"), undefined);
  assert.equal(git("rev-parse", "feature"), before);
});

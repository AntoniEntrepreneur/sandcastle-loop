// Own GitHub and worktree ownership operations for landing.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubCall } from "./githubAccess.mts";
import type { LandPorts, LandPr } from "./landRun.mts";
import { CI_CHECK_NAME } from "./ciGreen.mts";
import { probeConflicts } from "./conflictProbe.mts";
import { foreignWorktreeHolding, resolveCommit, worktreeHolding } from "./gitFacts.mts";
import { prepareBranch, type BranchPreparationPorts } from "./groupRun.mts";
import type { IntegrationSandboxPort } from "./integrationSandbox.mts";

export function landMergePrompt(branch: string, prompts: { merge: string; mergeBranch: string }): string {
  return branch.startsWith("sandcastle/batch-") ? prompts.merge : prompts.mergeBranch;
}

export function landMerger(ports: Omit<BranchPreparationPorts, "createIntegrationSandbox"> & {
  headSha(branch: string): string;
  createIntegrationSandbox(branch: string, baseRef?: string): ReturnType<BranchPreparationPorts["createIntegrationSandbox"]>;
}, baseRef: string): LandPorts["merger"] {
  return {
    prepare: async (pr, target = baseRef, checkOutput) => {
      await prepareBranch({ ...ports, createIntegrationSandbox: (branch) => ports.createIntegrationSandbox(branch, target) },
        { baseRef: target, checkEvenIfCurrent: true, checkOutput }, pr.headRefName);
      return { sha: ports.headSha(pr.headRefName) };
    },
  };
}

export function landSandbox(sandbox: IntegrationSandboxPort, pr: LandPr,
  logPath: () => string, report: LandPorts["report"]): IntegrationSandboxPort {
  return {
    worktreePath: sandbox.worktreePath,
    exec: (command) => sandbox.exec(command),
    close: () => sandbox.close(),
    run: (request) => {
      const path = logPath();
      report({ type: "terminal", text: `#${pr.number}: merger · ${path}` });
      return sandbox.run({ ...request, suppressStartup: true, logging: { type: "file", path } });
    },
  };
}

interface PullRequestResponse {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string; repo: { id: number } };
}

interface CheckRunResponse {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export function landGitHub(command: (args: string[]) => Promise<string>): LandPorts["github"] {
  const failedJobs = new Map<string, number>();
  const checkKey = (sha: string, runId?: number) => `${sha}:${runId ?? "latest"}`;
  return {
    listPrs: async (base) => {
      const pages: PullRequestResponse[][] = JSON.parse(await command([
        "api", "--method", "GET", "repos/{owner}/{repo}/pulls",
        "-f", "state=open", "-f", `base=${base}`, "-f", "per_page=100", "--paginate", "--slurp",
      ]));
      return pages.flat().map((pr) => ({
        number: pr.number, title: pr.title, state: pr.state.toUpperCase(), isDraft: pr.draft,
        headRefName: pr.head.ref, headRefOid: pr.head.sha, baseRefName: pr.base.ref,
        isCrossRepository: pr.head.repo?.id !== pr.base.repo.id,
      }));
    },
    dispatchCi: async (branch) => {
      const result = JSON.parse(await command([
        "api", "--method", "POST", "repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches",
        "-H", "X-GitHub-Api-Version: 2026-03-10", "-f", `ref=${branch}`,
      ]));
      if (!Number.isSafeInteger(result.workflow_run_id) || result.workflow_run_id <= 0) {
        throw new Error("CI dispatch did not return a workflow run ID.");
      }
      return result.workflow_run_id;
    },
    check: async (sha, workflowRunId) => {
      if (workflowRunId !== undefined) {
        const pages: { jobs: (CheckRunResponse & { head_sha: string })[] }[] = JSON.parse(await command([
          "api", `repos/{owner}/{repo}/actions/runs/${workflowRunId}/attempts/1/jobs?per_page=100`, "--paginate", "--slurp",
        ]));
        const job = pages.flatMap((page) => page.jobs).find((job) => job.name === CI_CHECK_NAME);
        if (!job) return "pending";
        if (job.head_sha !== sha) return "failed";
        if (job.status !== "completed") return "pending";
        if (job.conclusion === "success") return "passed";
        failedJobs.set(checkKey(sha, workflowRunId), job.id);
        return "failed";
      }
      const pages: { check_runs: CheckRunResponse[] }[] = JSON.parse(await command([
        "api", `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100&filter=latest`, "--paginate", "--slurp",
      ]));
      const runs = pages.flatMap((page) => page.check_runs)
        .filter((run) => run.name === CI_CHECK_NAME)
        .sort((a, b) => b.id - a.id);
      const latest = runs[0];
      if (!latest || latest.status !== "completed") return "pending";
      if (latest.conclusion === "success") return "passed";
      failedJobs.set(checkKey(sha), latest.id);
      return "failed";
    },
    failureOutput: async (sha, workflowRunId) => {
      const job = failedJobs.get(checkKey(sha, workflowRunId));
      if (job === undefined) return `CI check failed on ${sha}; no matching failed job log is available.`;
      return (await command(["run", "view", "--job", String(job), "--log-failed"])).slice(-6000);
    },
    squashMerge: async (number, sha, title) => {
      const result = JSON.parse(await command(["api", "--method", "PUT", `repos/{owner}/{repo}/pulls/${number}/merge`,
        "-f", "merge_method=squash", "-f", `sha=${sha}`, "-f", `commit_title=${title}`]));
      // Unlike `gh pr merge`, this cannot silently enable auto-merge or enqueue.
      if (result.merged !== true) throw new Error(`PR #${number} was not merged: ${result.message}`);
    },
    comment: async (number, body) => { await command(["pr", "comment", String(number), "--body", body]); },
  };
}

export function landGit(cwd: string, githubCall: GitHubCall, log: (text: string) => void): LandPorts["git"] {
  const bases = new Map<number, string>();
  function git(args: string[], at = cwd): string {
    const result = spawnSync("git", args, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    for (const output of [result.stdout, result.stderr]) {
      if (output?.trim()) log(output.trim());
    }
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw Object.assign(new Error(`git ${args[0]} failed (${result.signal ?? result.status})`), {
        status: result.status, stdout: result.stdout, stderr: result.stderr,
      });
    }
    return result.stdout.trim();
  }
  async function fetchHead(pr: LandPr): Promise<void> {
    await githubCall(() => git(["fetch", "--quiet", "origin", `refs/heads/${pr.headRefName}`]));
    if (git(["rev-parse", "FETCH_HEAD"]) !== pr.headRefOid) throw new Error(`PR #${pr.number} head changed since startup; run land again.`);
  }
  function canEdit(pr: LandPr): boolean {
    return !foreignWorktreeHolding(cwd, pr.headRefName, ".sandcastle/worktrees");
  }
  return {
    probe: async (prs, base) => {
      await githubCall(() => git(["fetch", "--quiet", "origin", `refs/heads/${base}`]));
      const baseSha = git(["rev-parse", "FETCH_HEAD"]);
      for (const pr of prs) await fetchHead(pr);
      return probeConflicts(cwd, baseSha, prs.map((pr) => pr.headRefOid));
    },
    containsBase: async (pr, base) => {
      await githubCall(() => git(["fetch", "--quiet", "origin", `refs/heads/${base}`]));
      const baseSha = git(["rev-parse", "FETCH_HEAD"]);
      bases.set(pr.number, baseSha);
      await fetchHead(pr);
      try {
        git(["merge-base", "--is-ancestor", baseSha, pr.headRefOid]);
        return true;
      } catch (error) {
        if (error instanceof Error && "status" in error && error.status === 1) return false;
        throw error;
      }
    },
    canEdit: async (pr) => canEdit(pr),
    beginLookahead: async (pr, ahead) => {
      if (!canEdit(pr)) return undefined;
      await fetchHead(pr);
      const original = resolveCommit(cwd, pr.headRefName) ?? pr.headRefOid;
      const tree = worktreeHolding(cwd, pr.headRefName);
      if (tree && git(["status", "--porcelain"], tree)) return undefined;
      if (probeConflicts(cwd, ahead, [...new Set([original, pr.headRefOid])]).base.every((row) => row.clean)) return undefined;
      git(["config", "--local", "rerere.enabled", "true"]);
      git(["config", "--local", "rerere.autoUpdate", "true"]);
      if (!resolveCommit(cwd, pr.headRefName)) git(["branch", pr.headRefName, original]);
      return {
        baseRef: ahead,
        restore: () => {
          if (!canEdit(pr)) throw new Error(`Cannot restore lookahead for PR #${pr.number}: checked out in another session.`);
          const tree = worktreeHolding(cwd, pr.headRefName);
          if (tree) {
            if (git(["status", "--porcelain"], tree)) throw new Error(`Cannot restore dirty lookahead for PR #${pr.number}.`);
            git(["rerere"], tree);
            git(["reset", "--hard", original], tree);
          } else git(["update-ref", `refs/heads/${pr.headRefName}`, original]);
        },
      };
    },
    needsPreparation: async (pr, base) => {
      await githubCall(() => git(["fetch", "--quiet", "origin", `refs/heads/${base}`]));
      const baseSha = git(["rev-parse", "FETCH_HEAD"]);
      bases.set(pr.number, baseSha);
      await fetchHead(pr);
      const local = resolveCommit(cwd, pr.headRefName);
      if (local && local !== pr.headRefOid && canEdit(pr)) return true;
      try {
        git(["merge-base", "--is-ancestor", baseSha, pr.headRefOid]);
        return false;
      } catch (error) {
        if (error instanceof Error && "status" in error && error.status === 1) return true;
        throw error;
      }
    },
    mergeBase: async (pr) => {
      const base = bases.get(pr.number);
      if (!base) throw new Error(`Read the base before merging PR #${pr.number}.`);
      const folder = mkdtempSync(join(tmpdir(), "sandcastle-land-"));
      const tree = join(folder, "tree");
      try {
        const local = canEdit(pr) ? resolveCommit(cwd, pr.headRefName) : undefined;
        git(["worktree", "add", "--detach", tree, local ?? pr.headRefOid]);
        for (const target of [...(local ? [pr.headRefOid] : []), base]) {
          try {
            git(["merge", "--no-ff", "--no-edit", target], tree);
          } catch (error) {
            if (git(["diff", "--name-only", "--diff-filter=U"], tree)) {
              git(["merge", "--abort"], tree);
              return { conflict: true };
            }
            // A fully staged rerere replay still leaves merge's exit status at 1.
            if (!(error instanceof Error && "status" in error && error.status === 1)) throw error;
            git(["rev-parse", "--verify", "MERGE_HEAD"], tree);
            git(["commit", "--no-edit"], tree);
          }
        }
        return { sha: git(["rev-parse", "HEAD"], tree) };
      } finally {
        try { git(["worktree", "remove", "--force", tree]); }
        finally { rmSync(folder, { recursive: true, force: true }); }
      }
    },
    push: async (branch, sha) => { await githubCall(() => git(["push", "--no-verify", "origin", `${sha}:refs/heads/${branch}`])); },
  };
}

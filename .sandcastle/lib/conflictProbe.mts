// Own the real-git merge probes used to order PRs for landing.

import { execFileSync } from "node:child_process";

function commitId(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function mergesCleanly(cwd: string, left: string, right: string): boolean {
  try {
    execFileSync("git", ["merge-tree", "--write-tree", left, right], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1) return false;
    throw error;
  }
}

export interface ConflictProbe {
  readonly base: readonly { readonly head: string; readonly clean: boolean }[];
  readonly pairs: readonly { readonly left: string; readonly right: string; readonly clean: boolean }[];
}

/** Write only Git objects; leave refs, worktrees and indexes untouched. */
export function probeConflicts(cwd: string, base: string, heads: readonly string[]): ConflictProbe {
  // Git 2.39 also exits 1 for invalid refs; validate and pin inputs before interpreting merge status.
  const baseCommit = commitId(cwd, base);
  const commits = heads.map((head) => ({ head, commit: commitId(cwd, head) }));
  return {
    base: commits.map(({ head, commit }) => ({ head, clean: mergesCleanly(cwd, baseCommit, commit) })),
    pairs: commits.flatMap(({ head: left, commit: leftCommit }, index) =>
      commits.slice(index + 1).map(({ head: right, commit: rightCommit }) => ({
        left, right, clean: mergesCleanly(cwd, leftCommit, rightCommit),
      })),
    ),
  };
}

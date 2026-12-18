// Own serial landing of ready PRs without agents.
import type { ReportRunEvent, RunEvent } from "./runReporter.mts";
import type { ConflictProbe } from "./conflictProbe.mts";

export interface LandPr {
  number: number;
  title: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  state: string;
  isDraft: boolean;
  isCrossRepository: boolean;
}
export type LandCheck = "pending" | "passed" | "failed";
const MAX_FIX_ATTEMPTS = 2;
export interface LandPorts {
  acquireLock(): () => void;
  github: {
    listPrs(base: string): Promise<LandPr[]>;
    check(sha: string, workflowRunId?: number): Promise<LandCheck>;
    failureOutput(sha: string, workflowRunId?: number): Promise<string>;
    dispatchCi(branch: string): Promise<number>;
    squashMerge(number: number, sha: string, title: string): Promise<void>;
    comment(number: number, body: string): Promise<void>;
  };
  git: {
    probe(prs: readonly LandPr[], base: string): Promise<ConflictProbe>;
    containsBase(pr: LandPr, base: string): Promise<boolean>;
    canEdit(pr: LandPr): Promise<boolean>;
    needsPreparation(pr: LandPr, base: string): Promise<boolean>;
    /**
     * Resolves against `ahead` and leaves the resolution local to `pr`'s branch, recorded
     * by rerere. Undefined if there is nothing to resolve. The caller must call `restore()`
     * before this PR's own turn, so its branch is back where this PR's own merge expects it.
     */
    beginLookahead(pr: LandPr, ahead: string): Promise<{ baseRef: string; restore(): void } | undefined>;
    /** Requires needsPreparation for this PR and base first; merges that fetched base snapshot. */
    mergeBase(pr: LandPr, base: string): Promise<{ sha: string } | { conflict: true }>;
    push(branch: string, sha: string): Promise<void>;
  };
  merger: { prepare(pr: LandPr, baseRef?: string, checkOutput?: string): Promise<{ sha: string }> };
  clock: { now(): number; sleep(ms: number): Promise<void> };
  report: ReportRunEvent;
  tokenSummary(): Extract<RunEvent, { type: "token-summary" }>;
  prune(): Promise<void>;
}

function planOrder(queue: readonly LandPr[], matrix: ConflictProbe): LandPr[] {
  const remaining = [...queue];
  const order: LandPr[] = [];
  while (remaining.length) {
    const previous = order.at(-1)?.headRefOid;
    const clean = (pr: LandPr) => matrix.base.some((row) => row.head === pr.headRefOid && row.clean)
      && (previous === undefined || matrix.pairs.some((pair) => pair.clean
        && ((pair.left === previous && pair.right === pr.headRefOid) || (pair.right === previous && pair.left === pr.headRefOid))));
    remaining.sort((left, right) => Number(clean(right)) - Number(clean(left)) || left.number - right.number);
    order.push(remaining.shift()!);
  }
  return order;
}

export async function runLand(ports: LandPorts, options: { baseBranch: string; pollMs?: number; dryRun?: boolean; skip?: readonly number[]; only?: readonly number[]; endAt?: number }): Promise<{ landed: number; skipped: number }> {
  if (options.skip !== undefined && options.only !== undefined) {
    throw new Error("--skip and --only cannot be combined.");
  }
  const release = ports.acquireLock();
  let landed = 0;
  let skipped = 0;
  const previews = new Map<number, { restore(): void }>();
  try {
    const attempted = new Set<number>();
    async function listQueue(): Promise<LandPr[]> {
      return (await ports.github.listPrs(options.baseBranch))
        .filter((pr) => pr.state === "OPEN" && !pr.isDraft && !pr.isCrossRepository && pr.baseRefName === options.baseBranch)
        .filter((pr) => !attempted.has(pr.number))
        .filter((pr) => !options.skip?.includes(pr.number) && (options.only === undefined || options.only.includes(pr.number)))
        .sort((left, right) => left.number - right.number);
    }
    let queue = await listQueue();
    async function plan(): Promise<LandPr[]> {
      const matrix = await ports.git.probe(queue, options.baseBranch);
      const order = planOrder(queue, matrix);
      ports.report({ type: "land-plan", baseBranch: options.baseBranch, queue: [...queue], matrix, order: order.map((pr) => pr.number) });
      return order;
    }
    let order = await plan();
    if (options.dryRun) {
      ports.report({ type: "terminal", text: `SANDCASTLE_DRY_RUN=1 · ${queue.map((pr) => `#${pr.number}`).join(", ")} · nothing landed.` });
      return { landed, skipped };
    }
    while (order.length) {
      if (options.endAt !== undefined && ports.clock.now() >= options.endAt) break;
      const pr = order.shift()!;
      queue.splice(queue.indexOf(pr), 1);
      attempted.add(pr.number);
      let sha = pr.headRefOid;
      let reason: string | undefined;
      const preview = previews.get(pr.number);
      if (preview) {
        preview.restore();
        previews.delete(pr.number);
      }
      const needsPreparation = await ports.git.needsPreparation(pr, options.baseBranch);
      let check = await ports.github.check(sha);
      if (needsPreparation || check !== "passed") {
        ports.report({ type: "log-only", text: `#${pr.number}: merging ${options.baseBranch} into ${pr.headRefName}` });
        const editable = await ports.git.canEdit(pr);
        let merge = editable && !preview
          ? await ports.merger.prepare(pr)
          : await ports.git.mergeBase(pr, options.baseBranch);
        if ("conflict" in merge && editable) merge = await ports.merger.prepare(pr);
        if ("conflict" in merge) reason = `merge with ${options.baseBranch} conflicts; must be finished in its own session`;
        else {
          sha = merge.sha;
          await ports.git.push(pr.headRefName, sha);
          check = await ports.github.check(sha);
        }
      }
      let waitStarted = ports.clock.now();
      let freshRunId: number | undefined;
      let dispatchedRunId: number | undefined;
      let fixAttempts = 0;
      while (!reason && check !== "passed") {
        if (check === "failed") {
          if (fixAttempts === MAX_FIX_ATTEMPTS) {
            reason = `check failed on ${sha} after ${MAX_FIX_ATTEMPTS} fix attempts; must be finished in its own session`;
            break;
          }
          if (!await ports.git.canEdit(pr)) {
            reason = `check failed on ${sha}; checked out in another session's worktree; must be finished in its own session`;
            break;
          }
          const output = await ports.github.failureOutput(sha, freshRunId);
          fixAttempts++;
          ports.report({ type: "log-only", text: `#${pr.number}: CI repair ${fixAttempts}/${MAX_FIX_ATTEMPTS} on ${sha}\n${output}` });
          const fixed = await ports.merger.prepare(pr, undefined, output);
          sha = fixed.sha;
          await ports.git.push(pr.headRefName, sha);
          freshRunId = undefined;
          waitStarted = ports.clock.now();
          check = await ports.github.check(sha);
          continue;
        }
        const next = order[0];
        if (!reason && check === "pending" && next && !previews.has(next.number) && await ports.git.canEdit(next)) {
          const lookahead = await ports.git.beginLookahead(next, sha);
          if (lookahead) {
            previews.set(next.number, lookahead);
            await ports.merger.prepare(next, lookahead.baseRef);
            check = await ports.github.check(sha);
          }
        }
        if (ports.clock.now() - waitStarted > 45 * 60_000) {
          if (dispatchedRunId !== undefined) {
            reason = `check stalled for over 45 minutes again after fresh CI run ${dispatchedRunId}; must be finished in its own session`;
            break;
          }
          ports.report({ type: "log-only", text: `#${pr.number}: check stalled; dispatching fresh CI on ${pr.headRefName}` });
          freshRunId = await ports.github.dispatchCi(pr.headRefName);
          dispatchedRunId = freshRunId;
          waitStarted = ports.clock.now();
          check = await ports.github.check(sha, freshRunId);
          continue;
        }
        ports.report({ type: "log-only", text: `#${pr.number}: waiting for check on ${sha}` });
        await ports.clock.sleep(options.pollMs ?? 30_000);
        check = await ports.github.check(sha, freshRunId);
      }
      if (reason) {
        await ports.github.comment(pr.number, `Sandcastle land skipped this PR: ${reason}.`);
        ports.report({ type: "pr-skipped", number: pr.number, reason });
        skipped++;
      } else {
        ports.report({ type: "log-only", text: `#${pr.number}: check green on ${sha}; squash-merging` });
        await ports.github.squashMerge(pr.number, sha, pr.title);
        ports.report({ type: "pr-landed", number: pr.number, title: pr.title });
        landed++;
        if (options.only === undefined) queue = await listQueue();
        order = await plan();
      }
    }
    await ports.prune();
    ports.report(ports.tokenSummary());
    ports.report({ type: "land-done", landed, skipped });
    return { landed, skipped };
  } finally {
    try { for (const preview of previews.values()) preview.restore(); }
    finally { release(); }
  }
}

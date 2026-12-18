// The per-issue pipeline that runs once an issue's sandbox exists: implementer
// iterations, the dead-run breaker, the reviewer, the Done marker and the WIP
// saves. Everything that touches the SDK, git or Docker arrives as a port, so
// the loop is tested with fakes and the orchestrator only wires real functions in.

import {
  agentSaidText,
  agyErrorLine,
  classifyFailure,
  isAgyQuotaStop,
  isCodexAuthStop,
  isCodexQuotaStop,
  isDeadRun,
  isRunFatal,
  parseQuotaReset,
  parseQuotaResetIn,
  type FailureKind,
} from "./groups.mts";
import { quotaStopKind, type QuotaProvider, type QuotaStopKind } from "./overnight.mts";
import { checkProject } from "./projectCheck.mts";
import { messageEvent, type ReportRunEvent } from "./runReporter.mts";

/** Fix-and-recheck rounds allowed after a red check, per role. */
export const MAX_CHECK_ROUNDS = 3;

/** How much of a red check's output goes back to the agent. */
export const CHECK_TAIL_CHARS = 6000;

/** A failure that should end the whole run rather than just its group. */
const FATAL_REASONS: Record<Exclude<FailureKind, "local">, string> = {
  quota: "Claude usage exhausted",
  auth: "Agent authentication failed",
  network: "Cannot reach the API from inside the sandbox",
  shared: "Every issue in the cycle failed the same way",
};

/** The reason a Gemini quota stop reports, in place of FATAL_REASONS.quota. */
const GEMINI_QUOTA_REASON = "Gemini quota spent — re-run when it resets";

/** The reason a Codex quota stop reports, in place of FATAL_REASONS.quota. */
const CODEX_QUOTA_REASON = "Codex usage limit reached — re-run when it resets";

/** The reason a Codex sign-in stop reports, in place of FATAL_REASONS.auth. */
const CODEX_AUTH_REASON =
  "Codex's sign-in could not be renewed in the sandbox — re-run Sandcastle, which renews it on the host first (or run `codex login` if the host's Codex is signed out too)";

export class RunFatalError extends Error {
  readonly kind: Exclude<FailureKind, "local">;
  /** For a quota stop: when the quota resets, if the message said. */
  readonly resetAt: Date | undefined;
  /** For a quota stop: which limit, read from the whole text rather than the trimmed detail. */
  readonly quotaStop: QuotaStopKind | undefined;
  /** Whose quota or agent stopped: which reset clock to wait on, and which agent to re-probe. */
  readonly provider: QuotaProvider;

  constructor(
    kind: Exclude<FailureKind, "local">,
    detail: string,
    options: {
      resetAt?: Date;
      quotaStop?: QuotaStopKind;
      /** Defaults to Claude, which runs every role not flagged onto agy or Codex. */
      provider?: QuotaProvider;
      /** Replaces FATAL_REASONS[kind], which names Claude. */
      reason?: string;
    } = {},
  ) {
    super(`${options.reason ?? FATAL_REASONS[kind]} — stopping the run. (${detail})`);
    this.kind = kind;
    this.resetAt = options.resetAt;
    this.quotaStop = options.quotaStop;
    this.provider = options.provider ?? "claude";
  }
}

/** Rethrow as fatal when the text names a failure that would kill every group. */
export function throwIfRunFatal(stdout: string): void {
  const text = agentSaidText(stdout);
  const agyError = agyErrorLine(text);
  if (agyError) {
    // A non-quota AGY_ERROR (a model or agent error) is the group's own dead
    // run, like any other implementer failure — not run-fatal (#729).
    if (!isAgyQuotaStop(agyError)) return;
    // The line names no limit and not always a reset: the orchestrator prefers
    // `agy -p "/usage"` for both (#732), so "session" only stands until it reads it.
    throw new RunFatalError("quota", agyError.slice(0, 200), {
      resetAt: parseQuotaResetIn(agyError, new Date()),
      quotaStop: "session",
      provider: "gemini",
      reason: GEMINI_QUOTA_REASON,
    });
  }
  const kind = classifyFailure(text);
  // Claude's wording is read first, so a Claude stop is never put on Codex's
  // clock. Codex's message names no limit and no machine-readable reset: the
  // orchestrator reads both from Codex's app-server, so "session" only stands
  // until it does.
  if (kind === "local" && isCodexQuotaStop(text)) {
    throw new RunFatalError("quota", text.slice(0, 200), {
      quotaStop: "session",
      provider: "codex",
      reason: CODEX_QUOTA_REASON,
    });
  }
  // Every sandbox shares one sign-in, so one that can't renew stops them all.
  if (kind === "local" && isCodexAuthStop(text)) {
    throw new RunFatalError("auth", text.slice(0, 200), { provider: "codex", reason: CODEX_AUTH_REASON });
  }
  if (isRunFatal(kind)) {
    throw new RunFatalError(kind, text.slice(0, 200), {
      resetAt: kind === "quota" ? parseQuotaReset(text, new Date()) : undefined,
      quotaStop: kind === "quota" ? quotaStopKind(text) : undefined,
    });
  }
}

/**
 * The integration branch's own state is wrong — a red check, a merge left
 * unfinished — judged by git and the check, never by an agent's words. Its
 * message carries the check's output tail, which is test output: a test that
 * prints "Network Error" would otherwise stop the whole run as unreachable.
 */
export class BranchStateError extends Error {
  override name = "BranchStateError";
}

/**
 * The run-fatal stop a caught error names, or undefined when it is the
 * group's own failure. A BranchStateError is always the group's own.
 */
export function runFatalStop(error: unknown): RunFatalError | undefined {
  if (error instanceof RunFatalError) return error;
  if (error instanceof BranchStateError) return undefined;
  try {
    throwIfRunFatal(error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error));
  } catch (stop) {
    return stop as RunFatalError;
  }
  return undefined;
}

/**
 * What to do when the merger agent's run throws. Quota, auth and network
 * failures end the run; anything else, the SDK's idle timeout included, is
 * judged by the branch state the merger left behind (#498, #804).
 */
export function mergerFailureVerdict(error: unknown): "rethrow" | "judge-branch" {
  return runFatalStop(error) !== undefined ? "rethrow" : "judge-branch";
}

/**
 * The session id a thrown run still carries. Set by our SDK patch
 * (patches/@ai-hero+sandcastle+0.12.0.patch) when the agent exits with an
 * error, e.g. on a usage limit, after its session was copied to the host.
 */
function sessionIdOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("sessionId" in error)) return undefined;
  return typeof error.sessionId === "string" ? error.sessionId : undefined;
}

/** What one agent run reports back, already translated from the SDK's result. */
export type RunResult = {
  stdout: string;
  commits: { sha: string }[];
  /** The agent emitted its completion signal. */
  completed: boolean;
  /** `resumeSession` can continue this run's session. */
  resumable: boolean;
  /** The agent's session id, when the SDK captured one. */
  sessionId?: string;
};

export type Role = "implementer" | "reviewer";

export type IssueLoopPorts = {
  /** Start a fresh run for the role. `model` is set for the reviewer only. */
  startRun(request: {
    role: Role;
    model?: string;
    /** Continue this saved session (implementer only). */
    resumeSessionId?: string;
    /** Failure context a cold start must be told, e.g. a red check's tail. */
    extraPrompt?: string;
  }): Promise<RunResult>;
  /** Continue the most recent run's session with a short prompt. */
  resumeSession(prompt: string): Promise<RunResult>;
  /** Run a shell command in the issue's sandbox. */
  exec(command: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Run a full check once the machine has room for one. */
  withCheckSlot<T>(work: () => Promise<T>): Promise<T>;
  /** Commit whatever is loose in the worktree; true when a commit was made. */
  saveWorktree(reason: "iteration-ended" | "run-died" | "formatted"): boolean;
  /** Write the Done marker for this issue. */
  writeDone(): void;
  /** Whether the implementer's COMPLETE is recorded for the branch's current commit. */
  hasImplementerComplete(): boolean;
  /** Record that the implementer ended with COMPLETE on this commit. */
  writeImplementerComplete(): void;
  /** Whether the reviewer's review is recorded for the branch's current commit. */
  hasReviewerComplete(): boolean;
  /** Record that the reviewer finished on this commit. */
  writeReviewerComplete(): void;
  /** The saved session id of an earlier run, if any. */
  readSession(): string | undefined;
  writeSession(sessionId: string): void;
  /** Forget the saved session. */
  clearSession(): void;
  abortSignal: AbortSignal;
  /** The tree id the check would test, or undefined when the worktree is dirty. */
  cleanTree(): string | undefined;
  /** Whether the check has already passed on this tree, in any sandbox or run. */
  isGreenTree(tree: string): boolean;
  recordGreenTree(tree: string): void;
  /** Picked when the reviewer starts, from the branch's diff by then. */
  reviewerModel(): { model: string; reason: string; changedLines: number };
  /** Whether the branch differs from the integration branch at all; with no diff there is nothing to review. */
  hasChanges(): boolean;
};

export type IssueLoopOptions = {
  issueNumber: number;
  maxSteps: number;
  /** The current agent log, including when an agent throws. */
  logPath?: () => string;
  continuePrompt: string;
  /** The full check, already wrapped in its time limit. */
  checkCommand: string;
  /** The project's formatter, run and committed before every check; none when absent. */
  formatCommand?: string;
  /** Refresh installed dependencies when the check finds a broken installation. */
  refreshDepsCommand?: string;
  /** Report run output to the terminal and run log. */
  report?: ReportRunEvent;
  /** True once an overnight run's end time has passed: no further agent run starts. */
  pastEndTime?: () => boolean;
};

export type IssueLoopResult = {
  commits: { sha: string }[];
  completed: boolean;
  /** Present when `completed` is false. */
  reason?: "dead-run" | "step-limit" | "check-rounds-used-up" | "end-time";
};

const fixPrompt = (tail: string) =>
  `The check (full test suite and lint) failed. The end of its output:\n\n${tail}\n\nFix these failures, commit, and signal completion again.`;

/**
 * Run the formatter, commit what it changed, then the full check. Returns the
 * output tail when the check is red (a timeout counts as red), undefined when green.
 * A tree the check already passed is not checked again — most often a reviewer
 * that changed nothing after the implementer's green check. The result is
 * logged against `after`, the run it followed, so a log shows which step failed (#810).
 * `beforeCheck` runs after formatting commits but before the check starts, so a
 * caller can refresh a marker the formatter's commit just invalidated.
 */
async function formatAndCheck(
  ports: IssueLoopPorts,
  options: IssueLoopOptions,
  after: string,
  beforeCheck?: () => void,
): Promise<string | undefined> {
  if (options.formatCommand !== undefined) {
    await ports.exec(options.formatCommand);
    ports.saveWorktree("formatted");
  }
  beforeCheck?.();
  const say = (text: string) => options.report?.({ type: "log-only", text });
  return checkProject({ ...ports, refreshDepsCommand: options.refreshDepsCommand }, {
    command: options.checkCommand,
    tailChars: CHECK_TAIL_CHARS,
    onCached: () => say(`Check after ${after} skipped — this exact tree already passed it.`),
    onRefresh: () => say(`Check after ${after} found broken dependencies — refreshing and checking again.`),
    onRetry: () => say(`Check after ${after} lost an npm cache race with another sandbox — checking again.`),
    onOutput: (output) => say(output),
    onResult: (tail) => {
      say(tail === undefined ? `Check after ${after} passed.` : `Check after ${after} failed:\n${tail}`);
      if (tail !== undefined) options.report?.({ type: "check-failed", issue: options.issueNumber,
        step: after.startsWith("step ") ? Number(after.slice(5)) : after,
        logPath: options.logPath?.() ?? "(agent log unavailable)" });
    },
  });
}

/**
 * Run the reviewer (unless the diff is empty), fix rounds if the check fails,
 * and mark the issue done.
 */
async function finishIssue(
  ports: IssueLoopPorts,
  options: IssueLoopOptions,
  commits: { sha: string }[],
  report: ReportRunEvent,
  pastEndTime: () => boolean,
): Promise<IssueLoopResult> {
  if (!ports.hasReviewerComplete() && !ports.hasChanges()) {
    // A reviewer of an empty diff costs as much as any other and can find nothing.
    report(messageEvent("No changes against the integration branch — no reviewer needed."));
    ports.writeDone();
    ports.clearSession();
    return { commits, completed: true };
  }
  let reviewer: ReturnType<IssueLoopPorts["reviewerModel"]> | undefined;
  let review: RunResult | undefined;
  if (!ports.hasReviewerComplete()) {
    if (pastEndTime()) {
      report(messageEvent("End time reached — the reviewer starts on the next run."));
      return { commits, completed: false, reason: "end-time" };
    }
    reviewer = ports.reviewerModel();
    report({ type: "log-only", text: `Reviewer: ${reviewer.model} (${reviewer.reason}).` });
    report({ type: "review-started", issue: options.issueNumber, model: reviewer.model, changedLines: reviewer.changedLines });
    review = await ports.startRun({ role: "reviewer", model: reviewer.model });
    commits.push(...review.commits);
    throwIfRunFatal(review.stdout);
    ports.saveWorktree("iteration-ended");
    ports.writeReviewerComplete();
  }
  for (let round = 0; ; round++) {
    ports.abortSignal.throwIfAborted();
    const reviewTail = await formatAndCheck(
      ports,
      options,
      round === 0 ? "the reviewer" : `the reviewer's fix round ${round}`,
      () => {
        // Formatting belongs to this review's check phase; keep its checkpoint current.
        if (!ports.hasReviewerComplete()) ports.writeReviewerComplete();
      },
    );
    if (reviewTail === undefined) break;
    if (round >= MAX_CHECK_ROUNDS) {
      report(messageEvent("Check still red after the reviewer's three fix rounds — leaving the branch unfinished."));
      return { commits, completed: false, reason: "check-rounds-used-up" };
    }
    if (pastEndTime()) {
      report(messageEvent("End time reached — the reviewer's fix round waits for the next run."));
      return { commits, completed: false, reason: "end-time" };
    }
    reviewer ??= ports.reviewerModel();
    review = review?.resumable
      ? await ports.resumeSession(fixPrompt(reviewTail))
      : await ports.startRun({ role: "reviewer", model: reviewer.model, extraPrompt: fixPrompt(reviewTail) });
    commits.push(...review.commits);
    throwIfRunFatal(review.stdout);
    ports.saveWorktree("iteration-ended");
    ports.writeReviewerComplete();
  }
  ports.writeDone();
  ports.clearSession();
  return { commits, completed: true };
}

/**
 * Drive the implementer one step at a time until it finishes or dies, then
 * review it. A fired `abortSignal` stops it at the next step boundary (after
 * saving) by throwing the signal's reason. Done means the reviewer finished without a fatal failure. Throws
 * RunFatalError when any run's output names a run-fatal failure; loose work is
 * saved first.
 */
export async function runIssueLoop(
  ports: IssueLoopPorts,
  options: IssueLoopOptions,
): Promise<IssueLoopResult> {
  const report = options.report ?? (() => {});
  const pastEndTime = options.pastEndTime ?? (() => false);

  /** An implementer run that throws still saves its session, so the next run resumes it. */
  const keepingSession = async (run: () => Promise<RunResult>): Promise<RunResult> => {
    try {
      return await run();
    } catch (error) {
      const sessionId = sessionIdOf(error);
      if (sessionId) ports.writeSession(sessionId);
      throw error;
    }
  };

  /** Step 1 picks up a session saved by an earlier run; a failed resume starts cold. */
  const startImplementer = async (step: number, extraPrompt?: string): Promise<RunResult> => {
    const saved = step === 1 ? ports.readSession() : undefined;
    if (saved) {
      try {
        return await keepingSession(() =>
          ports.startRun({ role: "implementer", resumeSessionId: saved, extraPrompt }),
        );
      } catch (error) {
        // An abort is not a stale session: starting cold would run a second agent.
        if (ports.abortSignal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throwIfRunFatal(message);
        report(messageEvent(`Could not resume saved session ${saved} (${message.slice(0, 120)}) — starting cold.`));
      }
    }
    return keepingSession(() => ports.startRun({ role: "implementer", extraPrompt }));
  };

  try {
    const history: { commits: number; completed: boolean }[] = [];
    const commits: { sha: string }[] = [];
    let previous: RunResult | undefined;
    let checkRounds = 0;
    let pendingFix: string | undefined;

    if (ports.hasReviewerComplete()) {
      report(messageEvent(`Implementer and reviewer for #${options.issueNumber} skipped — its review is already recorded; checking before Done.`));
      return await finishIssue(ports, options, commits, report, pastEndTime);
    }

    if (ports.hasImplementerComplete()) {
      report(messageEvent(`Implementer for #${options.issueNumber} skipped — its COMPLETE is still current.`));
      ports.abortSignal.throwIfAborted();
      const tail = await formatAndCheck(ports, options, "the implementer");
      if (tail === undefined) {
        return await finishIssue(ports, options, commits, report, pastEndTime);
      }
      pendingFix = fixPrompt(tail);
    }

    for (let step = 1; step <= options.maxSteps; step++) {
      // A sibling's run-fatal failure stops this issue at the step boundary;
      // the finally below saves whatever is loose.
      ports.abortSignal.throwIfAborted();
      // A run already going finishes; the end time only stops the next one.
      if (pastEndTime()) {
        report(messageEvent("End time reached — not starting another implementer run."));
        return { commits, completed: false, reason: "end-time" };
      }
      if (step > 1 && !previous?.resumable) {
        report(messageEvent(`No session to resume — step ${step} starts cold.`));
      }
      const result = previous?.resumable
        ? await keepingSession(() => ports.resumeSession(pendingFix ?? options.continuePrompt))
        : await startImplementer(step, pendingFix);
      previous = result;
      pendingFix = undefined;
      if (result.sessionId) ports.writeSession(result.sessionId);

      // A quota death usually throws (see keepingSession) but can resolve its run, so stdout matters too.
      throwIfRunFatal(result.stdout);

      commits.push(...result.commits);
      const saved = ports.saveWorktree("iteration-ended");
      history.push({
        commits: result.commits.length + (saved ? 1 : 0),
        completed: result.completed,
      });

      if (result.completed) {
        ports.abortSignal.throwIfAborted();
        const tail = await formatAndCheck(ports, options, `step ${step}`);
        if (tail !== undefined) {
          // Each fix round is a step, so it counts against maxSteps.
          if (++checkRounds > MAX_CHECK_ROUNDS) {
            report(messageEvent("Check still red after three fix rounds — leaving the branch unfinished."));
            return { commits, completed: false, reason: "check-rounds-used-up" };
          }
          pendingFix = fixPrompt(tail);
          continue;
        }

        ports.writeImplementerComplete();
        return await finishIssue(ports, options, commits, report, pastEndTime);
      }

      if (isDeadRun(history)) {
        return { commits, completed: false, reason: "dead-run" };
      }
    }

    return { commits, completed: false, reason: "step-limit" };
  } finally {
    // Safety net for a fatal failure anywhere above. A no-op on a clean tree.
    ports.saveWorktree("run-died");
  }
}

// Own reviewer model selection and whole-file diff presentation.

import {
  AGY_MEDIUM_MODEL,
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_LARGE_REVIEW_MODEL,
  CODEX_MODEL,
  type AgentKind,
} from "./rolePlan.mts";

/** Changed lines at which the reviewer moves to its larger model: Sonnet to Opus, Sol to Astra. */
export const OPUS_LINE_THRESHOLD = 200;

/** Maximum estimated tokens of pasted diffs; omitted files are listed separately. */
export const FULL_DIFF_TOKEN_LIMIT = 15_000;

/**
 * Added plus removed lines in `git diff --numstat` output, `lockfiles` and paths
 * matching `testFiles` ignored: tests are cheap to review, and counting them
 * would send a small, well-tested change to Opus.
 */
export function changedLines(numstat: string, lockfiles: string[], testFiles: readonly RegExp[] = []): number {
  let total = 0;
  for (const line of numstat.split("\n")) {
    const [added, removed, rawPath] = line.split("\t");
    if (rawPath === undefined) continue;
    const path = rawPath.trim();
    if (lockfiles.includes(path) || testFiles.some((pattern) => pattern.test(path))) continue;
    total += (Number(added) || 0) + (Number(removed) || 0);
  }
  return total;
}

/** The reviewer model for a diff of `lines` changed lines, with the reason. */
export function chooseReviewerModel(
  lines: number,
  kind: AgentKind = "claude",
): { model: string; reason: string } {
  if (kind === "agy") {
    return { model: AGY_MEDIUM_MODEL, reason: `${lines} changed lines, agy reviewer uses medium effort` };
  }
  const [small, large] =
    kind === "codex"
      ? [CODEX_MODEL.smallReview, CODEX_MODEL.largeReview]
      : [CLAUDE_DEFAULT_MODEL, CLAUDE_LARGE_REVIEW_MODEL];
  return lines < OPUS_LINE_THRESHOLD
    ? { model: small, reason: `${lines} changed lines, under ${OPUS_LINE_THRESHOLD}` }
    : { model: large, reason: `${lines} changed lines, ${OPUS_LINE_THRESHOLD} or more` };
}

/** Rough token count: four characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * The text for the review prompt: each file's whole diff pasted in git order
 * as long as it fits the running token budget, then a `--stat`-style list of
 * every file left out (always including `dataDirectory`) with the exact
 * `git diff` command that opens it. A file never fits partially — once one is
 * too big for what's left of the budget, later, smaller files are still tried.
 */
export function reviewDiff(
  files: readonly { path: string; diff: string }[],
  range: string,
  tokenBudget = FULL_DIFF_TOKEN_LIMIT,
  dataDirectory?: string,
): string {
  let pasted = "";
  const omitted: string[] = [];
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const dataPrefix = dataDirectory ? `${dataDirectory.replace(/\/+$/, "")}/` : undefined;
  for (const file of files) {
    if (!file.diff) continue;
    const candidate = pasted ? `${pasted}\n${file.diff}` : file.diff;
    if (!(dataPrefix && file.path.startsWith(dataPrefix)) && estimateTokens(candidate) <= tokenBudget) {
      pasted = candidate;
    } else {
      omitted.push(
        `${file.path} | ${file.diff.length} characters (~${estimateTokens(file.diff)} tokens) | git diff ${quote(range)} -- ${quote(file.path)}`,
      );
    }
  }
  if (!omitted.length) return pasted;
  return `${pasted ? `${pasted}\n\n` : ""}Files omitted (--stat):\n${omitted.join("\n")}`;
}

// Own per-run token attribution, provider accounting, rendering and log-retention selection.

import { readFileSync } from "node:fs";
import type { IterationResult, IterationUsage } from "@ai-hero/sandcastle";
import { agyThinkingTokens } from "./antigravity.mts";
import { codexSessionUsage } from "./codex.mts";
import type { RoleAgent } from "./rolePlan.mts";
import type { Role } from "./issueLoop.mts";
import type { BatchRole } from "./runState.mts";

/** Account for completed issue and batch iterations within one run. */
export class RunReport {
  private readonly usageRows: UsageRow[] = [];
  private readonly countedMessages = new Set<string>();
  private readonly countedCodexEvents = new Set<string>();
  private readonly agyConversationTotals = new Map<string, IterationUsage & { thinkingTokens: number }>();
  private readonly startedMs: number;

  /** Set the cutoff shared by all captured sessions in this run. */
  constructor(startedMs: number) {
    this.startedMs = startedMs;
  }

  /** Sum recorded tokens independently of the detailed table rendering. */
  totals(): { inputTokens: number; outputTokens: number; cacheReadTokens: number } {
    return this.usageRows.reduce((total, row) => ({
      inputTokens: total.inputTokens + row.inputTokens,
      outputTokens: total.outputTokens + row.outputTokens,
      cacheReadTokens: total.cacheReadTokens + (row.cacheReadTokens ?? 0),
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
  }

  /** Render the recorded steps and their combined totals. */
  render(): string {
    return formatUsageTable(this.usageRows);
  }

  /**
   * Read and parse every iteration's captured session file, best-effort: a
   * missing or unreadable capture is skipped rather than failing the run.
   */
  private recordCapturedUsage(
    issue: string,
    role: string,
    iterations: readonly IterationResult[],
    parse: (
      jsonl: string,
      sinceMs: number,
      counted: Set<string>,
    ) => Required<Pick<UsageRow, "inputTokens" | "outputTokens" | "cacheReadTokens">>,
    counted: Set<string>,
  ): void {
    for (const { sessionFilePath } of iterations) {
      if (!sessionFilePath) continue;
      let jsonl: string;
      try {
        jsonl = readFileSync(sessionFilePath, "utf-8");
      } catch {
        continue;
      }
      this.usageRows.push({ issue, role, ...parse(jsonl, this.startedMs, counted) });
    }
  }

  /**
   * Record the token use of one finished Claude step from its captured session.
   * The iteration's own `usage` is not read: it is the last message's context
   * window, not what the step spent (lib/runReport.mts).
   */
  private recordSessionUsage(issue: string, role: string, iterations: readonly IterationResult[]): void {
    this.recordCapturedUsage(issue, role, iterations, sessionUsage, this.countedMessages);
  }

  /**
   * Record the token use of one finished `agy` step from the totals its stream
   * reported (#731). `agy` copies no session to the host, so there is no JSONL
   * to dedupe against. A resumed conversation reports its cumulative usage
   * (checked against `agy` 1.4.6, #788), so each step records the difference from
   * the conversation's previous total.
   */
  private recordStreamUsage(issue: string, role: string, iterations: readonly IterationResult[]): void {
    for (const { usage, sessionId } of iterations) {
      if (!usage) continue;
      const total = { ...usage, thinkingTokens: agyThinkingTokens(usage) };
      const prev = sessionId ? this.agyConversationTotals.get(sessionId) : undefined;
      if (sessionId) this.agyConversationTotals.set(sessionId, total);
      this.usageRows.push({
        issue,
        role,
        ...streamStepUsage(total, prev),
      });
    }
  }

  /** Record the token use of a Codex step from its captured session file (lib/codex.mts). */
  private recordCodexUsage(issue: string, role: string, iterations: readonly IterationResult[]): void {
    this.recordCapturedUsage(issue, role, iterations, codexSessionUsage, this.countedCodexEvents);
  }

  /**
   * Record a role's token use from wherever its agent left it: an agy role's own
   * stream, in a row named after the model that ran; a Codex role's captured
   * session, in a row named after its label; a Claude role's captured session,
   * in a row named after the role (#731/#802).
   */
  recordRoleUsage(
    issue: string,
    role: Role | BatchRole,
    agent: Pick<RoleAgent, "kind" | "model" | "label">,
    iterations: readonly IterationResult[],
  ): void {
    if (agent.kind === "agy") this.recordStreamUsage(issue, agent.model, iterations);
    else if (agent.kind === "codex") this.recordCodexUsage(issue, agent.label, iterations);
    else this.recordSessionUsage(issue, role, iterations);
  }
}

/** Tokens one agent step used, attributed to an issue and a role. */
export interface UsageRow {
  issue: string;
  role: string;
  inputTokens: number;
  outputTokens: number;
  /** Set for `agy` rows; unset for Claude's, which counts thinking as output. */
  thinkingTokens?: number;
  /** Prompt tokens served from cache, kept out of `inputTokens` because they cost a fraction of it. */
  cacheReadTokens?: number;
}

/** The usage one `agy` iteration's stream result reports. */
export interface StreamUsageInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens?: number;
  readonly cacheReadInputTokens?: number;
}

/**
 * The tokens an `agy` step spent: for a resumed conversation whose stream
 * reports cumulative totals, only the difference from the previous total.
 */
export function streamStepUsage(
  usage: StreamUsageInput,
  previous?: StreamUsageInput,
): Required<Pick<UsageRow, "inputTokens" | "outputTokens" | "thinkingTokens" | "cacheReadTokens">> {
  return {
    inputTokens: usage.inputTokens - (previous?.inputTokens ?? 0),
    outputTokens: usage.outputTokens - (previous?.outputTokens ?? 0),
    thinkingTokens: (usage.thinkingTokens ?? 0) - (previous?.thinkingTokens ?? 0),
    cacheReadTokens: (usage.cacheReadInputTokens ?? 0) - (previous?.cacheReadInputTokens ?? 0),
  };
}

/**
 * Tokens a captured Claude Code session JSONL spent: every assistant message
 * sent at or after `sinceMs`, each counted once. Claude Code writes one line
 * per content block, all carrying the same message id and usage, and a resumed
 * session carries earlier steps' messages, so ids already in `counted` are
 * skipped and new ones added to it. The SDK's own `usage` is only the last
 * message's, which is a context-window size, not what the step cost.
 */
export function sessionUsage(
  jsonl: string,
  sinceMs: number,
  counted: Set<string>,
): Required<Pick<UsageRow, "inputTokens" | "outputTokens" | "cacheReadTokens">> {
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const id = entry.message?.id;
    const usage = entry.message?.usage;
    if (entry.type !== "assistant" || typeof id !== "string" || !usage) continue;
    if (counted.has(id) || !(Date.parse(entry.timestamp) >= sinceMs)) continue;
    counted.add(id);
    total.inputTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    total.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
    total.outputTokens += usage.output_tokens ?? 0;
  }
  return total;
}

/** Logs older than this are deleted at the start of a run. */
export const LOG_RETENTION_DAYS = 30;

/**
 * One row per step, numbered within its issue and role so a resumed step reads
 * on its own (#810), with a totals line. The number counts recorded rows across
 * the whole run, so a step that recorded no usage, or a later cycle, shifts it
 * from the issue loop's own step count. A Claude row leaves Thinking at zero:
 * Claude counts thinking as Output, so only an `agy` row fills all four
 * columns (#731).
 */
export function formatUsageTable(rows: UsageRow[]): string {
  if (rows.length === 0) return "No agent usage was recorded this run.";

  const counts = (r: UsageRow) => [r.inputTokens, r.outputTokens, r.thinkingTokens ?? 0, r.cacheReadTokens ?? 0];
  const steps = new Map<string, number>();
  const header = ["Issue", "Role", "Step", "Input", "Output", "Thinking", "Cache-read"];
  const body = rows.map((r) => {
    const key = `${r.issue}\0${r.role}`;
    const step = (steps.get(key) ?? 0) + 1;
    steps.set(key, step);
    return [r.issue, r.role, String(step), ...counts(r).map(String)];
  });
  const totals = rows.reduce((running, r) => running.map((n, i) => n + counts(r)[i]!), [0, 0, 0, 0]);
  const total = ["Total", "", "", ...totals.map(String)];

  const all = [header, ...body, total];
  const widths = header.map((_, i) => Math.max(...all.map((l) => l[i]!.length)));
  const fmt = (l: string[]) =>
    l
      .map((cell, i) => (i < 2 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)))
      .join("  ")
      .trimEnd();
  return all.map(fmt).join("\n");
}

/** Names of the files whose modification time is more than 30 days before now. */
export function logsToDelete(files: { name: string; mtimeMs: number }[], nowMs: number): string[] {
  const cutoff = nowMs - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return files.filter((f) => f.mtimeMs < cutoff).map((f) => f.name);
}

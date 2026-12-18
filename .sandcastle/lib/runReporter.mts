// Render run events independently for the terminal and the plain run log.

import { stripVTControlCharacters } from "node:util";
import type { ConflictProbe } from "./conflictProbe.mts";

/** The purpose and size of one group in the run plan. */
export type RunPlanGroup = {
  title: string; number?: number; issueCount: number;
  issues: { number: number; title: string; blockers: number[] }[];
};

/** Name a spec or solo group without repeating the spec prefix. */
function groupName(group: { title: string; number?: number }): string {
  return `${group.title.replace(/^Spec: /, "")}${group.number === undefined ? "" : ` (#${group.number})`}`;
}

/** Describe run progress independently of its presentation. */
export type RunEvent =
  | { type: "run-started"; total: number }
  | { type: "run-plan"; groups: RunPlanGroup[]; roles: string; dryRun: boolean }
  | { type: "group-started"; index: number; total: number; title: string; number?: number; issueCount: number; alreadyMerged: number; blocked: number }
  | { type: "pr-ready" | "pr-left-as-draft"; url: string }
  | { type: "group-progress"; merged: number[] }
  | { type: "issue-started"; issue: number; title: string }
  | { type: "review-started"; issue: number; model: string; changedLines: number }
  | { type: "check-failed"; issue: number; step: number | string; logPath: string }
  | { type: "issue-merged"; issue: number; conflicts: number; unblocked: number[] }
  | { type: "issue-failed"; issue: number; reason: string; logPath: string; excerpt: string }
  | { type: "quota-wait"; reason: string; until: string }
  | { type: "account-swap"; from: string; to: string }
  | { type: "end-time-reached" }
  | { type: "fatal-stop"; reason: string }
  | { type: "run-done"; prs: number }
  | { type: "pr-landed"; number: number; title: string }
  | { type: "pr-skipped"; number: number; reason: string }
  | { type: "land-done"; landed: number; skipped: number }
  | { type: "land-plan"; baseBranch: string; queue: readonly { number: number; headRefOid: string }[]; matrix: ConflictProbe; order: number[] }
  | { type: "token-summary"; inputTokens: number; outputTokens: number; cacheReadTokens: number; table: string }
  | { type: "terminal"; text: string; stream?: "stdout" | "stderr" }
  | { type: "log-only"; text: string };

export type ReportRunEvent = (event: RunEvent) => void;

/** Carry a message that still travels as text, until a typed event replaces it. */
export function messageEvent(text: string): Extract<RunEvent, { type: "terminal" }> {
  return { type: "terminal", text };
}

/** Carry a warning that still travels as text on stderr, until a typed event replaces it. */
export function warningEvent(text: string): RunEvent {
  return { type: "terminal", text, stream: "stderr" };
}

/** Render one event without writing to either output sink. */
export function renderRunEvent(event: Extract<RunEvent, { text: string }>, options: { isTTY: boolean }): {
  terminal: string; log: string; stream: "stdout" | "stderr";
} {
  const plain = stripVTControlCharacters(event.text) + "\n";
  if (event.type === "log-only") return { terminal: "", log: plain, stream: "stdout" };
  return { terminal: options.isTTY ? event.text + "\n" : plain, log: plain, stream: event.stream ?? "stdout" };
}

/** Own the run-wide tally while rendering successive events into separate sinks. */
export function createRunReporter(options: { isTTY: boolean }): (event: RunEvent) => ReturnType<typeof renderRunEvent> {
  let total = 0;
  const merged = new Set<number>();
  const failed = new Set<number>();
  return (event) => {
    if (event.type === "token-summary") {
      const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
      /** Format one total with the compact lowercase thousands suffix. */
      const tokens = (count: number) => compact.format(count).replace("K", "k");
      const terminal = `Tokens: ${tokens(event.inputTokens)} in · ${tokens(event.outputTokens)} out · ${tokens(event.cacheReadTokens)} cache-read\n`;
      return { terminal, log: stripVTControlCharacters(`Token use this run:\n${event.table}\n${terminal}`), stream: "stdout" };
    }
    if ("text" in event) return renderRunEvent(event, options);
    if (event.type === "land-plan") {
      const label = (number: number) => `#${number}`;
      const labels = event.queue.map((pr) => label(pr.number));
      const lines = [`Eligible queue: ${labels.join(", ") || "(empty)"}`, "Conflict matrix (clean / conflict):",
        ["PR", event.baseBranch, ...labels].join("\t")];
      for (const pr of event.queue) {
        const base = event.matrix.base.find((row) => row.head === pr.headRefOid);
        const cells = event.queue.map((other) => {
          if (other.number === pr.number) return "—";
          const pair = event.matrix.pairs.find((row) =>
            (row.left === pr.headRefOid && row.right === other.headRefOid) || (row.right === pr.headRefOid && row.left === other.headRefOid));
          return pair?.clean ? "clean" : "conflict";
        });
        lines.push([label(pr.number), base?.clean ? "clean" : "conflict", ...cells].join("\t"));
      }
      lines.push(`Planned order: ${event.order.map(label).join(" → ") || "(empty)"}`);
      return renderRunEvent(messageEvent(lines.join("\n")), options);
    }
    if (event.type === "group-started") {
      return renderRunEvent(messageEvent(`\n━━ Group ${event.index}/${event.total} · ${groupName(event)}\n   ${event.issueCount} issues · ${event.alreadyMerged} already merged · ${event.blocked} blocked`), options);
    }
    if (event.type === "run-plan") {
      const lines = [`${event.groups.length} groups · ${event.groups.reduce((sum, group) => sum + group.issueCount, 0)} issues`];
      for (const [index, group] of event.groups.entries()) {
        lines.push(`  ${index + 1}. ${groupName(group)} · ${group.issueCount}`);
        if (event.dryRun) for (const issue of group.issues) {
          const blockers = issue.blockers.length ? ` [blocked by ${issue.blockers.map((number) => `#${number}`).join(", ")}]` : "";
          lines.push(`    #${issue.number} ${issue.title}${blockers}`);
        }
      }
      lines.push(event.roles);
      return renderRunEvent(messageEvent(lines.join("\n")), options);
    }
    if (event.type === "pr-ready" || event.type === "pr-left-as-draft") {
      const text = event.type === "pr-ready" ? `   ✓ PR ready for review: ${event.url}` : `   PR stays a draft — work outstanding: ${event.url}`;
      const rendered = renderRunEvent(messageEvent(text), options);
      if (options.isTTY && event.type === "pr-ready") rendered.terminal = rendered.terminal.replace("✓", "\x1b[32m✓\x1b[0m");
      return rendered;
    }
    if (event.type === "run-started") total = event.total;
    if (event.type === "group-progress") event.merged.forEach((issue) => merged.add(issue));
    if (event.type === "issue-merged") merged.add(event.issue);
    if (event.type === "issue-failed") failed.add(event.issue);
    const counter = `[${merged.size}/${total}${failed.size ? ` · ${failed.size} failed` : ""}]`;
    let text = "";
    const remaining = `${Math.max(0, total - merged.size)} issues left for the next run`;
    switch (event.type) {
      case "quota-wait": text = `⏸ ${event.reason} Waiting until ${event.until}, then continuing.`; break;
      case "account-swap": text = `⏸ Codex account "${event.from}" is out of quota; switching to "${event.to}".`; break;
      case "end-time-reached": text = `⏸ End time reached · ${remaining}`; break;
      case "fatal-stop": text = `✗ Fatal stop: ${event.reason.replace(/[\r\n]+/g, " ")} · ${remaining}`; break;
      case "run-done": text = `✓ Done · ${event.prs} PRs · ${merged.size}/${total} issues${failed.size ? ` · ${failed.size} failed` : ""}`; break;
      case "pr-landed": text = `✓ #${event.number} landed · ${event.title.replace(/[\r\n]+/g, " ")}`; break;
      case "pr-skipped": text = `✗ #${event.number} skipped · ${event.reason.replace(/[\r\n]+/g, " ")}`; break;
      case "land-done": text = `✓ Done · ${event.landed} landed · ${event.skipped} skipped`; break;
      case "issue-started": text = `▶ #${event.issue} ${event.title}`; break;
      case "review-started": text = `  #${event.issue} reviewing (${event.model}, ${event.changedLines} lines)`; break;
      case "check-failed": text = `✗ #${event.issue} check failed (${typeof event.step === "number" ? `step ${event.step}` : event.step}) — retrying · log: ${event.logPath}`; break;
      case "issue-merged":
        text = `✓ #${event.issue} merged${event.conflicts ? ` (merger resolved ${event.conflicts} conflicting ${event.conflicts === 1 ? "file" : "files"})` : ""}${event.unblocked.length ? ` · unblocked ${event.unblocked.map((issue) => `#${issue}`).join(", ")}` : ""}`;
        break;
      case "issue-failed":
        text = `✗ #${event.issue} ${event.reason.replace(/[\r\n]+/g, " ")} · log: ${event.logPath}`;
        if (event.excerpt.trim()) text += "\n" + stripVTControlCharacters(event.excerpt).trim().split("\n").slice(-4).map((line) => `    ${line.slice(0, 240)}`).join("\n");
        break;
    }
    if (!text) return { terminal: "", log: "", stream: "stdout" };
    const prefix = ["run-done", "land-done", "pr-landed", "pr-skipped"].includes(event.type) ? "" : `${counter} `;
    const plain = `${prefix}${text}\n`;
    const colour = text.startsWith("✓") ? "\x1b[32m" : text.startsWith("✗") ? "\x1b[31m" : text.startsWith("⏸") ? "\x1b[33m" : "";
    const coloured = `${prefix}${colour}${text[0]}\x1b[0m${text.slice(1)}\n`;
    return {
      terminal: options.isTTY && colour ? coloured : stripVTControlCharacters(plain),
      log: stripVTControlCharacters(plain), stream: "stdout",
    };
  };
}

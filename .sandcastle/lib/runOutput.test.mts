// Verify independent output sinks with real writable streams.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { connectRunOutput } from "./runOutput.mts";

/** Collect terminal and log text from the production output connector. */
function outputs(isTTY: boolean, failLog = false) {
  const stdout = Object.assign(new PassThrough(), { isTTY });
  const stderr = new PassThrough();
  let terminal = "";
  let warnings = "";
  let log = "";
  stdout.setEncoding("utf8").on("data", (chunk) => { terminal += chunk; });
  stderr.setEncoding("utf8").on("data", (chunk) => { warnings += chunk; });
  const connection = connectRunOutput({ stdout, stderr, writeLog: (text) => {
    if (failLog) throw new Error("Disk full");
    log += text;
  } });
  return { stdout, stderr, ...connection,
    get terminal() { return terminal; }, get warnings() { return warnings; }, get log() { return log; } };
}

/** Reported output is logged once alongside full incidental engine diagnostics. */
for (const isTTY of [true, false]) {
  test(`events and engine output reach independent sinks with TTY=${isTTY}`, () => {
    const out = outputs(isTTY);
    out.report({ type: "terminal", text: "Starting #12" });
    out.report({ type: "log-only", text: "Full check output" });
    out.stdout.write("\x1b[1m[implementer#12]\x1b[22m Started\n");
    out.stderr.write("\x1b[31mEngine warning\x1b[0m\n");
    out.report({ type: "terminal", stream: "stderr", text: "Issue failed" });
    assert.equal(out.log, "Starting #12\nFull check output\n[implementer#12] Started\nEngine warning\nIssue failed\n");
    assert.equal(out.terminal, isTTY ? "Starting #12\n\x1b[1m[implementer#12]\x1b[22m Started\n" : "Starting #12\n[implementer#12] Started\n");
    assert.equal(out.warnings, isTTY ? "\x1b[31mEngine warning\x1b[0m\nIssue failed\n" : "Engine warning\nIssue failed\n");
    out.restore();
    out.stdout.write("After capture\n");
    assert.ok(!out.log.includes("After capture"));
  });
}

/** Strip split colour and hyperlink sequences while retaining split UTF-8 text. */
test("engine writes may split ANSI sequences and UTF-8 bytes", async () => {
  const out = outputs(false);
  out.stdout.write("\x1b[");
  out.stderr.write("\x1b[3");
  out.stdout.write("1mBold\x1b[22");
  out.stdout.write("m ");
  out.stderr.write("1mWarning\x1b[0m\n");
  out.stdout.write("\x1b]8;;https://example.test");
  out.stdout.write("\x1b");
  out.stdout.write("\\Link\x1b]8;;\x07 ");
  const polish = Buffer.from("żółć\n");
  out.stdout.write(polish.subarray(0, 1));
  await new Promise<void>((resolve, reject) => {
    out.stdout.write(polish.subarray(1), (error) => error ? reject(error) : resolve());
  });
  assert.equal(out.terminal, "Bold Link żółć\n");
  assert.equal(out.warnings, "Warning\n");
  assert.equal(out.log, "Bold Warning\nLink żółć\n");
  out.restore();
});

/** Failure to write the run log must leave terminal output working. */
test("an unavailable run log does not stop output", () => {
  const out = outputs(false, true);
  out.report({ type: "terminal", text: "Starting #12" });
  out.stdout.write("Engine started\n");
  assert.equal(out.terminal, "Starting #12\nEngine started\n");
  out.restore();
});

/** Finish in two terminal lines and retain the per-step table in the run log. */
test("token table is log-only and the run ends with tokens then done", async () => {
  const { RunReport } = await import("./runReport.mts");
  const report = new RunReport(0);
  report.recordRoleUsage("#12", "implementer", { kind: "agy", model: "test-model", label: "agy" }, [
    { usage: { inputTokens: 1260000, outputTokens: 143000, cacheReadInputTokens: 31900000, cacheCreationInputTokens: 0 } },
    { usage: { inputTokens: 1000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  ]);
  const out = outputs(false);
  out.report({ type: "run-started", total: 1 });
  out.report({ type: "group-progress", merged: [12] });
  out.report({ type: "token-summary", ...report.totals(), table: report.render() });
  out.report({ type: "run-done", prs: 1 });
  assert.equal(out.terminal, "Tokens: 1.26M in · 143k out · 31.9M cache-read\n✓ Done · 1 PRs · 1/1 issues\n");
  assert.ok(out.log.includes(report.render()));
  assert.ok(out.log.includes("1261000"));
  assert.equal(out.warnings, "");
  out.restore();
});

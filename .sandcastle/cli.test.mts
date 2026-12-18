// The CLI needs an installed engine and project config. The export pack tests only lib/.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireRunLock } from "./lib/runLock.mts";

const main = new URL("./main.mts", import.meta.url);

function runMain(cwd: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), main.pathname, ...args], {
    cwd, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, PATH: `${join(cwd, "bin")}:${process.env.PATH}`, SANDCASTLE_SOUND: "0", ...env },
  });
}

test("land CLI rejects both filters before taking a lock or starting up", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-land-invalid-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const result = runMain(cwd, ["land", "--skip", "1", "--only", "2"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--skip.*--only cannot be combined/);
  assert.equal(result.stdout, "");
  assert.equal(existsSync(join(cwd, ".sandcastle")), false);
});

for (const flag of ["--skip", "--only"]) test(`land CLI forwards ${flag} to the startup queue`, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-land-filter-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".sandcastle");
  mkdirSync(dir);
  for (const name of ["project-notes.md", "implement-prompt.md", "review-prompt.md", "merge-prompt.md", "merge-branch-prompt.md", "pr-prompt.md"]) writeFileSync(join(dir, name), "");
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!${process.execPath}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nconsole.log("[]");\n`, { mode: 0o755 });
  const result = runMain(cwd, ["land", flag, "1,3"], { SANDCASTLE_DRY_RUN: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Eligible queue: \(empty\)/);
  assert.match(result.stdout, /SANDCASTLE_DRY_RUN=1/);
});

for (const args of [[], ["land"]]) test(`${args[0] ?? "group"} startup rejects a live holder before reading prompts or planning`, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-startup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".sandcastle");
  const release = acquireRunLock(dir);
  t.after(release);
  const result = runMain(cwd, args);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, new RegExp(`held by PID ${process.pid}\\b`));
  assert.equal(result.stdout, "");
  assert.deepEqual(readdirSync(dir).sort(), ["cache", "run.lock"]);
});

test("prune runs to completion while another process holds the run lock", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-prune-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".sandcastle");
  const release = acquireRunLock(dir);
  t.after(release);
  for (const name of ["project-notes.md", "implement-prompt.md", "review-prompt.md", "merge-prompt.md", "merge-branch-prompt.md", "pr-prompt.md"]) {
    writeFileSync(join(dir, name), "");
  }
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  // Fake only the external CLI boundary; the real prune path runs unchanged.
  writeFileSync(join(bin, "git"), `#!${process.execPath}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nconsole.log("[]");\n`, { mode: 0o755 });
  const result = runMain(cwd, ["prune"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing to prune/);
  assert.equal(readFileSync(join(dir, "run.lock"), "utf8"), String(process.pid));
});

test("land CLI finishes an empty queue with prune in the log and exactly two ending lines", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-land-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".sandcastle");
  mkdirSync(dir);
  for (const name of ["project-notes.md", "implement-prompt.md", "review-prompt.md", "merge-prompt.md", "merge-branch-prompt.md", "pr-prompt.md"]) writeFileSync(join(dir, name), "");
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!${process.execPath}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nif (process.argv.includes("issue")) process.exit(99);\nconsole.log("[]");\n`, { mode: 0o755 });
  const result = runMain(cwd, ["land"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "Eligible queue: (empty)",
    "Conflict matrix (clean / conflict):",
    "PR\tmain",
    "Planned order: (empty)",
    "Tokens: 0 in · 0 out · 0 cache-read",
    "✓ Done · 0 landed · 0 skipped",
    "",
  ].join("\n"));
  const logs = join(dir, "logs");
  assert.match(readFileSync(join(logs, readdirSync(logs)[0]), "utf8"), /Nothing to prune/);
  assert.equal(existsSync(join(dir, "run.lock")), false);
});

test("landing prunes branch names containing shell syntax as literal git arguments", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "run-land-literal-branch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".sandcastle");
  const branch = "sandcastle/batch-$(id>injected)";
  const tree = join(dir, "worktrees", branch.replaceAll("/", "-"));
  mkdirSync(tree, { recursive: true });
  for (const name of ["project-notes.md", "implement-prompt.md", "review-prompt.md", "merge-prompt.md", "merge-branch-prompt.md", "pr-prompt.md"]) {
    writeFileSync(join(dir, name), "");
  }
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(cwd, "git-calls"))}, JSON.stringify(args) + "\\n");
if (args.includes("sandcastle/batch-*")) console.log(${JSON.stringify(branch)});
`, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!${process.execPath}
console.log(JSON.stringify(process.argv.includes("--state") ? [${JSON.stringify(branch)}] : []));
`, { mode: 0o755 });
  const result = runMain(cwd, ["land"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(cwd, "injected")), false);
  assert.equal(existsSync(join(tree, "injected")), false);
  const calls = readFileSync(join(cwd, "git-calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls.some((args) => JSON.stringify(args) === JSON.stringify(["branch", "-D", branch])));
  assert.ok(calls.some((args) => JSON.stringify(args) === JSON.stringify(["worktree", "remove", tree.replace(`${cwd}/`, "")])));
});

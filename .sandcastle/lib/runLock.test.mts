// Exercise the shared run-lock seam with real files and processes (#1590).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireRunLock } from "./runLock.mts";

const lockModule = new URL("./runLock.mts", import.meta.url).href;

function runProcess(dir: string, ending: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { acquireRunLock } from ${JSON.stringify(lockModule)};
    acquireRunLock(${JSON.stringify(dir)});
    ${ending}
  `], { encoding: "utf8", timeout: 10_000 });
}

test("a live holder rejects another run and names its PID", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = acquireRunLock(dir);
  t.after(release);
  assert.throws(() => acquireRunLock(dir), new RegExp(`PID ${process.pid}\\b`));
});

test("a dead holder is taken over and records the new PID", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 10_000 });
  assert.equal(dead.status, 0);
  writeFileSync(join(dir, "run.lock"), String(dead.pid));
  const release = acquireRunLock(dir);
  t.after(release);
  assert.equal(readFileSync(join(dir, "run.lock"), "utf8"), String(process.pid));
});

for (const [name, ending, status] of [
  ["normal exit", "", 0],
  ["fatal stop", "process.exit(2)", 2],
  ["uncaught error", 'throw new Error("crashed")', 1],
  ["rejected promise", 'await Promise.reject(new Error("crashed"))', 1],
] as const) {
  test(`${name} releases the lock for the next run`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "run-lock-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = runProcess(dir, ending);
    assert.equal(result.status, status, result.stderr);
    assert.equal(existsSync(join(dir, "run.lock")), false);
    const next = runProcess(dir, "");
    assert.equal(next.status, 0, next.stderr);
  });
}

test("explicit release is idempotent and allows another run", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = acquireRunLock(dir);
  release();
  const nextRelease = acquireRunLock(dir);
  t.after(nextRelease);
  release();
  assert.throws(() => acquireRunLock(dir), /held by PID/);
});

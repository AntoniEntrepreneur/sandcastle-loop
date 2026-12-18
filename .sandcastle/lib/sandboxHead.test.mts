// Unit tests for waiting until a sandbox sees the host's branch commit.

import { test } from "node:test";
import assert from "node:assert/strict";

import { waitForSandboxHead, type SandboxHeadPorts } from "./sandboxHead.mts";

/** Ports whose sandbox answers `heads` in turn, on a fake clock advanced by each sleep. */
function fakePorts(heads: (string | undefined)[]): SandboxHeadPorts & { reads: number; slept: number[] } {
  let clock = 0;
  const ports = {
    reads: 0,
    slept: [] as number[],
    readSandboxHead: async () => heads[Math.min(ports.reads++, heads.length - 1)],
    sleep: async (ms: number) => {
      ports.slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  };
  return ports;
}

test("a sandbox already on the host's commit starts at once", async () => {
  const ports = fakePorts(["abc"]);
  assert.equal(await waitForSandboxHead("abc", ports), true);
  assert.deepEqual(ports.slept, []);
});

/** The 2026-12-02 run: HEAD resolved to nothing for a moment after the host's COMPLETE commit. */
test("a sandbox that cannot resolve HEAD yet is asked again until it sees the commit", async () => {
  const ports = fakePorts([undefined, undefined, "abc"]);
  assert.equal(await waitForSandboxHead("abc", ports, 10_000, 250), true);
  assert.equal(ports.reads, 3);
  assert.deepEqual(ports.slept, [250, 250]);
});

/** A stale ref is as wrong as a missing one: the run would start on the old commit. */
test("a sandbox still on the commit before the host's marker is waited for too", async () => {
  const ports = fakePorts(["old", "abc"]);
  assert.equal(await waitForSandboxHead("abc", ports), true);
});

/** The run then starts anyway, so the wait never blocks longer than the timeout. */
test("a sandbox that never catches up gives up after the timeout", async () => {
  const ports = fakePorts([undefined]);
  assert.equal(await waitForSandboxHead("abc", ports, 1_000, 250), false);
  assert.equal(ports.slept.reduce((a, b) => a + b, 0), 1_000);
});

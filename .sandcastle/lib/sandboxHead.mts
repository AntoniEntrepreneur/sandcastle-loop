// Waiting for a sandbox to see the branch commit the host just made.
//
// The host commits markers (COMPLETE, WIP saves) on an issue branch between
// agent runs. Docker Desktop's macOS file sharing can lag that ref update for a
// moment, and a run started inside the gap finds the branch missing: the SDK's
// setup `git rev-parse --abbrev-ref HEAD` fails with "ambiguous argument
// 'HEAD'". Two issues meeting it back to back read as a shared failure and
// stopped a whole run (2026-12-02), so each run waits here first.

/** How long to wait for the sandbox to catch up before starting the run anyway. */
export const SANDBOX_HEAD_TIMEOUT_MS = 10_000;
/** How often to ask the sandbox again while it lags. */
export const SANDBOX_HEAD_INTERVAL_MS = 250;

/** The command that prints the sandbox's HEAD commit; safe.directory is only set by a run's own setup. */
export const SANDBOX_HEAD_COMMAND = "git -c safe.directory='*' rev-parse --verify --quiet HEAD";

/** What waitForSandboxHead needs from the sandbox, the clock and the timer. */
export interface SandboxHeadPorts {
  /** The sandbox's HEAD commit, or undefined while it resolves to none. */
  readSandboxHead(): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/**
 * Poll until the sandbox's HEAD is `hostHead`. Resolves true once it is, false
 * when `timeoutMs` passes first; the caller starts the run either way, so a
 * lag longer than the timeout still meets the SDK's own retry.
 */
export async function waitForSandboxHead(
  hostHead: string,
  ports: SandboxHeadPorts,
  timeoutMs = SANDBOX_HEAD_TIMEOUT_MS,
  intervalMs = SANDBOX_HEAD_INTERVAL_MS,
): Promise<boolean> {
  const deadline = ports.now() + timeoutMs;
  for (;;) {
    if ((await ports.readSandboxHead()) === hostHead) return true;
    if (ports.now() >= deadline) return false;
    await ports.sleep(intervalMs);
  }
}

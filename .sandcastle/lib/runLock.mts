// Own the process-lifetime lock shared by Sandcastle run modes.

import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ESRCH")) return false;
    if (hasErrorCode(error, "EPERM")) return true;
    throw error;
  }
}

/** Hold the directory's run lock until process exit or the returned release call. */
export function acquireRunLock(dir: string): () => void {
  const path = join(dir, "run.lock");
  const cache = join(dir, "cache");
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, "run-lock-"));
  const candidate = join(staging, "pid");
  try {
    writeFileSync(candidate, String(process.pid));
    for (;;) {
      try {
        // Publish the PID atomically: a contender must never see an empty claim.
        linkSync(candidate, path);
        break;
      } catch (error) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
      }
      try {
        const owner = statSync(path);
        const pid = Number(readFileSync(path, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          throw new Error(`Sandcastle run lock ${path} has an invalid PID; inspect it before removing it.`);
        }
        if (pidIsAlive(pid)) throw new Error(`Sandcastle run lock held by PID ${pid}.`);
        const latest = statSync(path);
        if (owner.dev === latest.dev && owner.ino === latest.ino) rmSync(path);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const claim = statSync(path);
  let released = false;
  const onInterrupt = () => process.exit(130);
  const onTerminate = () => process.exit(143);
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    try {
      const owner = statSync(path);
      if (claim.dev === owner.dev && claim.ino === owner.ino) rmSync(path);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    }
  };
  // Fatal stops use process.exit; uncaught errors also pass through this hook.
  process.once("exit", release);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  return release;
}

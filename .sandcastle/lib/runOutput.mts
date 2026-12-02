// Connect reported events and incidental process output to independent sinks.

import { StringDecoder } from "node:string_decoder";
import type { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createRunReporter, type ReportRunEvent } from "./runReporter.mts";

/** Write one chunk the way `Writable.write` does, with its options left opaque. */
type StreamWrite = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

/** Decode UTF-8 and hold control sequences that span writes until they can be stripped. */
function plainOutput(): (chunk: Uint8Array) => string {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return (chunk) => {
    const text = pending + decoder.write(Buffer.from(chunk));
    const incomplete = text.match(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*(?:\x1b)?)?$/);
    pending = incomplete?.[0] ?? "";
    return stripVTControlCharacters(text.slice(0, text.length - pending.length));
  };
}

/** Capture incidental writes and report events without copying terminal output into the log twice. */
export function connectRunOutput(options: {
  stdout: Writable & { isTTY?: boolean };
  stderr: Writable;
  writeLog(text: string): void;
}): { report: ReportRunEvent; restore(): void } {
  const isTTY = Boolean(options.stdout.isTTY);
  const render = createRunReporter({ isTTY });

  /** Keep a broken run-log sink from interrupting orchestration. */
  function log(text: string): void {
    try {
      options.writeLog(text);
    } catch {
      // Logging must not stop agents or hide their terminal output.
    }
  }

  /** Log every write to one stream, keeping a way to write to it and to unpatch it. */
  function capture(stream: Writable): { write: StreamWrite; restore(): void } {
    const original = stream.write;
    const write = original.bind(stream) as StreamWrite;
    const plain = plainOutput();
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const encoding = typeof rest[0] === "string" ? rest[0] as BufferEncoding : "utf8";
      const text = plain(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
      log(text);
      // Piped output gets the plain text, so only a terminal ever sees the engine's colour.
      if (isTTY) return write(chunk, ...rest);
      const callback = rest.find((argument) => typeof argument === "function");
      return write(text, callback);
    }) as typeof stream.write;
    return { write, restore: () => { stream.write = original; } };
  }

  const stdout = capture(options.stdout);
  const stderr = capture(options.stderr);
  return {
    report: (event) => {
      const rendered = render(event);
      log(rendered.log);
      // The reporter writes past the capture above, which already has the plain text.
      if (rendered.terminal) (rendered.stream === "stderr" ? stderr : stdout).write(rendered.terminal);
    },
    restore: () => {
      stdout.restore();
      stderr.restore();
    },
  };
}

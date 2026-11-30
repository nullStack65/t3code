// @effect-diagnostics nodeBuiltinImport:off -- the Linear reader is an external process boundary.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";

/** A read that does not return is a failed read, and a failed read blocks the start. */
const READ_TIMEOUT_MS = 20_000;
/** An issue's reservation fields are a few hundred bytes; more than this is not that read. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Run the configured reader and parse its stdout as JSON. The command is one argv line split on
 * whitespace, never a shell, and the issue identifier is its only argument. A timeout, a non-zero
 * exit, or output that is not JSON fails the effect, which the gate treats as unverified.
 */
export const readReservationIssue = (
  command: string,
  issue: string,
): Effect.Effect<unknown, string> =>
  Effect.callback<unknown, string>((resume) => {
    const argv = command.trim().split(/\s+/);
    const [file, ...args] = argv;
    if (file === undefined) {
      resume(Effect.fail("no reservation reader configured"));
      return;
    }
    const child = NodeChildProcess.execFile(
      file,
      [...args, issue],
      { timeout: READ_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, shell: false },
      (error, stdout) => {
        if (error !== null) {
          resume(Effect.fail(String(error)));
          return;
        }
        try {
          resume(Effect.succeed(JSON.parse(stdout)));
        } catch (parseError) {
          resume(Effect.fail(String(parseError)));
        }
      },
    );
    return Effect.sync(() => child.kill());
  });

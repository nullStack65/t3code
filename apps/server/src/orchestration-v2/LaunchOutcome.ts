import {
  CommandId,
  MessageId,
  OrchestrationV2RunStatus,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";

/**
 * What an accepted launch produced, read back after it ran. A launch is accepted when its
 * `thread.create` receipt was accepted; the run is the one that receipt's thread carries.
 * `terminal` follows the same statuses the rest of the server treats as a finished run.
 */
export const LaunchOutcome = Schema.Struct({
  /** The launch's `thread.create` was accepted. False when no such receipt exists. */
  accepted: Schema.Boolean,
  /** The thread the accepted launch created. Null when the launch was not accepted. */
  threadId: Schema.NullOr(ThreadId),
  /** The launch's run. Null when the launch was not accepted, or it produced no run. */
  runId: Schema.NullOr(RunId),
  /** That run's status. Null when there is no run. */
  status: Schema.NullOr(OrchestrationV2RunStatus),
  /** Whether that run reached a terminal status. Null when there is no run. */
  terminal: Schema.NullOr(Schema.Boolean),
});
export type LaunchOutcome = typeof LaunchOutcome.Type;

/** A finished run: the same set `ThreadManagementService.isTerminalRunStatus` uses. */
const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/** Nothing was accepted and nothing is known. The answer for a launch that never started. */
export const unknownLaunchOutcome: LaunchOutcome = {
  accepted: false,
  threadId: null,
  runId: null,
  status: null,
  terminal: null,
};

/**
 * The outcome of one accepted launch, from its stored receipt and the thread's runs. The launch's
 * own run is the one whose message is the launch command, since the two share an id. Never starts
 * anything.
 */
export const resolveLaunchOutcome = (input: {
  readonly receipt: Option.Option<{
    readonly status: string;
    readonly commandType: string;
    readonly threadId: ThreadId;
  }>;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>;
  readonly commandId: CommandId;
}): LaunchOutcome => {
  if (Option.isNone(input.receipt)) return unknownLaunchOutcome;
  const receipt = input.receipt.value;
  if (receipt.status !== "accepted" || receipt.commandType !== "thread.create") {
    return unknownLaunchOutcome;
  }
  // A launch's first message is made from its command id, so the two strings are equal
  // even though they carry different brands.
  const run = input.runs.find(
    (candidate) => candidate.userMessageId === MessageId.make(input.commandId),
  );
  if (run === undefined) {
    return { ...unknownLaunchOutcome, accepted: true, threadId: receipt.threadId };
  }
  return {
    accepted: true,
    threadId: receipt.threadId,
    runId: run.id,
    status: run.status,
    terminal: TERMINAL_RUN_STATUSES.has(run.status),
  };
};

/**
 * Reads the outcome of the launch command `commandId` from this environment's own receipts and
 * projection. A receipt read that fails is a failure, not an unknown outcome: an unknown
 * outcome means the launch was not accepted, and a store that cannot be read cannot say that.
 */
export const readLaunchOutcome = Effect.fn("orchestrationV2.readLaunchOutcome")(function* <E>(
  commandId: CommandId,
  receipts: CommandReceiptStore.CommandReceiptStoreV2["Service"],
  runsOf: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>, E>,
) {
  const receipt = yield* receipts.getByCommandId(commandId);
  if (Option.isNone(receipt) || receipt.value.commandType !== "thread.create") {
    return unknownLaunchOutcome;
  }
  const runs = yield* runsOf(receipt.value.threadId);
  return resolveLaunchOutcome({ receipt, runs, commandId });
});

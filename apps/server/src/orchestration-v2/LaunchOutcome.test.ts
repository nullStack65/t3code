import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { readLaunchOutcome, resolveLaunchOutcome, unknownLaunchOutcome } from "./LaunchOutcome.ts";

const commandId = CommandId.make("command:launch:outcome");
const threadId = ThreadId.make("thread:launch:outcome");

const accepted = Option.some({
  status: "accepted",
  commandType: "thread.create",
  threadId,
});

it.effect("a launch with no receipt was not accepted and nothing is known", () =>
  Effect.sync(() => {
    expect(resolveLaunchOutcome({ receipt: Option.none(), runs: [], commandId })).toEqual(
      unknownLaunchOutcome,
    );
  }),
);

it.effect("a receipt that is not an accepted thread.create is not a launch", () =>
  Effect.sync(() => {
    const rejected = Option.some({ status: "rejected", commandType: "thread.create", threadId });
    const bound = Option.some({ status: "accepted", commandType: "intent.bind:x", threadId });
    expect(resolveLaunchOutcome({ receipt: rejected, runs: [], commandId })).toEqual(
      unknownLaunchOutcome,
    );
    expect(resolveLaunchOutcome({ receipt: bound, runs: [], commandId })).toEqual(
      unknownLaunchOutcome,
    );
  }),
);

it.effect("an accepted launch that produced no run reports the thread and nothing else", () =>
  Effect.sync(() => {
    expect(resolveLaunchOutcome({ receipt: accepted, runs: [], commandId })).toEqual({
      accepted: true,
      threadId,
      runId: null,
      status: null,
      terminal: null,
    });
  }),
);

it.effect("the launch's run is the one its own message started, and its status decides", () =>
  Effect.sync(() => {
    const runs = [
      {
        id: RunId.make("run:continued"),
        userMessageId: MessageId.make("other"),
        status: "running",
      },
      {
        id: RunId.make("run:launch"),
        userMessageId: MessageId.make(commandId),
        status: "completed",
      },
    ] as const;
    expect(resolveLaunchOutcome({ receipt: accepted, runs, commandId })).toEqual({
      accepted: true,
      threadId,
      runId: RunId.make("run:launch"),
      status: "completed",
      terminal: true,
    });
    const running = [{ ...runs[1], status: "running" }] as const;
    expect(resolveLaunchOutcome({ receipt: accepted, runs: running, commandId }).terminal).toBe(
      false,
    );
  }),
);

it.effect("a store that cannot be read fails rather than reporting the launch unknown", () =>
  Effect.gen(function* () {
    const receipts = {
      getByCommandId: () =>
        Effect.fail(new CommandReceiptStore.CommandReceiptStoreReadError({ commandId })),
    } as unknown as CommandReceiptStore.CommandReceiptStoreV2["Service"];
    const result = yield* Effect.exit(
      readLaunchOutcome(commandId, receipts, () => Effect.die("unread")),
    );
    expect(result._tag).toBe("Failure");
  }),
);

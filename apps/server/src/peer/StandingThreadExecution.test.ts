import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CLOSURA_ASUS_ENVIRONMENT_ID,
  CLOSURA_R720_ENVIRONMENT_ID,
  CommandId,
  EventId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import { makeSweep } from "./StandingThreadExecution.ts";

const source = ThreadId.make("standing:cos");
const r720 = ThreadId.make("standing:cos:r720");
const asus = ThreadId.make("standing:cos:asus");
const projectId = ProjectId.make("project:standing");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const fixtureTime = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
const initialRun = {
  id: RunId.make("source-run"),
  activeAttemptId: RunAttemptId.make("source-attempt"),
  userMessageId: MessageId.make("source-message"),
  threadId: source,
  ordinal: 1,
  queuePosition: 1,
  modelSelection,
  providerInstanceId: modelSelection.instanceId,
  status: "queued",
  requestedAt: fixtureTime,
} as OrchestrationV2Run;

it.effect.each([
  { r720Up: true, asusUp: true, expected: CLOSURA_R720_ENVIRONMENT_ID },
  { r720Up: false, asusUp: true, expected: CLOSURA_ASUS_ENVIRONMENT_ID },
  { r720Up: false, asusUp: false, expected: undefined },
])("uses R720 then ASUS or keeps the same queued run ($r720Up, $asusUp)", (input) => {
  let run = initialRun;
  let r720Up = input.r720Up;
  let asusUp = input.asusUp;
  const calls: Array<{ host: EnvironmentId; key: unknown }> = [];
  const intents = new Map<CommandId, string>();
  const lostReply = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "disconnected",
  });
  const shell = {
    id: source,
    title: "CoS",
    lineage: { parentThreadId: null },
    archivedAt: null,
    deletedAt: null,
    worktreePath: null,
    projectId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  } as OrchestrationV2ThreadShell;

  return Effect.gen(function* () {
    const sweep = yield* makeSweep;
    yield* sweep();
    assert.equal(run.id, initialRun.id);
    assert.equal(run.status, "queued");
    assert.deepEqual(
      calls.map(({ host }) => host),
      input.expected ? [input.expected] : [],
    );
    if (input.expected === undefined) {
      assert.isUndefined(run.standingExecutor);
      assert.isTrue(run.queueHeld);
      assert.equal(run.standingExecutionHold, "executor-unavailable");
      asusUp = true;
      yield* sweep();
      assert.equal(calls[0]?.host, CLOSURA_ASUS_ENVIRONMENT_ID);
      assert.equal(run.id, initialRun.id);
      assert.isFalse(run.queueHeld);
      return;
    }
    assert.equal(run.standingExecutor?.environmentId, input.expected);
    assert.isUndefined(run.standingExecutor?.runId);
    r720Up = true;
    asusUp = true;
    yield* sweep();
    assert.deepEqual(
      calls.map(({ host }) => host),
      [input.expected, input.expected],
    );
    assert.equal(calls[0]?.key, calls[1]?.key);
    yield* sweep();
    assert.equal(run.status, "completed");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        ThreadCommandExecutor.layer,
        ServerSettings.layerTest({ standingThreadExecutors: { [source]: { r720, asus } } }),
        Layer.mock(IdAllocator.IdAllocatorV2)({
          allocate: { event: () => Effect.succeed(EventId.make("event:standing-test")) } as never,
          derive: {} as never,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent: ({ events }) =>
            Effect.sync(() => {
              const event = events[0];
              if (event?.type === "run.updated") run = event.payload;
              return { committed: true, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(shell),
          getThreadRecords: (() => Effect.succeed({ runs: [run], runtimeRequests: [] })) as never,
          getMessagesById: (() =>
            Effect.succeed(
              new Map([[run.userMessageId, { text: "Wake", attachments: [] }]]),
            )) as never,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          bindIntent: ({ commandId, value }) =>
            Effect.sync(() => {
              if (!intents.has(commandId)) intents.set(commandId, value);
              return intents.get(commandId)!;
            }),
          intentOf: (commandId) =>
            Effect.sync(() => Option.fromUndefinedOr(intents.get(commandId))),
        }),
        Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(true),
          session: () => Effect.succeedSome("test-link"),
        }),
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          admit: (_, proposal) =>
            Effect.succeed({
              environmentId: proposal.candidateEnvironmentIds[0]!,
              projectId,
              reason: "capacity",
              resumed: false,
            }),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: ({ environmentId, tool, arguments: args }) => {
            const up = environmentId === CLOSURA_R720_ENVIRONMENT_ID ? r720Up : asusUp;
            if (!up) return Effect.fail(lostReply);
            const runId = RunId.make("remote-run");
            if (tool === "t3_thread_read") {
              return Effect.succeed({
                thread: {
                  ...shell,
                  threadId: args.threadId,
                  archived: false,
                  snoozed: false,
                  parentThreadId: null,
                  model: modelSelection.model,
                  providerInstanceId: modelSelection.instanceId,
                },
              } as never);
            }
            if (tool === "t3_thread_send") {
              calls.push({ host: environmentId, key: args.clientRequestId });
              return calls.length === 1
                ? Effect.fail(lostReply)
                : Effect.succeed({ threadId: args.threadId, runId } as never);
            }
            return Effect.succeed({ threadId: args.threadId, runId, status: "completed" } as never);
          },
        }),
      ),
    ),
  );
});

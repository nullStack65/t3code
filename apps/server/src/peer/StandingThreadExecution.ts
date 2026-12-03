import {
  CLOSURA_ASUS_ENVIRONMENT_ID,
  CLOSURA_LAPTOP_ENVIRONMENT_ID,
  CLOSURA_R720_ENVIRONMENT_ID,
  CommandId,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
  ThreadId,
  type OrchestrationV2Run,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  executionEnvironmentId,
  logStandingExecution,
  requiresRemoteStandingExecution,
} from "../orchestration-v2/standingExecution.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

type Route = Settings["standingThreadExecutors"][ThreadId];

const encodeBinding = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);

const order = [
  ["r720", CLOSURA_R720_ENVIRONMENT_ID],
  ["asus", CLOSURA_ASUS_ENVIRONMENT_ID],
] as const;

export const makeSweep = Effect.gen(function* () {
  const here = CLOSURA_LAPTOP_ENVIRONMENT_ID;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const placement = yield* RemoteDelegation.RemoteDelegation;
  const digest = yield* Digest.Digest;

  const updateQueuedRun = Effect.fn("StandingThreadExecution.updateQueuedRun")(function* (
    run: OrchestrationV2Run,
    patch: Partial<OrchestrationV2Run>,
  ) {
    if (run.activeAttemptId === null) return false;
    const { committed } = yield* events.writeIfRunCurrent({
      threadId: run.threadId,
      runId: run.id,
      activeAttemptId: run.activeAttemptId,
      expectedStatus: "queued",
      events: [
        {
          id: yield* ids.allocate.event({ threadId: run.threadId }),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...run, ...patch },
        },
      ],
    });
    return committed;
  });

  const processQueue = Effect.fn("StandingThreadExecution.processQueue")(function* (
    threadId: ThreadId,
    route: Route,
  ) {
    const shell = yield* projection.getThreadShell(threadId);
    if (
      shell === null ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      shell.replacedByThreadId != null ||
      !requiresRemoteStandingExecution(here, shell)
    ) {
      return;
    }
    const { runs, runtimeRequests } = yield* projection.getThreadRecords(threadId, [
      "runs",
      "runtimeRequests",
    ]);
    const queue = queuedRunsInDeliveryOrder({ runs, messages: [] });
    const boundRun = queue.find((run) => run.standingExecutor !== undefined);
    const now = yield* DateTime.now;
    const run =
      boundRun ??
      queue.find(
        (run) =>
          (run.queueHeld !== true || run.standingExecutionHold === "executor-unavailable") &&
          run.localExecution !== true &&
          run.delivery?.class !== "digest" &&
          (run.delivery?.expiresAt === undefined ||
            DateTime.isGreaterThan(run.delivery.expiresAt, now)),
      );
    if (run === undefined || run.activeAttemptId === null) return;
    const message = (yield* projection.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (message === undefined) return;
    if (boundRun === undefined) {
      if (
        (shell.snoozedUntil != null && DateTime.isGreaterThan(shell.snoozedUntil, now)) ||
        runs.some(ThreadManagement.isActiveRun) ||
        runtimeRequests.some((request) => request.status === "pending")
      ) {
        return;
      }
      // These turns refer to state on the owner. Keep them there until a peer can restore it.
      if (
        shell.worktreePath !== null ||
        message.attachments.length > 0 ||
        message.context !== undefined ||
        message.notification !== undefined ||
        message.delegatedCompletion !== undefined ||
        run.manualContinuationOfRunId !== undefined ||
        run.restartContinuationOfRunId !== undefined ||
        run.usageLimitContinuationOfRunId !== undefined ||
        run.providerFailoverOfRunId !== undefined
      ) {
        if (
          yield* updateQueuedRun(run, {
            queueHeld: true,
            standingExecutionHold: "unsupported-payload",
          })
        ) {
          yield* logStandingExecution("held", here, shell, run);
        }
        return;
      }
    }

    const limits = { runtimeMode: shell.runtimeMode, interactionMode: shell.interactionMode };
    const modelSelection = message.followsThreadSelection
      ? shell.modelSelection
      : run.modelSelection;
    const key = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(`${here}\0${threadId}\0${run.id}`),
    );
    const commandId = CommandId.make(`standing-placement:${key}`);
    const incarnationId = CommandId.make(`standing-placement-link:${key}`);
    let target = run.standingExecutor;
    if (target === undefined) {
      const recordCandidate = (environmentId: (typeof order)[number][1], outcome: string) =>
        logStandingExecution("candidate", here, shell, run, { environmentId, outcome });
      // Validate the admitted counterpart before binding. Nothing sent during preflight can start work.
      for (const [host, environmentId] of order) {
        const remoteThreadId = route[host];
        if (remoteThreadId === undefined) {
          yield* recordCandidate(environmentId, "missing-counterpart");
          continue;
        }
        const remote = yield* peers
          .call({
            environmentId,
            tool: "t3_thread_read",
            arguments: { threadId: remoteThreadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
            limits,
            success: OrchestratorMcpThreadReadResult,
          })
          .pipe(Effect.option);
        if (Option.isNone(remote)) {
          yield* recordCandidate(environmentId, "preflight-failed");
          continue;
        }
        if (
          remote.value.thread.threadId !== remoteThreadId ||
          remote.value.thread.archived ||
          remote.value.thread.parentThreadId !== null ||
          remote.value.thread.snoozed ||
          remote.value.thread.model !== modelSelection.model ||
          remote.value.thread.providerInstanceId !== modelSelection.instanceId ||
          remote.value.thread.runtimeMode !== limits.runtimeMode ||
          remote.value.thread.interactionMode !== limits.interactionMode
        ) {
          yield* recordCandidate(environmentId, "counterpart-ineligible");
          continue;
        }
        const admitted = yield* placement
          .admit(
            { sessionId: `standing-execution:${here}`, stillAuthorized: links.enabled },
            {
              commandId,
              threadId,
              projectId: shell.projectId,
              modelSelection,
              ...limits,
              candidateEnvironmentIds: [environmentId],
              here: Effect.succeed({ resources: null, modelAvailable: false }),
            },
          )
          .pipe(Effect.result);
        if (Result.isFailure(admitted)) {
          yield* recordCandidate(environmentId, `placement-${admitted.failure.reason}`);
          continue;
        }
        // A crash between admission and the queued-run update can replay another peer's binding.
        if (
          admitted.success.environmentId !== environmentId ||
          admitted.success.projectId !== remote.value.thread.projectId
        ) {
          yield* recordCandidate(environmentId, "placement-mismatch");
          continue;
        }
        target = { environmentId, threadId: remoteThreadId };
        const incarnation = yield* links.session(environmentId);
        if (Option.isNone(incarnation)) {
          yield* recordCandidate(environmentId, "link-unavailable");
          return;
        }
        const binding = yield* encodeBinding([
          target.environmentId,
          target.threadId,
          incarnation.value,
        ]);
        const held = yield* threads.bindIntent({
          commandId: incarnationId,
          threadId,
          value: binding,
        });
        if (held !== binding) {
          yield* recordCandidate(environmentId, "link-binding-mismatch");
          return;
        }
        if (
          !(yield* updateQueuedRun(run, {
            standingExecutor: target,
            queueHeld: false,
            standingExecutionHold: undefined,
          }))
        )
          return;
        yield* recordCandidate(environmentId, "bound");
        break;
      }
    }
    if (target === undefined) {
      if (
        run.standingExecutionHold !== "executor-unavailable" &&
        (yield* updateQueuedRun(run, {
          queueHeld: true,
          standingExecutionHold: "executor-unavailable",
        }))
      ) {
        yield* logStandingExecution("held", here, shell, run);
      }
      return;
    }
    const incarnation = yield* links.session(target.environmentId);
    if (Option.isNone(incarnation)) return;
    const held = yield* threads.intentOf(incarnationId);
    if (
      Option.isNone(held) ||
      held.value !==
        (yield* encodeBinding([target.environmentId, target.threadId, incarnation.value]))
    ) {
      return;
    }
    const peerCall = {
      environmentId: target.environmentId,
      limits,
      expectedIncarnation: incarnation.value,
    };
    if (target.runId === undefined) {
      const sent = yield* peers.call({
        ...peerCall,
        tool: "t3_thread_send",
        arguments: {
          threadId: target.threadId,
          message: message.text,
          mode: "queue",
          clientRequestId: `standing:${key}`,
          freshContext: run.freshContext === true,
          ...(run.delivery?.expiresAt === undefined
            ? {}
            : { expiresAt: DateTime.formatIso(run.delivery.expiresAt) }),
          ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
        },
        sender: { environmentId: here, threadId, title: shell.title },
        success: OrchestratorMcpThreadSendResult,
      });
      if (sent.threadId === target.threadId) {
        yield* updateQueuedRun(run, {
          standingExecutor: { ...target, runId: sent.runId },
          queueHeld: false,
          standingExecutionHold: undefined,
        });
      }
      return;
    }
    const done = yield* peers.call({
      ...peerCall,
      tool: "t3_thread_wait",
      arguments: { threadId: target.threadId, runId: target.runId, timeoutMs: 50 },
      success: OrchestratorMcpThreadWaitResult,
    });
    if (
      done.threadId === target.threadId &&
      done.runId === target.runId &&
      done.status !== "idle" &&
      ThreadManagement.isTerminalRunStatus(done.status)
    ) {
      yield* updateQueuedRun(run, {
        status: done.status,
        completedAt: yield* DateTime.now,
        queuePosition: null,
        queueHeld: false,
      });
    }
  });

  return Effect.fn("StandingThreadExecution.sweep")(function* () {
    const { standingThreadExecutors } = yield* settings.getSettings;
    yield* Effect.forEach(
      Object.entries(standingThreadExecutors),
      ([id, route]) => {
        const threadId = ThreadId.make(id);
        return locks.withLock(threadId, processQueue(threadId, route)).pipe(Effect.ignore);
      },
      { concurrency: 4, discard: true },
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* executionEnvironmentId) !== CLOSURA_LAPTOP_ENVIRONMENT_ID) return;
    const sweep = yield* makeSweep;
    yield* sweep().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced("10 seconds")),
      Effect.forkScoped,
    );
  }),
);

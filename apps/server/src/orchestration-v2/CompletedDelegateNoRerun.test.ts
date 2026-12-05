import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";
import {
  evaluateAgentOutputGate,
  OUTPUT_GATE_BOUNCE_PROMPT,
  outputGateBounceCommandId,
  outputGateBounceMessageId,
} from "./AgentOutputGate.ts";
import { shouldSuppressCompletedDelegateDispatch } from "./CommandPolicy.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { restartContinuationBlocked } from "./RestartContinuation.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("antigravity");
const instanceId = ProviderInstanceId.make("antigravity");
const leadEnvId = EnvironmentId.make("env:r720");
const leadThreadId = ThreadId.make("thread:lead-clo-1368");
const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");

const makeAntigravityTestAdapter = (
  cwd: string,
  replyTextForThread: (threadId: ThreadId) => string,
) => {
  const startedTurns: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const createdAt = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: "gemini-4-neon",
            capabilities: AcpProviderCapabilitiesV2,
            createdAt,
            updatedAt: createdAt,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: session.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              startedTurns.push({ threadId: turn.threadId, text: turn.message.text });
              const ts = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
              const replyText = replyTextForThread(turn.threadId);
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: ts,
                  completedAt: null,
                },
              });
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  type: "assistant_message",
                  id: TurnItemId.make(`assistant:${turn.attemptId}`),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  startedAt: ts,
                  completedAt: ts,
                  updatedAt: ts,
                  messageId: MessageId.make(`assistant-msg:${turn.attemptId}`),
                  text: replyText,
                  streaming: false,
                },
              });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "completed",
                  startedAt: ts,
                  completedAt: ts,
                },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return { adapter, startedTurns };
};

describe("Completed delegate no-rerun guards (CLO-1368 M0 item 8)", () => {
  it.live(
    "Dec 2 Antigravity replay: Neon and Carbon remote delegates have zero restarts after completion, while new parent/user input still runs",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("dec2-antigravity-delegates");
        const neonThreadId = ThreadId.make("thread:asus-gemini-neon");
        const carbonThreadId = ThreadId.make("thread:asus-gemini-carbon");
        const { adapter, startedTurns } = makeAntigravityTestAdapter(cwd, (id) =>
          id === neonThreadId
            ? `${"Neon detailed audit report. ".repeat(200)}`
            : "Carbon completed verification with no issues.",
        );
        const layerTest = ProviderReplayHarness.layerWithRegistry(
          { name: "dec2-antigravity-delegates" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false, runContinuationWorker: false },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watchRunCompleted = (threadId: ThreadId, expectedOrdinal: number) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.threadId === threadId &&
                  event.payload.ordinal === expectedOrdinal &&
                  event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const launchRemoteDelegate = (
            threadId: ThreadId,
            title: string,
            model: string,
            prompt: string,
          ) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                threadId,
                projectId: ProjectId.make("project:t3code"),
                title,
                modelSelection: { instanceId, model },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: cwd,
                linkOrigin: {
                  sessionId: "peer-session:r720",
                  label: "R720",
                },
                delegatedFrom: {
                  environmentId: leadEnvId,
                  threadId: leadThreadId,
                  title: "Lead",
                },
                createdBy: "agent",
                creationSource: "mcp",
              });
              const completed = yield* watchRunCompleted(threadId, 1);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start:${threadId}`),
                threadId,
                messageId: MessageId.make(`msg:start:${threadId}`),
                text: prompt,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "mcp",
              });
              yield* worker.drain();
              yield* Fiber.join(completed);
              const projection = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(projection.runs.length, 1);
              assert.equal(projection.runs[0]!.status, "completed");
              return projection;
            });

          const neonProjection = yield* launchRemoteDelegate(
            neonThreadId,
            "Gemini Neon delegate",
            "gemini-4-neon",
            "Audit the runtime plan and return the full report.",
          );
          const carbonProjection = yield* launchRemoteDelegate(
            carbonThreadId,
            "Gemini Carbon delegate",
            "gemini-4-carbon",
            "Verify the diff and summarize findings.",
          );
          const neonRun = neonProjection.runs[0]!;
          const carbonRun = carbonProjection.runs[0]!;

          // 1. AgentOutputGate must allow completed remote delegates without bouncing.
          assert.deepEqual(
            evaluateAgentOutputGate({
              thread: neonProjection.thread,
              run: neonRun,
              userMessage: neonProjection.messages.find((m) => m.id === neonRun.userMessageId),
              turnItems: neonProjection.turnItems,
              assistantMessages: neonProjection.messages,
            }),
            { action: "allow", reason: "subagent_thread" },
          );
          assert.deepEqual(
            evaluateAgentOutputGate({
              thread: carbonProjection.thread,
              run: carbonRun,
              userMessage: carbonProjection.messages.find((m) => m.id === carbonRun.userMessageId),
              turnItems: carbonProjection.turnItems,
              assistantMessages: carbonProjection.messages,
            }),
            { action: "allow", reason: "subagent_thread" },
          );

          // 2. Direct server/system automatic restarts (even while turn-end checkpoint capture is pending)
          // must be suppressed by Orchestrator without queuing a second run.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: outputGateBounceCommandId(neonRun.id),
            threadId: neonThreadId,
            messageId: outputGateBounceMessageId(neonRun.id),
            text: OUTPUT_GATE_BOUNCE_PROMPT,
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Output routing reminder",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:system-nudge:${carbonRun.id}`),
            threadId: carbonThreadId,
            messageId: MessageId.make(`message:system-nudge:${carbonRun.id}`),
            text: "Delegation reminder",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "Delegation reminder",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:idle-compact:${neonThreadId}:${neonRun.id}`),
            threadId: neonThreadId,
            messageId: MessageId.make(`idle-compact:${neonThreadId}:${neonRun.id}`),
            text: "/compact",
            attachments: [],
            idleCompaction: "beforeCacheExpires",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();

          const neonAfterAuto = yield* orchestrator.getThreadProjection(neonThreadId);
          const carbonAfterAuto = yield* orchestrator.getThreadProjection(carbonThreadId);
          assert.equal(neonAfterAuto.runs.length, 1, "Neon had zero restarts after completion");
          assert.equal(carbonAfterAuto.runs.length, 1, "Carbon had zero restarts after completion");
          assert.equal(startedTurns.length, 2, "Only the initial delegated turns ran");

          // 3. Genuinely new parent input (t3_thread_send via MCP) still runs cleanly.
          const neonFollowUpDone = yield* watchRunCompleted(neonThreadId, 2);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("parent-followup:neon"),
            threadId: neonThreadId,
            messageId: MessageId.make("msg:parent-followup:neon"),
            text: "Follow up on section 2.2 row 14.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(neonFollowUpDone);
          assert.equal((yield* orchestrator.getThreadProjection(neonThreadId)).runs.length, 2);

          // 4. Genuinely new human user input still runs cleanly.
          const carbonFollowUpDone = yield* watchRunCompleted(carbonThreadId, 2);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user-followup:carbon"),
            threadId: carbonThreadId,
            messageId: MessageId.make("msg:user-followup:carbon"),
            text: "Can you clarify item 2?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(carbonFollowUpDone);
          assert.equal((yield* orchestrator.getThreadProjection(carbonThreadId)).runs.length, 2);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it("blocks idle compaction and restart continuation on completed remote delegates", () => {
    const threadId = ThreadId.make("thread:remote-delegate-guards");
    const runId = RunId.make("run:remote-delegate-1");
    const remoteThread = {
      id: threadId,
      deletedAt: null,
      archivedAt: null,
      settledAt: null,
      settledOverride: null,
      snoozedUntil: null,
      activeProviderThreadId: ProviderThreadId.make("pt:1"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      delegatedFrom: {
        environmentId: leadEnvId,
        threadId: leadThreadId,
        title: "Lead",
      },
    } as unknown as OrchestrationV2AppThread;
    const completedRun = {
      id: runId,
      threadId,
      ordinal: 1,
      status: "completed",
      userMessageId: MessageId.make("msg:1"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: ProviderThreadId.make("pt:1"),
      activeAttemptId: null,
      startedAt: now,
      completedAt: now,
    } as unknown as OrchestrationV2Run;

    assert.isNull(
      idleCompactionWindow(
        {
          thread: remoteThread,
          runs: [completedRun],
          messages: [
            {
              id: MessageId.make("msg:1"),
              text: "Run audit",
            } as never,
          ],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
          contextTransfers: [],
        },
        DateTime.toEpochMillis(now),
      ),
    );

    assert.isTrue(
      restartContinuationBlocked(
        {
          thread: remoteThread,
          runtimeRequests: [],
          providerTurns: [],
          turnItems: [],
        },
        completedRun,
        now,
        true,
      ),
    );
  });

  it("policy distinguishes automatic restarts from genuine user/parent/child-work input", () => {
    const threadId = ThreadId.make("thread:policy-delegate");
    const projection = {
      thread: {
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        delegatedFrom: { environmentId: leadEnvId, threadId: leadThreadId, title: "Lead" },
      } as unknown as OrchestrationV2AppThread,
      runs: [
        {
          id: RunId.make("run:1"),
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        } as unknown as OrchestrationV2Run,
      ],
    };

    // Automatic server output-gate bounce / system nudge / compaction -> suppressed
    assert.isTrue(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: outputGateBounceMessageId(RunId.make("run:1")),
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Bounce" },
      }),
    );
    assert.isTrue(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:delegation-nudge:run:1:1"),
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "system" }, outcome: "updated", summary: "Nudge" },
      }),
    );
    assert.isTrue(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:idle-compact"),
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
      }),
    );

    // Genuine user, parent MCP send, grandchild completion, provider background work, or non-bounce monitor -> allowed
    assert.isFalse(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:user-followup"),
        createdBy: "user",
        creationSource: "web",
      }),
    );
    assert.isFalse(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:parent-followup"),
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    assert.isFalse(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:grandchild-completion"),
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: RunId.make("run:1"),
          generation: 1,
          taskIds: [NodeId.make("node:grandchild")],
        },
      }),
    );
    assert.isFalse(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:provider-monitor-completed"),
        createdBy: "agent",
        creationSource: "provider",
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: 'Monitor "sleep 60" finished',
        },
      }),
    );
    assert.isFalse(
      shouldSuppressCompletedDelegateDispatch(projection, {
        messageId: MessageId.make("message:followup-automatic-wake"),
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        },
      }),
    );
  });
});

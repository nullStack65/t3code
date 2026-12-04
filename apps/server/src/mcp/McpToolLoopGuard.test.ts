import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import {
  CLIENT_LOOP_GUARD_TTL_MS,
  failureFingerprintFromExit,
  loopGuardScopeKey,
  loopGuardTtlMs,
  makeToolCallLoopGuard,
  MAX_IDENTICAL_FAILING_TOOL_CALLS,
  TOOL_CALL_LOOP_BLOCKED_CODE,
  toolCallLoopKey,
} from "./McpToolLoopGuard.ts";

const threadId = ThreadId.make("thread:antigravity-delegate");
const envId = EnvironmentId.make("env:asus");
const instanceId = ProviderInstanceId.make("antigravity");
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "antigravity", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "antigravity", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const threadScope = (
  overrides: Partial<NonNullable<McpInvocationContext.McpInvocationScope["thread"]>> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "session:antigravity",
  thread: {
    threadId,
    providerSessionId: "provider-session:antigravity-1",
    providerInstanceId: instanceId,
    ...overrides,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const liveAntigravityThreadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
  getThreadShell: (id: ThreadId) =>
    Effect.succeed({
      id,
      archivedAt: null,
      deletedAt: null,
      activeRunId: RunId.make("run:active-1"),
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
      interactionMode: "default",
      pendingBackgroundTasks: [],
    } as unknown as OrchestrationV2ThreadShell),
} as unknown as ThreadManagementService.ThreadManagementService["Service"]);

describe("McpToolLoopGuard", () => {
  it.effect(
    "blocks a third identical failing call and resets on argument/error change or success",
    () =>
      Effect.gen(function* () {
        const guard = yield* makeToolCallLoopGuard();
        const scopeKey = loopGuardScopeKey(threadScope(), 0)!;
        const key = toolCallLoopKey(scopeKey, "send_to_user", { message: "too long" });

        assert.equal(MAX_IDENTICAL_FAILING_TOOL_CALLS, 2);
        assert.deepEqual(yield* guard.check(key), { blocked: false });

        const errA = failureFingerprintFromExit(
          Exit.fail(new McpSchema.InvalidParams({ message: "Expected length <= 4000" })),
        );
        yield* guard.record(key, errA);
        assert.deepEqual(yield* guard.check(key), { blocked: false });

        // A different error resets the consecutive-same-failure count.
        const errB = failureFingerprintFromExit(
          Exit.fail(new McpSchema.InvalidParams({ message: "Different error" })),
        );
        yield* guard.record(key, errB);
        assert.deepEqual(yield* guard.check(key), { blocked: false });

        // Two identical failures with errB trip the guard before a 3rd attempt.
        yield* guard.record(key, errB);
        assert.deepEqual(yield* guard.check(key), { blocked: true, priorFailures: 2 });

        // Changed arguments use a distinct key and remain allowed.
        const changedKey = toolCallLoopKey(scopeKey, "send_to_user", { message: "short" });
        assert.deepEqual(yield* guard.check(changedKey), { blocked: false });

        // A success clears the failure streak.
        const ok = failureFingerprintFromExit(
          Exit.succeed(
            new McpSchema.CallToolResult({
              isError: false,
              content: [{ type: "text", text: "ok" }],
            }),
          ),
        );
        assert.isNull(ok);
        yield* guard.record(key, ok);
        assert.deepEqual(yield* guard.check(key), { blocked: false });
      }),
  );

  it("excludes linked peer-transport callers from loop-guard scoping", () => {
    const linkedPeerScope: McpInvocationContext.McpInvocationScope = {
      environmentId: envId,
      requestNamespace: "peer:r720",
      thread: undefined,
      client: {
        sessionId: "peer-session-1",
        label: "R720",
        access: "full-access",
        linked: true,
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    };
    assert.isUndefined(loopGuardScopeKey(linkedPeerScope, undefined));
  });

  it.effect(
    "Dec 2 Antigravity Neon replay: blocks a 3rd identical send_to_user call over the 4,000-char cap",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const scope = threadScope();
        const oversized = "N".repeat(SEND_TO_USER_MAX_LENGTH + 250);
        const invoke = (message: string) =>
          server
            .callTool({ name: "send_to_user", arguments: { message } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        // Attempts 1 and 2 fail schema validation identically.
        const first = yield* invoke(oversized).pipe(Effect.flip);
        expect(first).toMatchObject({ _tag: "InvalidParams" });
        const second = yield* invoke(oversized).pipe(Effect.flip);
        expect(second).toMatchObject({ _tag: "InvalidParams" });

        // Attempt 3 with the exact same payload is blocked before schema/handler execution.
        const third = yield* invoke(oversized);
        expect(third.isError).toBe(true);
        expect(third.structuredContent).toMatchObject({
          _tag: "ToolCallLoopBlocked",
          code: TOOL_CALL_LOOP_BLOCKED_CODE,
          tool: "send_to_user",
          priorFailures: 2,
        });

        // Changing the message to fit under the 4,000-character cap succeeds immediately.
        const fixed = yield* invoke("Concise summary under cap.");
        expect(fixed.isError).not.toBe(true);
      }).pipe(
        Effect.provide(
          McpHttpServer.layerMessageToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(McpProviderSessions.layer),
            Layer.provide(liveAntigravityThreadsLayer),
          ),
        ),
      ),
  );

  it.effect(
    "Dec 2 Antigravity Carbon replay: blocks a 3rd identical failing silent_ack call before handler execution",
    () =>
      Effect.gen(function* () {
        const handlerCalls = yield* Ref.make(0);
        const activeRun = yield* Ref.make<RunId | null>(null);
        const ProbeTool = Tool.make("silent_ack_probe", {
          description: "Probe tool mirroring silent_ack handler failures.",
          parameters: Schema.Struct({ reason: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Literal(true) }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [
            McpInvocationContext.McpInvocationContext,
            ThreadManagementService.ThreadManagementService,
          ],
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
        const ProbeToolkit = Toolkit.make(ProbeTool);
        const ProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
          silent_ack_probe: McpToolAccess.readsAsCaller(() =>
            Ref.update(handlerCalls, (n) => n + 1).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "parent_not_active",
                    message: "The calling provider no longer owns an active thread run.",
                  }),
                ),
              ),
            ),
          ),
        });

        const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (id: ThreadId) =>
            Ref.get(activeRun).pipe(
              Effect.map(
                (activeRunId) =>
                  ({
                    id,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId,
                    providerInstanceId: instanceId,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    pendingBackgroundTasks: [],
                  }) as unknown as OrchestrationV2ThreadShell,
              ),
            ),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

        const layer = Layer.mergeAll(
          McpHttpServer.layerMessageToolkit,
          McpHttpServer.toolkitRegistration(ProbeToolkit, ProbeHandlers),
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provide(threadsLayer),
        );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const scope = threadScope();
          const call = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          // Real silent_ack failing parent_not_active (no active run) twice -> 3rd attempt blocked.
          const ack1 = yield* call("silent_ack", { reason: "done" });
          expect(ack1.isError).toBe(true);
          expect(declaredFailure(ack1)).toMatchObject({ code: "parent_not_active" });

          const ack2 = yield* call("silent_ack", { reason: "done" });
          expect(ack2.isError).toBe(true);
          expect(declaredFailure(ack2)).toMatchObject({ code: "parent_not_active" });

          const ack3 = yield* call("silent_ack", { reason: "done" });
          expect(ack3.isError).toBe(true);
          expect(ack3.structuredContent).toMatchObject({
            _tag: "ToolCallLoopBlocked",
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
            tool: "silent_ack",
            priorFailures: 2,
          });

          // Verify handler execution count stops strictly at 2 (never executes a 3rd time).
          yield* call("silent_ack_probe", { reason: "loop" });
          yield* call("silent_ack_probe", { reason: "loop" });
          const blocked = yield* call("silent_ack_probe", { reason: "loop" });
          expect(blocked.isError).toBe(true);
          expect(blocked.structuredContent).toMatchObject({
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
            tool: "silent_ack_probe",
            priorFailures: 2,
          });
          assert.equal(yield* Ref.get(handlerCalls), 2);

          // A genuinely new active turn clears tool results (bumping epoch) and resets the guard budget.
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.clearToolResults(threadId);
          yield* Ref.set(activeRun, RunId.make("run:new-parent-followup"));
          const afterNewRun = yield* call("silent_ack", { reason: "done" });
          expect(afterNewRun.isError).not.toBe(true);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "expires non-linked external client streaks after TTL and resets immediately on success",
    () =>
      Effect.gen(function* () {
        const handlerCalls = yield* Ref.make(0);
        const shouldFail = yield* Ref.make(true);
        const ClientProbeTool = Tool.make("external_client_probe", {
          description: "Probe tool for external non-linked MCP client TTL testing.",
          parameters: Schema.Struct({ action: Schema.String }),
          success: Schema.Struct({ ok: Schema.Literal(true) }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        });
        const ClientProbeToolkit = Toolkit.make(ClientProbeTool);
        const ClientProbeHandlers = McpToolAccess.toLayer(ClientProbeToolkit, {
          external_client_probe: McpToolAccess.reads(() =>
            Ref.update(handlerCalls, (n) => n + 1).pipe(
              Effect.andThen(Ref.get(shouldFail)),
              Effect.flatMap((failing) =>
                failing
                  ? Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "Transient external failure.",
                      }),
                    )
                  : Effect.succeed({ ok: true as const }),
              ),
            ),
          ),
        });

        const externalClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: envId,
          requestNamespace: "client:ext-1",
          thread: undefined,
          client: {
            sessionId: "ext-session-1",
            label: "External CLI",
            access: "full-access",
            linked: false,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };
        assert.equal(loopGuardTtlMs(externalClientScope), CLIENT_LOOP_GUARD_TTL_MS);

        const layer = McpHttpServer.toolkitRegistration(
          ClientProbeToolkit,
          ClientProbeHandlers,
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpProviderSessions.layer),
        );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const call = () =>
            server
              .callTool({ name: "external_client_probe", arguments: { action: "sync" } })
              .pipe(
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  externalClientScope,
                ),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          expect((yield* call()).isError).toBe(true);
          expect((yield* call()).isError).toBe(true);
          const blocked = yield* call();
          expect(blocked.isError).toBe(true);
          expect(blocked.structuredContent).toMatchObject({
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
            tool: "external_client_probe",
            priorFailures: 2,
          });
          assert.equal(yield* Ref.get(handlerCalls), 2);

          // Still blocked just before TTL expires.
          yield* TestClock.adjust(Duration.millis(CLIENT_LOOP_GUARD_TTL_MS - 1));
          const stillBlocked = yield* call();
          expect(stillBlocked.structuredContent).toMatchObject({
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
          });
          assert.equal(yield* Ref.get(handlerCalls), 2);

          // Once TTL elapses, the client can retry and succeed.
          yield* TestClock.adjust(Duration.millis(1));
          yield* Ref.set(shouldFail, false);
          const recovered = yield* call();
          expect(recovered.isError).not.toBe(true);
          assert.equal(yield* Ref.get(handlerCalls), 3);

          // A success clears a streak immediately without waiting for TTL.
          yield* Ref.set(shouldFail, true);
          expect((yield* call()).isError).toBe(true);
          yield* Ref.set(shouldFail, false);
          expect((yield* call()).isError).not.toBe(true);
          yield* Ref.set(shouldFail, true);
          expect((yield* call()).isError).toBe(true);
          expect((yield* call()).isError).toBe(true);
          assert.equal(yield* Ref.get(handlerCalls), 7);
          const blockedAgain = yield* call();
          expect(blockedAgain.structuredContent).toMatchObject({
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
          });
          assert.equal(yield* Ref.get(handlerCalls), 7);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "non-ACP provider resets loop-guard budget across turns via ProviderSessionManager without adapter clearToolResults",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("non-acp-loop-guard-reset");
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const nonAcpThreadId = ThreadId.make("thread:codex-non-acp-loop-guard");
        const handlerCalls = yield* Ref.make(0);
        const shouldFail = yield* Ref.make(true);
        const sessionIdsUsed: Array<string> = [];

        const NonAcpProbeTool = Tool.make("non_acp_probe", {
          description: "Probe tool for non-ACP per-turn loop-guard reset testing.",
          parameters: Schema.Struct({ target: Schema.String }),
          success: Schema.Struct({ ok: Schema.Literal(true) }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
        const NonAcpProbeToolkit = Toolkit.make(NonAcpProbeTool);
        const NonAcpProbeHandlers = McpToolAccess.toLayer(NonAcpProbeToolkit, {
          non_acp_probe: McpToolAccess.readsAsCaller(() =>
            Ref.update(handlerCalls, (n) => n + 1).pipe(
              Effect.andThen(Ref.get(shouldFail)),
              Effect.flatMap((failing) =>
                failing
                  ? Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "Transient non-ACP failure.",
                      }),
                    )
                  : Effect.succeed({ ok: true as const }),
              ),
            ),
          ),
        });

        // Non-ACP adapter: never calls `clearToolResults` and reuses one provider session across turns.
        const codexAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (session) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              return {
                instanceId: codexInstanceId,
                driver: codexDriver,
                providerSessionId: session.providerSessionId,
                providerSession: {
                  id: session.providerSessionId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  status: "ready",
                  cwd,
                  model: "gpt-5",
                  capabilities: CodexProviderCapabilitiesV2,
                  createdAt,
                  updatedAt: createdAt,
                  lastError: null,
                },
                events: Stream.fromQueue(events),
                ensureThread: ({ threadId: id }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:${id}`),
                    driver: codexDriver,
                    providerInstanceId: codexInstanceId,
                    providerSessionId: session.providerSessionId,
                    appThreadId: id,
                    ownerNodeId: null,
                    nativeThreadRef: {
                      driver: codexDriver,
                      nativeId: `native:${id}`,
                      strength: "strong",
                    },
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
                    sessionIdsUsed.push(session.providerSessionId);
                    const ts = yield* DateTime.now;
                    const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver: codexDriver,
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
                      type: "provider_turn.updated",
                      driver: codexDriver,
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
                      driver: codexDriver,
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

        const layer = Layer.mergeAll(
          ProviderReplayHarness.layerWithRegistry(
            { name: "non-acp-loop-guard-reset" },
            ProviderAdapterRegistry.layerSingle(codexAdapter),
            { runEffectWorker: false, runContinuationWorker: false },
          ),
          McpHttpServer.toolkitRegistration(NonAcpProbeToolkit, NonAcpProbeHandlers).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(McpProviderSessions.layer),
          ),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const mcpServer = yield* McpServer.McpServer;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:codex-non-acp"),
            threadId: nonAcpThreadId,
            projectId: ProjectId.make("project:t3code"),
            title: "Codex non-ACP loop guard",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const runTurn = (ordinal: number) =>
            Effect.gen(function* () {
              const completed = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.threadId === nonAcpThreadId &&
                    event.payload.ordinal === ordinal &&
                    event.payload.status === "completed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`dispatch:codex-turn-${ordinal}`),
                threadId: nonAcpThreadId,
                messageId: MessageId.make(`msg:codex-turn-${ordinal}`),
                text: `Turn ${ordinal}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              yield* Fiber.join(completed);
              // Drain turn-end checkpoint capture so the next turn starts immediately instead of queueing.
              yield* worker.drain();
            });

          // Turn 1: non-ACP provider starts turn -> 2 identical failures block the 3rd attempt.
          yield* runTurn(1);
          const reusedSessionId = sessionIdsUsed[0]!;
          const epochTurn1 = yield* mcpSessions.toolResultEpoch(nonAcpThreadId);
          const codexScope = threadScope({
            threadId: nonAcpThreadId,
            providerSessionId: reusedSessionId,
            providerInstanceId: codexInstanceId,
          });
          const invoke = () =>
            mcpServer
              .callTool({ name: "non_acp_probe", arguments: { target: "status" } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, codexScope),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          expect((yield* invoke()).isError).toBe(true);
          expect((yield* invoke()).isError).toBe(true);
          const blockedTurn1 = yield* invoke();
          expect(blockedTurn1.isError).toBe(true);
          expect(blockedTurn1.structuredContent).toMatchObject({
            _tag: "ToolCallLoopBlocked",
            code: TOOL_CALL_LOOP_BLOCKED_CODE,
            tool: "non_acp_probe",
            priorFailures: 2,
          });
          assert.equal(yield* Ref.get(handlerCalls), 2);

          // Turn 2: reuses the exact same providerSessionId without adapter clearToolResults.
          yield* Ref.set(shouldFail, false);
          yield* runTurn(2);
          assert.equal(sessionIdsUsed[1], reusedSessionId);
          assert.isAbove(yield* mcpSessions.toolResultEpoch(nonAcpThreadId), epochTurn1);

          // Same tool + args + providerSessionId now succeeds cleanly on Turn 2.
          const turn2Result = yield* invoke();
          expect(turn2Result.isError).not.toBe(true);
          assert.equal(yield* Ref.get(handlerCalls), 3);
        }).pipe(Effect.provide(layer));
      }),
  );
});

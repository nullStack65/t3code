import { assert, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import {
  failureFingerprintFromExit,
  loopGuardScopeKey,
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
});

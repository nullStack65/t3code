import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as RuntimeDecisions from "../persistence/RuntimeDecisions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { applyInboundAdmissionToCommand } from "./InboundAdmission.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("InboundAdmission tests run with runEffectWorker: false"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerServerSettings = ServerSettings.layerTest({ responseStreamingMode: "turn" }).pipe(
  Layer.orDie,
);
const layerTest = Layer.mergeAll(
  layerDatabase,
  layerServerSettings,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  RuntimeDecisions.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "inbound-admission" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      serverSettingsLayer: layerServerSettings,
      runEffectWorker: false,
    },
  ),
);

const createThread = (input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly createdBy: "user" | "agent";
  readonly standing?: {
    readonly name: string;
    readonly role: string;
    readonly avatarId: "bolt" | "sprout" | "visor";
    readonly accent: "sky" | "violet" | "indigo";
  };
  readonly audience?: "kameron" | "shared" | "agent-only";
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: ProjectId.make("project:inbound-admission"),
      title: input.title,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: input.createdBy,
      creationSource: input.createdBy === "user" ? "web" : "mcp",
    });
    if (input.standing !== undefined) {
      yield* orchestrator.dispatch({
        type: "thread.standing.set",
        commandId: CommandId.make(`standing:${input.threadId}`),
        threadId: input.threadId,
        standing: input.standing,
      });
    }
    if (input.audience !== undefined) {
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`inbox:${input.threadId}`),
        threadId: input.threadId,
        inboxRouting: {
          owner: input.audience === "kameron" ? "kameron" : null,
          assignee: null,
          audience: input.audience,
          attentionKind: input.audience === "agent-only" ? "background" : "FYI",
          reason: "conversation",
        },
      });
    }
  });

const startedRunsCount = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projection = yield* projections.getThreadProjection(threadId);
    return projection.runs.filter((run) => run.status !== "queued" && run.status !== "cancelled")
      .length;
  });

it.layer(layerTest)("M0 inbound admission and runtime_decisions", (it) => {
  it.effect(
    "defaults to observe mode (logs enforced=0 without capping) and enforces when switched",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const decisions = yield* RuntimeDecisions.RuntimeDecisionStore;

        assert.strictEqual((yield* settings.getSettings).runtimeEnforcement, "observe");

        const factoryId = ThreadId.make("thread:observe-factory");
        const ctoId = ThreadId.make("thread:observe-cto");
        yield* createThread({
          threadId: factoryId,
          title: "Software Factory",
          createdBy: "user",
          audience: "kameron",
        });
        yield* createThread({
          threadId: ctoId,
          title: "CTO",
          createdBy: "agent",
          standing: {
            name: "CTO",
            role: "Engineering",
            avatarId: "bolt",
            accent: "sky",
          },
          audience: "shared",
        });

        const observed = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("observe:cto-send-1"),
          threadId: factoryId,
          senderThreadId: ctoId,
          messageId: MessageId.make("msg:observe-1"),
          text: "Interim PR 1681 status update",
          attachments: [],
          delivery: { class: "next_turn" },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });

        assert.strictEqual(observed.inboundAdmission?.enforced, false);
        assert.strictEqual(observed.inboundAdmission?.deliverAs, "digest");
        assert.strictEqual(observed.inboundAdmission?.capped, true);
        // Observe mode does NOT cap delivery yet.
        assert.strictEqual(yield* startedRunsCount(factoryId), 1);

        const rows = yield* decisions.listForThread(factoryId);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.kind, "inbound");
        assert.strictEqual(rows[0]?.eventKind, "status");
        assert.strictEqual(rows[0]?.recipientFounderMission, true);
        assert.strictEqual(rows[0]?.decision, "digest");
        assert.strictEqual(rows[0]?.enforced, false);
      }),
  );

  it.effect(
    "M0 exact checks 1 & 2: Factory sequence yields 0 turns, covered watch wakes seat, chain wakes idle seat",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const decisions = yield* RuntimeDecisions.RuntimeDecisionStore;
        const sql = yield* SqlClient.SqlClient;

        yield* settings.updateSettings({ runtimeEnforcement: "enforce" });

        // 1. Software Factory sequence (CTO sends at 21:34:05, 21:45:29, 22:11:32) -> 0 turns.
        const factoryId = ThreadId.make("thread:enforce-factory");
        const ctoId = ThreadId.make("thread:enforce-cto");
        yield* createThread({
          threadId: factoryId,
          title: "Software Factory",
          createdBy: "user",
          audience: "kameron",
        });
        yield* createThread({
          threadId: ctoId,
          title: "CTO",
          createdBy: "agent",
          standing: {
            name: "CTO",
            role: "Engineering",
            avatarId: "bolt",
            accent: "sky",
          },
          audience: "shared",
        });

        const factorySends = [
          { tag: "213405", requested: "next_turn" as const },
          { tag: "214529", requested: "when_idle" as const },
          { tag: "221132", requested: "steer_at_tool_boundary" as const },
        ];
        for (const send of factorySends) {
          const result = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`factory:cto:${send.tag}`),
            threadId: factoryId,
            senderThreadId: ctoId,
            messageId: MessageId.make(`msg:factory:cto:${send.tag}`),
            text: `CTO status update ${send.tag}`,
            attachments: [],
            delivery: { class: send.requested },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          assert.strictEqual(result.inboundAdmission?.deliverAs, "digest");
          assert.strictEqual(result.inboundAdmission?.capped, true);
          assert.strictEqual(result.inboundAdmission?.wakesThread, false);
          assert.strictEqual(result.inboundAdmission?.enforced, true);
          assert.include(result.inboundAdmission?.reason ?? "", "status");
        }
        assert.strictEqual(yield* startedRunsCount(factoryId), 0);

        // Idempotent replay of the last command must not append a duplicate runtime_decisions row.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("factory:cto:221132"),
          threadId: factoryId,
          senderThreadId: ctoId,
          messageId: MessageId.make("msg:factory:cto:221132"),
          text: "CTO status update 221132",
          attachments: [],
          delivery: { class: "steer_at_tool_boundary" },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.strictEqual((yield* decisions.listForThread(factoryId)).length, 3);

        // Routine PR event on the founder-mission thread yields 0 turns and logs log_only.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("factory:pr-routine"),
          threadId: factoryId,
          messageId: MessageId.make("msg:factory:pr-routine"),
          text: "Update on pull request #1681: required checks passed",
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "nullStack65/closura-agent-config",
                number: 1681,
                watchStartedAt: "2026-12-01T21:00:00.000Z",
                headSha: "abcdef1",
              },
            },
            outcome: "completed",
            summary: "#1681: required checks passed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(yield* startedRunsCount(factoryId), 0);

        // 2. Product Designer run 481: covered watch wakes seat; uncovered & routine yield 0 turns.
        const designerId = ThreadId.make("thread:enforce-designer");
        yield* createThread({
          threadId: designerId,
          title: "Product Designer",
          createdBy: "agent",
          standing: {
            name: "Product Designer",
            role: "Design & Craft",
            avatarId: "sprout",
            accent: "violet",
          },
          audience: "shared",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("designer:watch-481"),
          threadId: designerId,
          host: "github.com",
          repository: "nullStack65/Closura",
          number: 481,
          watching: true,
          link: {
            url: "https://github.com/nullStack65/Closura/pull/481",
            source: "manual",
          },
        });

        // Uncovered PR actionable -> 0 turns.
        const uncoveredPr = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("designer:uncovered-pr"),
          threadId: designerId,
          messageId: MessageId.make("msg:designer:uncovered-pr"),
          text: "Update on pull request #999: checks failed",
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "nullStack65/Closura",
                number: 999,
                watchStartedAt: "2026-12-01T20:00:00.000Z",
                headSha: "9999999",
              },
            },
            outcome: "failed",
            summary: "#999: checks failed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(uncoveredPr.inboundAdmission?.deliverAs, "log_only");
        assert.strictEqual(yield* startedRunsCount(designerId), 0);

        // Routine PR event on the seat's own watched PR yields 0 turns.
        const routinePr = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("designer:routine-481"),
          threadId: designerId,
          messageId: MessageId.make("msg:designer:routine-481"),
          text: "Update on pull request #481: checks passed",
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "nullStack65/Closura",
                number: 481,
                watchStartedAt: "2026-12-01T20:00:00.000Z",
                headSha: "1111111",
              },
            },
            outcome: "completed",
            summary: "#481: checks passed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(routinePr.inboundAdmission?.deliverAs, "log_only");
        assert.strictEqual(yield* startedRunsCount(designerId), 0);

        // Actionable PR event on the seat's watched PR wakes the seat.
        const coveredActionable = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("designer:actionable-481"),
          threadId: designerId,
          messageId: MessageId.make("msg:designer:actionable-481"),
          text: "Update on pull request #481: checks failed",
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "nullStack65/Closura",
                number: 481,
                watchStartedAt: "2026-12-01T20:00:00.000Z",
                headSha: "1111111",
              },
            },
            outcome: "failed",
            summary: "#481: checks failed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(coveredActionable.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(coveredActionable.inboundAdmission?.wakesThread, true);
        assert.strictEqual(yield* startedRunsCount(designerId), 1);

        // 3. Chain send to idle seat -> yields a turn; peer send -> capped at digest (0 turns).
        const platformId = ThreadId.make("thread:enforce-platform");
        const cosId = ThreadId.make("thread:enforce-cos");
        yield* createThread({
          threadId: platformId,
          title: "Platform",
          createdBy: "agent",
          standing: {
            name: "Platform",
            role: "Platform Engineering",
            avatarId: "bolt",
            accent: "sky",
          },
          audience: "agent-only",
        });
        yield* createThread({
          threadId: cosId,
          title: "CoS",
          createdBy: "agent",
          standing: {
            name: "CoS",
            role: "Chief of Staff",
            avatarId: "visor",
            accent: "indigo",
          },
          audience: "kameron",
        });

        const peerSend = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("platform:cos-peer"),
          threadId: platformId,
          senderThreadId: cosId,
          messageId: MessageId.make("msg:platform:cos-peer"),
          text: "FYI status note from CoS",
          attachments: [],
          delivery: { class: "next_turn" },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.strictEqual(peerSend.inboundAdmission?.deliverAs, "digest");
        assert.strictEqual(peerSend.inboundAdmission?.wakesThread, false);
        assert.strictEqual(yield* startedRunsCount(platformId), 0);

        const chainSend = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("platform:cto-chain"),
          threadId: platformId,
          senderThreadId: ctoId,
          messageId: MessageId.make("msg:platform:cto-chain"),
          text: "Assign CLO-1368 M0 item 2",
          attachments: [],
          delivery: { class: "next_turn" },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.strictEqual(chainSend.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(chainSend.inboundAdmission?.wakesThread, true);
        assert.strictEqual(yield* startedRunsCount(platformId), 1);

        // Verify the capped Factory runs stayed queued as digest.
        const factoryProjection = yield* projections.getThreadProjection(factoryId);
        assert.isTrue(
          factoryProjection.runs.every(
            (run) => run.status === "queued" && run.delivery?.class === "digest",
          ),
        );

        // Exact Check 2 SQL query from Bot Runtime Plan Section 11 must return 0.
        const [exactCheck2] = yield* sql<{ readonly count: number }>`
          SELECT count(*) AS count
          FROM runtime_decisions
          WHERE kind = 'inbound'
            AND enforced = 1
            AND decision IN ('next_turn', 'when_idle', 'steer')
            AND recipient_founder_mission = 1
            AND event_kind IN ('status', 'pr_routine')
        `;
        assert.strictEqual(exactCheck2?.count, 0);
      }),
  );

  it.effect(
    "classifies pullRequestWatch new comments and checks await approval summaries as actionable",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const decisions = yield* RuntimeDecisions.RuntimeDecisionStore;

        yield* settings.updateSettings({ runtimeEnforcement: "enforce" });

        const reviewerId = ThreadId.make("thread:enforce-pr-summaries");
        yield* createThread({
          threadId: reviewerId,
          title: "PR Reviewer",
          createdBy: "agent",
          standing: {
            name: "PR Reviewer",
            role: "Code Review",
            avatarId: "visor",
            accent: "sky",
          },
          audience: "shared",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("reviewer:watch-482"),
          threadId: reviewerId,
          host: "github.com",
          repository: "nullStack65/Closura",
          number: 482,
          watching: true,
          link: {
            url: "https://github.com/nullStack65/Closura/pull/482",
            source: "manual",
          },
        });

        const dispatchMonitor = (tag: string, outcome: "completed" | "updated", summary: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`reviewer:${tag}`),
            threadId: reviewerId,
            messageId: MessageId.make(`msg:reviewer:${tag}`),
            text: `Update on pull request: ${summary}`,
            notification: {
              source: {
                kind: "monitor",
                pullRequest: {
                  host: "github.com",
                  repository: "nullStack65/Closura",
                  number: 482,
                  watchStartedAt: "2026-12-01T20:00:00.000Z",
                  headSha: "2222222",
                },
              },
              outcome,
              summary,
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });

        const routine = yield* dispatchMonitor("passed", "completed", "#482: checks passed");
        assert.strictEqual(routine.inboundAdmission?.deliverAs, "log_only");
        assert.strictEqual(routine.inboundAdmission?.wakesThread, false);

        const remarks = yield* dispatchMonitor("remarks", "updated", "#482: new comments");
        assert.strictEqual(remarks.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(remarks.inboundAdmission?.wakesThread, true);

        const approval = yield* dispatchMonitor(
          "approval",
          "updated",
          "#482: checks await approval",
        );
        assert.strictEqual(approval.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(approval.inboundAdmission?.wakesThread, true);

        const rows = yield* decisions.listForThread(reviewerId);
        assert.deepStrictEqual(
          rows.map((row) => [row.eventKind, row.decision]),
          [
            ["pr_routine", "log_only"],
            ["pr_actionable", "next_turn"],
            ["pr_actionable", "next_turn"],
          ],
        );
      }),
  );

  it("downgrades restart_active to steer_active when capped to steer_at_tool_boundary", () => {
    const targetRunId = RunId.make("run:active-1");
    const command = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("cap:restart-to-steer"),
      threadId: ThreadId.make("thread:cap-target"),
      messageId: MessageId.make("msg:cap-restart"),
      text: "Interrupt requested by child",
      attachments: [],
      delivery: { class: "interrupt" as const },
      deliveryIntent: "restart" as const,
      dispatchMode: { type: "restart_active" as const, targetRunId },
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };

    const steered = applyInboundAdmissionToCommand(command, {
      deliverAs: "steer_at_tool_boundary",
      requestedAs: "interrupt",
      capped: true,
      wakesThread: true,
      reason: "child result capped at steer_at_tool_boundary",
    });
    assert.deepStrictEqual(steered.dispatchMode, { type: "steer_active", targetRunId });
    assert.strictEqual(steered.delivery?.class, "steer_at_tool_boundary");
    assert.strictEqual(steered.deliveryIntent, undefined);

    const digested = applyInboundAdmissionToCommand(command, {
      deliverAs: "digest",
      requestedAs: "interrupt",
      capped: true,
      wakesThread: false,
      coalesceKey: "status:item",
      reason: "peer status capped at digest",
    });
    assert.deepStrictEqual(digested.dispatchMode, { type: "queue_after_active" });
    assert.strictEqual(digested.delivery?.class, "digest");
    assert.strictEqual(digested.delivery?.coalesceKey, "status:item");
    assert.strictEqual(digested.deliveryIntent, undefined);
  });

  it.effect(
    "allows provider continuations, background_task, and non-PR monitor wakes under enforce while keeping PR-watch redirects gated",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const decisions = yield* RuntimeDecisions.RuntimeDecisionStore;

        yield* settings.updateSettings({ runtimeEnforcement: "enforce" });

        const factoryId = ThreadId.make("thread:enforce-provider-wakes");
        yield* createThread({
          threadId: factoryId,
          title: "Software Factory",
          createdBy: "user",
          audience: "kameron",
        });

        // 1. Provider-origin continuation bypasses inbound admission completely.
        const providerWake = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("wake:provider-source"),
          threadId: factoryId,
          messageId: MessageId.make("msg:provider-wake"),
          text: "Continue after provider background activity",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Provider monitor wake without PR stamp",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "provider",
        });
        assert.isUndefined(providerWake.inboundAdmission);
        assert.strictEqual(yield* startedRunsCount(factoryId), 1);

        // 2. provider-continuation: commandId (delivery: message_text -> creationSource: server) bypasses admission.
        const continuationWake = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("provider-continuation:msg-cont-1"),
          threadId: factoryId,
          messageId: MessageId.make("msg:cont-1"),
          text: "Background task finished",
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.isUndefined(continuationWake.inboundAdmission);
        assert.strictEqual((yield* decisions.listForThread(factoryId)).length, 0);

        // 3. Direct background_task and non-PR monitor wakes classify as child / child_result and wake under enforce.
        const backgroundTaskWake = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("server:bg-task-1"),
          threadId: factoryId,
          messageId: MessageId.make("msg:bg-task-1"),
          text: "Background command completed",
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            summary: "Background build completed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(backgroundTaskWake.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(backgroundTaskWake.inboundAdmission?.wakesThread, true);

        const nonPrMonitorWake = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("server:monitor-non-pr-1"),
          threadId: factoryId,
          messageId: MessageId.make("msg:monitor-non-pr-1"),
          text: "Monitor wake without PR stamp",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Background monitor update",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(nonPrMonitorWake.inboundAdmission?.deliverAs, "next_turn");
        assert.strictEqual(nonPrMonitorWake.inboundAdmission?.wakesThread, true);

        // 4. PR-watch monitor wake with message:pr-watch: prefix and no PR stamp still classifies as uncovered PR -> log_only.
        const redirectedPrWatch = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("server:pr-watch-redirect-1"),
          threadId: factoryId,
          messageId: MessageId.make("message:pr-watch:redirect-1"),
          text: "Update on pull request #999: checks failed",
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: "#999: checks failed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.strictEqual(redirectedPrWatch.inboundAdmission?.deliverAs, "log_only");
        assert.strictEqual(redirectedPrWatch.inboundAdmission?.wakesThread, false);

        const rows = yield* decisions.listForThread(factoryId);
        assert.deepStrictEqual(
          rows.map((row) => [row.eventKind, row.decision]),
          [
            ["child_result", "next_turn"],
            ["child_result", "next_turn"],
            ["pr_actionable", "log_only"],
          ],
        );
      }),
  );
});

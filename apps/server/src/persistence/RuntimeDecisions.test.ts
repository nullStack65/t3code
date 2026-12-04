import { assert, describe, it } from "@effect/vitest";
import { computeRuntimeDecisionInputDigest } from "@t3tools/shared/inboundAdmission";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";
import * as RuntimeDecisions from "./RuntimeDecisions.ts";

const layerTest = RuntimeDecisions.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

describe("RuntimeDecisionStore", () => {
  it.effect("appends inbound and placement decisions after audience filtering", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* RuntimeDecisions.RuntimeDecisionStore;

      const inboundWritten = yield* store.append(
        {
          at: "2026-12-04T04:00:00.000Z",
          env: "env-r720",
          thread: "thread-factory",
          kind: "inbound",
          eventKind: "status",
          recipientFounderMission: true,
          inputDigest: computeRuntimeDecisionInputDigest({ kind: "status", sender: "peer" }),
          decision: "digest",
          reason: "recipient holds a founder mission; status never starts a turn",
          enforced: true,
        },
        { audience: "kameron" },
      );
      assert.deepStrictEqual(inboundWritten, { written: true });

      const placementWritten = yield* store.append(
        {
          at: "2026-12-04T04:00:01.000Z",
          env: "env-r720",
          thread: "thread-child-1",
          kind: "placement",
          eventKind: null,
          recipientFounderMission: null,
          inputDigest: computeRuntimeDecisionInputDigest({ placement: "auto" }),
          decision: "placed:r720",
          reason: "auto placed on headless executor",
          enforced: false,
        },
        { audience: "agent-only" },
      );
      assert.deepStrictEqual(placementWritten, { written: true });

      const filteredAudience = yield* store.append(
        {
          at: "2026-12-04T04:00:02.000Z",
          env: "env-r720",
          thread: "thread-unknown",
          kind: "inbound",
          eventKind: "status",
          recipientFounderMission: false,
          inputDigest: computeRuntimeDecisionInputDigest({ kind: "status" }),
          decision: "digest",
          reason: "status never starts a turn",
          enforced: true,
        },
        { audience: "unrecognized-external" },
      );
      assert.deepStrictEqual(filteredAudience, {
        written: false,
        filteredReason: "unclassifiable_audience",
      });

      const forFactory = yield* store.listForThread("thread-factory");
      assert.strictEqual(forFactory.length, 1);
      assert.strictEqual(forFactory[0]?.kind, "inbound");
      assert.strictEqual(forFactory[0]?.decision, "digest");
      assert.strictEqual(forFactory[0]?.enforced, true);

      const recentPlacement = yield* store.listRecent({ kind: "placement" });
      assert.strictEqual(recentPlacement.length, 1);
      assert.strictEqual(recentPlacement[0]?.eventKind, null);
      assert.strictEqual(recentPlacement[0]?.recipientFounderMission, null);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("enforces append-only triggers and M0 exact check 2 SQL query", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* RuntimeDecisions.RuntimeDecisionStore;

      yield* store.append({
        at: "2026-12-04T04:00:00.000Z",
        env: "env-laptop",
        thread: "thread-factory",
        kind: "inbound",
        eventKind: "status",
        recipientFounderMission: true,
        inputDigest: computeRuntimeDecisionInputDigest({ seq: 1 }),
        decision: "digest",
        reason: "recipient holds a founder mission; status never starts a turn",
        enforced: true,
      });
      yield* store.append({
        at: "2026-12-04T04:00:01.000Z",
        env: "env-laptop",
        thread: "thread-factory",
        kind: "inbound",
        eventKind: "pr_routine",
        recipientFounderMission: true,
        inputDigest: computeRuntimeDecisionInputDigest({ seq: 2 }),
        decision: "log_only",
        reason: "routine PR events never wake a thread",
        enforced: true,
      });

      // Exact Check 2 query from Bot Runtime Plan Section 11.
      const [check2] = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count
        FROM runtime_decisions
        WHERE kind = 'inbound'
          AND enforced = 1
          AND decision IN ('next_turn', 'when_idle', 'steer')
          AND recipient_founder_mission = 1
          AND event_kind IN ('status', 'pr_routine')
      `;
      assert.strictEqual(check2?.count, 0);

      const updateExit = yield* Effect.exit(
        sql`UPDATE runtime_decisions SET decision = 'next_turn' WHERE thread = 'thread-factory'`,
      );
      assert.isTrue(Exit.isFailure(updateExit));

      const deleteExit = yield* Effect.exit(
        sql`DELETE FROM runtime_decisions WHERE thread = 'thread-factory'`,
      );
      assert.isTrue(Exit.isFailure(deleteExit));

      const invalidPlacementExit = yield* Effect.exit(
        sql`
          INSERT INTO runtime_decisions (
            at, env, thread, kind, event_kind, recipient_founder_mission,
            input_digest, decision, reason, enforced
          )
          VALUES (
            '2026-12-04T04:00:02.000Z', 'env-1', 't-1', 'placement', 'status', 1,
            'abc', 'placed:r720', 'bad', 1
          )
        `,
      );
      assert.isTrue(Exit.isFailure(invalidPlacementExit));
    }).pipe(Effect.provide(layerTest)),
  );
});

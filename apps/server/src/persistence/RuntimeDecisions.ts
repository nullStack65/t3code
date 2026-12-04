import {
  filterRuntimeDecisionForAudience,
  type InboundDeliveryDecision,
  type InboundEventKind,
  type RuntimeDecisionAudienceContext,
  type RuntimeDecisionKind,
  type RuntimeDecisionRecord,
} from "@t3tools/shared/inboundAdmission";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "./Errors.ts";

export type RuntimeDecisionAppendResult =
  | { readonly written: true }
  | { readonly written: false; readonly filteredReason: string };

interface RuntimeDecisionRow {
  readonly at: string;
  readonly env: string;
  readonly thread: string;
  readonly kind: string;
  readonly event_kind: string | null;
  readonly recipient_founder_mission: number | null;
  readonly input_digest: string;
  readonly decision: string;
  readonly reason: string;
  readonly enforced: number;
}

function toRecord(row: RuntimeDecisionRow): RuntimeDecisionRecord {
  if (row.kind === "inbound") {
    return {
      at: row.at,
      env: row.env,
      thread: row.thread,
      kind: "inbound",
      eventKind: row.event_kind as InboundEventKind,
      recipientFounderMission: row.recipient_founder_mission === 1,
      inputDigest: row.input_digest,
      decision: row.decision as InboundDeliveryDecision,
      reason: row.reason,
      enforced: row.enforced === 1,
    };
  }
  return {
    at: row.at,
    env: row.env,
    thread: row.thread,
    kind: "placement",
    eventKind: null,
    recipientFounderMission: null,
    inputDigest: row.input_digest,
    decision: row.decision,
    reason: row.reason,
    enforced: row.enforced === 1,
  };
}

export class RuntimeDecisionStore extends Context.Service<
  RuntimeDecisionStore,
  {
    readonly append: (
      record: RuntimeDecisionRecord,
      audienceContext?: RuntimeDecisionAudienceContext,
    ) => Effect.Effect<RuntimeDecisionAppendResult, PersistenceSqlError>;
    readonly listForThread: (
      thread: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<RuntimeDecisionRecord>, PersistenceSqlError>;
    readonly listRecent: (options?: {
      readonly kind?: RuntimeDecisionKind | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<RuntimeDecisionRecord>, PersistenceSqlError>;
  }
>()("t3/persistence/RuntimeDecisions/RuntimeDecisionStore") {}

function toSqlError(operation: string) {
  return (cause: unknown) => new PersistenceSqlError({ operation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return RuntimeDecisionStore.of({
    append: Effect.fn("RuntimeDecisionStore.append")(function* (record, audienceContext) {
      const filtered = filterRuntimeDecisionForAudience(record, audienceContext);
      if (!filtered.allowed) {
        return { written: false as const, filteredReason: filtered.reason };
      }
      const row = filtered.record;
      const eventKind = row.kind === "inbound" ? row.eventKind : null;
      const recipientFounderMission =
        row.kind === "inbound" ? (row.recipientFounderMission ? 1 : 0) : null;
      const enforced = row.enforced ? 1 : 0;
      yield* sql`
        INSERT INTO runtime_decisions (
          at,
          env,
          thread,
          kind,
          event_kind,
          recipient_founder_mission,
          input_digest,
          decision,
          reason,
          enforced
        )
        VALUES (
          ${row.at},
          ${row.env},
          ${row.thread},
          ${row.kind},
          ${eventKind},
          ${recipientFounderMission},
          ${row.inputDigest},
          ${row.decision},
          ${row.reason},
          ${enforced}
        )
      `.pipe(Effect.mapError(toSqlError("appendRuntimeDecision")));
      return { written: true as const };
    }),
    listForThread: Effect.fn("RuntimeDecisionStore.listForThread")(function* (thread, limit = 100) {
      const rows = yield* sql<RuntimeDecisionRow>`
        SELECT
          at,
          env,
          thread,
          kind,
          event_kind,
          recipient_founder_mission,
          input_digest,
          decision,
          reason,
          enforced
        FROM runtime_decisions
        WHERE thread = ${thread}
        ORDER BY rowid ASC
        LIMIT ${limit}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(toSqlError("listRuntimeDecisionsForThread")),
      );
      return rows.map(toRecord);
    }),
    listRecent: Effect.fn("RuntimeDecisionStore.listRecent")(function* (options) {
      const limit = options?.limit ?? 100;
      const kind = options?.kind;
      const rows = yield* (
        kind === undefined
          ? sql<RuntimeDecisionRow>`
              SELECT
                at,
                env,
                thread,
                kind,
                event_kind,
                recipient_founder_mission,
                input_digest,
                decision,
                reason,
                enforced
              FROM runtime_decisions
              ORDER BY rowid DESC
              LIMIT ${limit}
            `
          : sql<RuntimeDecisionRow>`
              SELECT
                at,
                env,
                thread,
                kind,
                event_kind,
                recipient_founder_mission,
                input_digest,
                decision,
                reason,
                enforced
              FROM runtime_decisions
              WHERE kind = ${kind}
              ORDER BY rowid DESC
              LIMIT ${limit}
            `
      ).pipe(NodeSqliteClient.readOnly, Effect.mapError(toSqlError("listRecentRuntimeDecisions")));
      return rows.map(toRecord);
    }),
  });
});

export const layer = Layer.effect(RuntimeDecisionStore, make);

import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations, UPSTREAM_MIGRATION_ID_OFFSET } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("119_FounderMentionIndex", (it) => {
  it.effect("backfills genuine mentions and serves each founder from a covering index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 118 + UPSTREAM_MIGRATION_ID_OFFSET });
      const messages = [
        ["assistant", "assistant", "@Kameron please decide", false, 1, 0],
        ["note", "user", "@Jeff please look", true, 0, 1],
        ["both", "assistant", "@Kameron @Jeff", false, 1, 1],
        ["code", "assistant", "`@Kameron`", false, 0, 0],
        ["quote", "assistant", "> @Jeff\nAll green.", false, 0, 0],
        ["digest", "user", "@Kameron @Jeff", false, 0, 0],
      ] as const;
      for (const [id, role, text, humanNote] of messages) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${id}, 'thread-1', ${role}, 0, '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:00:00.000Z', ${JSON.stringify({ role, text, humanNote })}
          )
        `;
      }
      yield* runMigrations();
      const rows = yield* sql<{
        readonly message_id: string;
        readonly mentions_kameron: number;
        readonly mentions_jeff: number;
      }>`SELECT message_id, mentions_kameron, mentions_jeff FROM orchestration_v2_projection_messages`;
      for (const [id, , , , kameron, jeff] of messages) {
        assert.deepEqual(
          rows.find((row) => row.message_id === id),
          {
            message_id: id,
            mentions_kameron: kameron,
            mentions_jeff: jeff,
          },
        );
      }
      for (const founder of ["kameron", "jeff"]) {
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN SELECT updated_at
          FROM orchestration_v2_projection_messages
          WHERE thread_id = 'thread-1' AND ${sql.literal(`mentions_${founder}`)} = 1
          ORDER BY updated_at DESC, message_id DESC LIMIT 1
        `;
        assert.include(
          plan.map((row) => row.detail).join("\n"),
          `orchestration_v2_messages_${founder}_mention_idx`,
        );
      }
    }),
  );
});
